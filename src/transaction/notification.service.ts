import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import {
  CustomerAccount,
  CustomerAccountDocument,
} from '../customer-app/schemas/customer-account.schema.js';
import {
  CustomerNotification,
  CustomerNotificationDocument,
} from '../customer-app/schemas/customer-notification.schema.js';
import { DeviceToken, DeviceTokenDocument } from '../customer-app/schemas/device-token.schema.js';
import { Customer, CustomerDocument } from '../customer/schemas/customer.schema.js';
import { FirebaseService } from '../firebase/firebase.service.js';
import { RedisService } from '../redis/redis.service.js';
import { Shop, ShopDocument } from '../shop/schemas/shop.schema.js';
import { buildEmailSubject, buildNotificationMessage } from './notification-message.js';
import { NotificationEmailService } from './notification-email.service.js';
import {
  NotificationStatus,
  Transaction,
  TransactionDocument,
} from './schemas/transaction.schema.js';

export const MAX_EMAILS_PER_SHOP_PER_DAY = 300;
export const MAX_EMAILS_PER_CUSTOMER_PER_DAY = 5;
const STALE_AFTER_MS = 24 * 60 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
const COUNTER_TTL_SECONDS = 2 * 24 * 60 * 60;
const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;

/** Newest tokens first; older phones beyond this stop getting pushes. */
const MAX_DEVICES_PER_ACCOUNT = 10;
const DUPLICATE_KEY_ERROR = 11000;

type FinalOutcome = {
  status: NotificationStatus;
  emailSent: boolean;
  emailError: string | null;
  /** For the log only: was an email send actually tried, and did the customer have one. */
  emailAttempted: boolean;
  customerHasEmail: boolean;
};

/** "2026-10-14": the India calendar day, so daily limits reset at IST midnight. */
function istDay(now: Date): string {
  return new Date(now.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

type AppOutcome = { pushSent: boolean };

/**
 * Tells customers about new ledger entries, right after an entry is saved.
 * A customer who signed in to the Kaapy app gets it in the app's notification
 * list and as a push notification (FCM). Without the app, or when no push
 * reached a phone, the customer gets an email if the shop saved one. Entries
 * are 'pending' only while this runs.
 */
@Injectable()
export class NotificationService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(NotificationService.name);
  private cleanupTimer: NodeJS.Timeout | undefined;

  constructor(
    @InjectModel(Transaction.name) private readonly transactionModel: Model<TransactionDocument>,
    @InjectModel(Customer.name) private readonly customerModel: Model<CustomerDocument>,
    @InjectModel(Shop.name) private readonly shopModel: Model<ShopDocument>,
    @InjectModel(CustomerAccount.name) private readonly accountModel: Model<CustomerAccountDocument>,
    @InjectModel(CustomerNotification.name)
    private readonly customerNotificationModel: Model<CustomerNotificationDocument>,
    @InjectModel(DeviceToken.name) private readonly deviceTokenModel: Model<DeviceTokenDocument>,
    private readonly redisService: RedisService,
    private readonly emailService: NotificationEmailService,
    private readonly firebase: FirebaseService,
  ) {}

  onModuleInit(): void {
    if (process.env.NODE_ENV === 'test') return;
    this.cleanupTimer = setInterval(() => {
      this.markStaleAsUnknown().catch(() => this.logger.warn('Pending-notification cleanup failed'));
    }, CLEANUP_INTERVAL_MS);
    this.cleanupTimer.unref();
  }

  onModuleDestroy(): void {
    if (this.cleanupTimer) clearInterval(this.cleanupTimer);
  }

  /**
   * Tells the customer about a just-saved entry and records the outcome.
   * Called once per new entry (never for a replayed request). Does nothing
   * unless the entry is still 'pending'. Never throws.
   */
  async sendEntryNotification(
    shopId: Types.ObjectId,
    transactionId: Types.ObjectId,
  ): Promise<NotificationStatus | null> {
    const own = { _id: transactionId, shopId };
    try {
      const entry = await this.transactionModel.findOne({ ...own, 'notification.status': 'pending' }).exec();
      if (!entry) return null;

      // Read again here, in case the phone or email changed after saving.
      const customer = await this.customerModel
        .findOne({ _id: entry.customerId, shopId })
        .select('phone email')
        .lean()
        .exec();
      const account = customer?.phone
        ? await this.accountModel.findOne({ phone: customer.phone }).select('language').lean().exec()
        : null;

      let app: AppOutcome | null = null;
      if (account) app = await this.notifyInApp(shopId, entry, account._id, account.language);

      let outcome: FinalOutcome;
      if (app?.pushSent) {
        outcome = { customerHasEmail: Boolean(customer?.email), emailAttempted: false, emailError: null, emailSent: false, status: 'app_sent' };
      } else {
        outcome = await this.emailCustomer(shopId, entry);
        // It is in the customer's app list even when neither push nor email went out.
        if (app && !outcome.emailSent) outcome = { ...outcome, status: 'app_sent' };
      }

      const finalized = await this.transactionModel
        .findOneAndUpdate(
          { ...own, 'notification.status': 'pending' },
          {
            $set: {
              'notification.status': outcome.status,
              'notification.emailSent': outcome.emailSent,
              'notification.emailError': outcome.emailError,
              'notification.pushSent': app?.pushSent ?? false,
              'notification.updatedAt': new Date(),
            },
          },
          { returnDocument: 'after' },
        )
        .exec();

      // Ids, codes and booleans only: never phone numbers, emails or message text.
      this.logger.log(
        `Entry ${transactionId.toString()} notification: ${outcome.status} ` +
          `(inApp=${Boolean(app)}, pushSent=${app?.pushSent ?? false}, ` +
          `emailError=${outcome.emailError ?? 'none'}, emailAttempted=${outcome.emailAttempted}, ` +
          `customerHasEmail=${outcome.customerHasEmail})`,
      );
      return finalized?.notification?.status ?? null;
    } catch {
      // Left 'pending': the hourly cleanup turns it into 'unknown'.
      this.logger.warn(`Entry ${transactionId.toString()} notification failed unexpectedly`);
      return null;
    }
  }

  /**
   * Entries still 'pending' after 24 hours become 'unknown' (for example the
   * server restarted mid-send). Never emails: the email may have gone out.
   */
  async markStaleAsUnknown(now: Date = new Date()): Promise<number> {
    const result = await this.transactionModel
      .updateMany(
        { 'notification.status': 'pending', createdAt: { $lt: new Date(now.getTime() - STALE_AFTER_MS) } },
        { $set: { 'notification.status': 'unknown', 'notification.updatedAt': now } },
      )
      .exec();
    if (result.modifiedCount > 0) {
      this.logger.log(`Marked ${result.modifiedCount} stale pending notifications as unknown`);
    }
    return result.modifiedCount;
  }

  /**
   * Adds the entry to the customer's in-app notification list and pushes it
   * to every phone they are signed in on, in the language they chose in the app.
   */
  private async notifyInApp(
    shop: Types.ObjectId,
    entry: TransactionDocument,
    accountId: Types.ObjectId,
    language: CustomerAccount['language'] | undefined,
  ): Promise<AppOutcome> {
    const lang = language ?? 'en';
    const shopDoc = await this.shopModel.findById(shop).select('shopName').lean().exec();
    const shopName = shopDoc?.shopName ?? 'Your shop';
    const title = buildEmailSubject(shopName, lang);
    const body = buildNotificationMessage({
      amount: entry.amount,
      balanceAfter: entry.balanceAfter,
      createdAt: entry.createdAt,
      toWallet: entry.toWallet,
      includeNote: entry.notification?.includeNote ?? true,
      language: lang,
      note: entry.note,
      shopName,
      // Only gave/got entries reach here: server entries (interest, kaapy_paid) are saved as 'skipped'.
      type: entry.type === 'got' ? 'got' : 'gave',
    });

    let notification: CustomerNotificationDocument | null;
    try {
      notification = await this.customerNotificationModel.create({
        accountId,
        amount: entry.amount,
        // What they see after the extra cash went into their Kaapy wallet.
        balanceAfter: entry.balanceAfter + (entry.toWallet ?? 0),
        body,
        createdAt: entry.createdAt,
        khataId: entry.customerId,
        shopId: shop,
        shopName,
        title,
        transactionId: entry._id,
        type: entry.type,
      });
    } catch (error) {
      // Already recorded (a retry after a crash): don't push twice.
      if ((error as { code?: number }).code === DUPLICATE_KEY_ERROR) return { pushSent: false };
      throw error;
    }

    const devices = await this.deviceTokenModel
      .find({ accountId })
      .sort({ updatedAt: -1 })
      .limit(MAX_DEVICES_PER_ACCOUNT)
      .select('token')
      .lean()
      .exec();
    if (devices.length === 0 || !this.firebase.isConfigured) return { pushSent: false };

    const result = await this.firebase.sendToTokens(
      devices.map((device) => device.token),
      {
        body,
        data: {
          khataId: entry.customerId.toString(),
          kind: 'ledger_entry',
          notificationId: notification.id as string,
          shopId: shop.toString(),
        },
        title,
      },
    );
    if (result.invalidTokens.length > 0) {
      await this.deviceTokenModel.deleteMany({ token: { $in: result.invalidTokens } }).exec();
    }
    if (result.successCount > 0) {
      await this.customerNotificationModel
        .updateOne({ _id: notification._id }, { $set: { pushedAt: new Date() } })
        .exec();
    }
    return { pushSent: result.successCount > 0 };
  }

  private async emailCustomer(shop: Types.ObjectId, entry: TransactionDocument): Promise<FinalOutcome> {
    const notDelivered = (
      emailError: string,
      flags: { emailAttempted: boolean; customerHasEmail: boolean },
    ): FinalOutcome => ({ ...flags, emailError, emailSent: false, status: 'not_delivered' });

    // Only the address stored on the customer, never one from the client. It is
    // read again here in case it was removed after the entry was saved.
    const customer = await this.customerModel
      .findOne({ _id: entry.customerId, shopId: shop })
      .select('email')
      .lean()
      .exec();
    if (!customer?.email) {
      return notDelivered('no_email', { customerHasEmail: false, emailAttempted: false });
    }
    const hasEmail = { customerHasEmail: true, emailAttempted: false };

    const day = istDay(new Date());
    try {
      const shopCount = await this.redisService.increment(
        `notify:email:shop:${shop.toString()}:${day}`,
        COUNTER_TTL_SECONDS,
      );
      const customerCount = await this.redisService.increment(
        `notify:email:customer:${entry.customerId.toString()}:${day}`,
        COUNTER_TTL_SECONDS,
      );
      if (shopCount > MAX_EMAILS_PER_SHOP_PER_DAY || customerCount > MAX_EMAILS_PER_CUSTOMER_PER_DAY) {
        return notDelivered('rate_limited', hasEmail);
      }
    } catch {
      // Can't check the limits: don't risk unlimited email.
      return notDelivered('rate_limit_unavailable', hasEmail);
    }

    const shopDoc = await this.shopModel.findById(shop).select('shopName').lean().exec();
    const shopName = shopDoc?.shopName ?? 'Your shop';
    // Built from stored data only.
    const language = entry.notification?.language ?? 'en';
    const text = buildNotificationMessage({
      amount: entry.amount,
      balanceAfter: entry.balanceAfter,
      createdAt: entry.createdAt,
      toWallet: entry.toWallet,
      includeNote: entry.notification?.includeNote ?? true,
      language,
      note: entry.note,
      shopName,
      // Only gave/got entries reach here: server entries (interest, kaapy_paid) are saved as 'skipped'.
      type: entry.type === 'got' ? 'got' : 'gave',
    });

    const result = await this.emailService.send({
      subject: buildEmailSubject(shopName, language),
      text,
      to: customer.email,
      transactionId: entry.id,
    });
    const attempted = { customerHasEmail: true, emailAttempted: true };
    return result.ok
      ? { ...attempted, emailError: null, emailSent: true, status: 'email_sent' }
      : notDelivered(result.error, attempted);
  }
}
