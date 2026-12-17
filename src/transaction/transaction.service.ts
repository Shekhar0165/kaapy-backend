import { ensureDueWithinBalance, receivedFromKaapyOf, shopDueOf, trimUnsettledToBalance } from '../customer/customer-summary.js';
import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { isValidObjectId, Model, Types, type ClientSession, type QueryFilter } from 'mongoose';
// Type-only: as a value import, decorator metadata would emit a runtime import of
// `Connection`, which mongoose's CommonJS build doesn't expose to native ESM.
// @InjectConnection() resolves the instance by token, not by this type.
import type { Connection } from 'mongoose';
import {
  CustomerAccount,
  CustomerAccountDocument,
} from '../customer-app/schemas/customer-account.schema.js';
import { creditLimitOf, creditStatusOf, creditUsed } from '../credit/credit.js';
import { Customer, CustomerDocument } from '../customer/schemas/customer.schema.js';
import { languageOf, settingsOf, Shop, ShopDocument } from '../shop/schemas/shop.schema.js';
import { resolveMessageLanguage } from './notification-message.js';
import { CreditCycleService } from '../score/credit-cycle.service.js';
import { NotificationService } from './notification.service.js';
import {
  CreateTransactionDto,
  CreateTransactionResponseDto,
  ListTransactionsQueryDto,
  TransactionListResponseDto,
  TransactionResponseDto,
} from './dto/transaction.dto.js';
import {
  EntryNotification,
  HIDDEN_FROM_SHOP,
  Transaction,
  TransactionDocument,
  TransactionType,
} from './schemas/transaction.schema.js';

const DEFAULT_LIMIT = 30;
const DUPLICATE_KEY_ERROR = 11000;

type Cursor = { createdAt: Date; id: Types.ObjectId };

export function encodeCursor(entry: { createdAt: Date; _id: Types.ObjectId }): string {
  return Buffer.from(`${entry.createdAt.toISOString()}_${entry._id.toString()}`).toString('base64url');
}

export function decodeCursor(cursor: string): Cursor {
  const [iso, id] = Buffer.from(cursor, 'base64url').toString('utf8').split('_');
  const createdAt = new Date(iso ?? '');
  if (Number.isNaN(createdAt.getTime()) || !id || !isValidObjectId(id)) {
    throw new BadRequestException('cursor is invalid');
  }
  return { createdAt, id: new Types.ObjectId(id) };
}

export type CreateResult = CreateTransactionResponseDto & { created: boolean };

@Injectable()
export class TransactionService {
  private readonly logger = new Logger(TransactionService.name);

  constructor(
    @InjectModel(Transaction.name) private readonly transactionModel: Model<TransactionDocument>,
    @InjectModel(Customer.name) private readonly customerModel: Model<CustomerDocument>,
    @InjectModel(Shop.name) private readonly shopModel: Model<ShopDocument>,
    @InjectModel(CustomerAccount.name) private readonly accountModel: Model<CustomerAccountDocument>,
    @InjectConnection() private readonly connection: Connection,
    private readonly notificationService: NotificationService,
    private readonly cycles: CreditCycleService,
  ) {}

  /**
   * The customer's account for a "You gave" entry, read inside the entry's
   * transaction. Bumping creditVersion makes two shops saving at once
   * conflict, so MongoDB retries one of them and it sees the other's entry
   * (and the other's use of the wallet). Null: no customer account, no limit.
   */
  private lockAccount(phone: string, session: ClientSession) {
    return this.accountModel
      .findOneAndUpdate({ phone }, { $inc: { creditVersion: 1 } }, { returnDocument: 'after', session })
      .select('creditLimit creditTermsAcceptedAt creditBlockedAt suspendedAt walletBalance')
      .lean()
      .exec();
  }

  /**
   * Kaapy credit (see credit/credit.ts): refuses new udhaar for a customer with
   * the app unless their credit is on (not off, not blocked after a cash-out or
   * by Kaapy staff) and it stays within their limit across all shops. Runs
   * inside the entry's transaction, after this shop's balance moved and the
   * Kaapy wallet paid what it could.
   */
  private async checkCredit(
    account: NonNullable<Awaited<ReturnType<TransactionService['lockAccount']>>>,
    phone: string,
    balanceAfter: number,
    delta: number,
    session: ClientSession,
    walletPaid = 0,
  ): Promise<void> {
    const usedAfter = await creditUsed(this.customerModel, phone, session);
    // Only the part of this shop's balance above zero is udhaar (an advance is used up first).
    const balanceBefore = balanceAfter - delta;
    const usedBefore = usedAfter - (Math.max(balanceAfter, 0) - Math.max(balanceBefore, 0));
    if (usedAfter <= usedBefore) return; // only used up an advance (or the wallet paid it)

    const refuse = (code: string, message: string, extra: Record<string, unknown> = {}) =>
      new HttpException(
        { code, message, statusCode: HttpStatus.UNPROCESSABLE_ENTITY, ...extra },
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    const status = creditStatusOf(account);
    if (status === 'off') {
      throw refuse('credit_off', "This customer hasn't turned on Kaapy credit in their app yet");
    }
    if (status === 'blocked') {
      // The shop isn't told why (that would say the customer owes Kaapy): only that they can spend nothing more.
      throw refuse('credit_limit', 'This customer can spend only 0 rupees right now', { available: walletPaid });
    }
    const limit = creditLimitOf(account);
    if (usedAfter > limit) {
      // What they can spend in all: credit left plus their Kaapy wallet (this entry's use of it is rolled back).
      const available = Math.max(0, limit - usedBefore) + walletPaid;
      throw refuse('credit_limit', `This customer can spend only ${available / 100} rupees right now`, { available });
    }
  }

  /**
   * Takes `amount` from the customer's Kaapy wallet for this khata: the khata's
   * balance goes down and the money goes into the shop's Kaapy balance, where
   * it shows to the shop as due until withdrawn. Returns the khata's new balance.
   */
  private async payFromWallet(
    accountId: Types.ObjectId,
    shop: Types.ObjectId,
    customer: Types.ObjectId,
    amount: number,
    session: ClientSession,
  ): Promise<number> {
    const taken = await this.accountModel
      .updateOne({ _id: accountId, walletBalance: { $gte: amount } }, { $inc: { walletBalance: -amount } }, { session })
      .exec();
    if (taken.modifiedCount !== 1) throw new ConflictException('The Kaapy wallet changed; please try again');
    const khata = await this.customerModel
      .findOneAndUpdate(
        { _id: customer },
        { $inc: { balance: -amount, walletUnsettled: amount } },
        { returnDocument: 'after', session },
      )
      .exec();
    await this.shopModel.updateOne({ _id: shop }, { $inc: { payoutBalance: amount } }, { session }).exec();
    return khata!.balance;
  }

  /**
   * Saves one entry and moves the customer's balance in a single MongoDB
   * transaction, so neither can happen without the other. The time is the
   * server's; `balanceAfter` comes from the atomic $inc result, never the client.
   */
  async create(shopId: string, customerId: string, dto: CreateTransactionDto): Promise<CreateResult> {
    const shop = new Types.ObjectId(shopId);
    const customer = this.customerObjectId(customerId);

    // A retry of a request we already saved: answer with the original entry.
    const replay = await this.findReplay(shop, customer, dto.clientRequestId);
    if (replay) return replay;

    const delta = dto.type === TransactionType.GAVE ? dto.amount : -dto.amount;
    // Message settings are read here, on the server, when the entry is saved.
    const shopDoc = await this.shopModel.findById(shop).select('language settings').lean().exec();
    const settings = settingsOf(shopDoc);
    let saved: { entry: TransactionDocument; balance: number; phone: string; repaid: boolean } | undefined;

    try {
      await this.connection.transaction(async (session) => {
        const now = new Date();
        const updated = await this.customerModel
          .findOneAndUpdate(
            { _id: customer, shopId: shop, isArchived: false },
            { $inc: { balance: delta }, $set: { lastEntryAt: now } },
            { returnDocument: 'after', session },
          )
          .exec();
        if (!updated) throw new NotFoundException('Customer not found');

        let hasApp: boolean;
        let finalBalance = updated.balance;
        let walletPaid = 0;
        let toShopWallet = 0;
        let fromShopWallet = 0;
        let toWallet = 0;
        if (dto.type === TransactionType.GAVE) {
          const account = await this.lockAccount(updated.phone, session);
          hasApp = account !== null;
          if (account) {
            // Their Kaapy wallet pays this udhaar first (not the part that only used up an advance).
            const udhaar = Math.max(updated.balance, 0) - Math.max(updated.balance - delta, 0);
            walletPaid = Math.min(account.walletBalance ?? 0, udhaar);
            if (walletPaid > 0) {
              finalBalance = await this.payFromWallet(account._id, shop, customer, walletPaid, session);
            }
            // Udhaar for a customer with the app: what the wallet didn't pay stays within their Kaapy credit.
            await this.checkCredit(account, updated.phone, finalBalance, delta - walletPaid, session, walletPaid);
            // That Kaapy-credit part is paid into the shop's Kaapy wallet now; the customer owes it on this khata.
            toShopWallet = Math.max(finalBalance, 0) - Math.max(updated.balance - delta, 0);
            if (toShopWallet > 0) {
              await this.shopModel.updateOne({ _id: shop }, { $inc: { payoutBalance: toShopWallet } }, { session }).exec();
              // Shown to the shop as due until it withdraws the money.
              await this.customerModel
                .updateOne({ _id: customer }, { $inc: { kaapyFunded: toShopWallet, shopUnsettled: toShopWallet } }, { session })
                .exec();
              // Kaapy credit used: opens or grows their repayment cycle (wallet-paid udhaar doesn't count).
              await this.cycles.recordUse(account, updated.phone, shop, toShopWallet, session);
            } else {
              toShopWallet = 0;
            }
          }
        } else {
          const accountId = (await this.accountModel.exists({ phone: updated.phone }).session(session).exec())?._id;
          hasApp = accountId !== undefined;
          if (accountId) {
            // Cash beyond what they owed here goes into their Kaapy wallet (any shop), not an advance at this shop.
            // The shop kept that cash: its Kaapy balance pays for it (checked below, after any cash-back to Kaapy).
            toWallet = Math.max(0, -updated.balance) - Math.max(0, -(updated.balance + dto.amount));
            if (toWallet > 0) {
              await this.accountModel.updateOne({ _id: accountId }, { $inc: { walletBalance: toWallet } }, { session }).exec();
              const khata = await this.customerModel
                .findOneAndUpdate({ _id: customer }, { $inc: { balance: toWallet } }, { returnDocument: 'after', session })
                .exec();
              finalBalance = khata!.balance;
            } else {
              toWallet = 0;
            }
            // What this cash paid of what they owed counts towards their repayment cycle.
            await this.cycles.recordRepaid(updated.phone, 'cash', Math.min(dto.amount, Math.max(updated.balance + dto.amount, 0)), session);
          }
          // Cash for what Kaapy already paid the shop: the shop keeps the cash, Kaapy takes as much back from its wallet.
          fromShopWallet = Math.min(dto.amount, updated.kaapyFunded ?? 0);
          if (fromShopWallet > 0) {
            await this.shopModel.updateOne({ _id: shop }, { $inc: { payoutBalance: -fromShopWallet } }, { session }).exec();
            // The cash settles the shop's own not-yet-withdrawn part first. What Kaapy takes back
            // beyond that comes out of wallet-paid udhaar still in the shop's wallet: no longer due.
            await this.customerModel
              .updateOne(
                { _id: customer },
                [
                  {
                    $set: {
                      kaapyFunded: { $subtract: [{ $ifNull: ['$kaapyFunded', 0] }, fromShopWallet] },
                      shopUnsettled: { $max: [0, { $subtract: [{ $ifNull: ['$shopUnsettled', 0] }, fromShopWallet] }] },
                      walletUnsettled: {
                        $max: [
                          0,
                          {
                            $subtract: [
                              { $ifNull: ['$walletUnsettled', 0] },
                              { $max: [0, { $subtract: [fromShopWallet, { $ifNull: ['$shopUnsettled', 0] }] }] },
                            ],
                          },
                        ],
                      },
                    },
                  },
                ],
                { session, updatePipeline: true },
              )
              .exec();
          }
          if (toWallet > 0) {
            // Money goes into a customer's Kaapy wallet only as far as the shop's own Kaapy balance covers it
            // (else a shop could create wallet money from nothing). Paying off what they owe always works.
            const paid = await this.shopModel
              .updateOne({ _id: shop, payoutBalance: { $gte: toWallet } }, { $inc: { payoutBalance: -toWallet } }, { session })
              .exec();
            if (paid.modifiedCount !== 1) {
              const left = (await this.shopModel.findById(shop).select('payoutBalance').session(session).lean().exec())?.payoutBalance ?? 0;
              const available = Math.max(0, left);
              // The most cash this entry can take now: what they owed here plus what the shop's balance covers.
              const max = Math.max(0, updated.balance + dto.amount) + available;
              throw new HttpException(
                {
                  available,
                  code: 'shop_balance_low',
                  max,
                  message: `Your Kaapy balance covers only ${available / 100} rupees for this customer's Kaapy wallet`,
                  statusCode: HttpStatus.UNPROCESSABLE_ENTITY,
                },
                HttpStatus.UNPROCESSABLE_ENTITY,
              );
            }
          }
        }

        // Customers are told in the Kaapy app (if they signed in with this
        // phone number) or else by email. With messages off, or neither the app
        // nor an email for this customer, nothing will be sent: 'skipped'.
        const reachable = settings.notifyCustomers && (Boolean(updated.email) || hasApp);
        const notification: Partial<EntryNotification> =
          reachable
            ? {
                status: 'pending',
                language: resolveMessageLanguage(settings.messageLanguage, languageOf(shopDoc)),
                includeNote: settings.includeNote,
              }
            : { status: 'skipped' };

        const [entry] = await this.transactionModel.create(
          [
            {
              shopId: shop,
              customerId: customer,
              type: dto.type,
              amount: dto.amount,
              note: dto.note ?? null,
              balanceAfter: updated.balance,
              createdAt: now,
              clientRequestId: dto.clientRequestId,
              notification,
              ...(toShopWallet > 0 ? { toShopWallet } : {}),
              ...(fromShopWallet > 0 ? { fromShopWallet } : {}),
              ...(toWallet > 0 ? { toWallet } : {}),
            },
          ],
          { session },
        );
        // The shop's Kaapy money moved: "due until withdrawn" can't be more than what's there to withdraw
        // (cash that took money back out; or udhaar Kaapy paid while the shop owed Kaapy, which only paid that off).
        if (toShopWallet > 0 || walletPaid > 0 || fromShopWallet > 0 || toWallet > 0) {
          await trimUnsettledToBalance(this.customerModel, shop, session);
        }

        if (toWallet > 0) {
          await this.transactionModel.create(
            [
              {
                amount: toWallet,
                balanceAfter: finalBalance,
                clientRequestId: `to-wallet:${dto.clientRequestId}`,
                createdAt: now,
                customerId: customer,
                notification: { status: 'skipped' },
                shopId: shop,
                type: TransactionType.TO_WALLET,
              },
            ],
            { session },
          );
        }
        if (walletPaid > 0) {
          await this.transactionModel.create(
            [
              {
                amount: walletPaid,
                balanceAfter: finalBalance,
                clientRequestId: `wallet:${dto.clientRequestId}`,
                createdAt: now,
                customerId: customer,
                notification: { status: 'skipped' },
                shopId: shop,
                type: TransactionType.WALLET_PAID,
              },
            ],
            { session },
          );
        }
        saved = { entry, balance: finalBalance, phone: updated.phone, repaid: dto.type === TransactionType.GOT && hasApp };
      });
    } catch (error) {
      // The same request raced itself (double tap): the other copy won. Its
      // transaction committed and ours rolled back, so the balance moved once.
      if ((error as { code?: number }).code === DUPLICATE_KEY_ERROR) {
        const original = await this.findReplay(shop, customer, dto.clientRequestId);
        if (original) return original;
      }
      throw error;
    }

    if (!saved) throw new Error('Transaction finished without saving');
    // Paid everything back at every shop: the repayment cycle ends (score and limit can go up).
    if (saved.repaid) await this.cycles.settle(saved.phone);
    if (saved.entry.notification?.status === 'pending') {
      // In the background: saving never waits for the push or email. Only a
      // newly created entry gets here, so a retried request never notifies twice.
      void this.notificationService
        .sendEntryNotification(shop, saved.entry._id)
        .catch(() => this.logger.warn('Entry notification could not be started'));
    }
    return {
      transaction: this.toResponse(saved.entry),
      balance: saved.balance,
      created: true,
    };
  }

  async list(
    shopId: string,
    customerId: string,
    query: ListTransactionsQueryDto,
  ): Promise<TransactionListResponseDto> {
    const shop = new Types.ObjectId(shopId);
    await ensureDueWithinBalance(this.customerModel, shop);
    const customer = await this.findOwnCustomer(shop, this.customerObjectId(customerId));
    const limit = query.limit ?? DEFAULT_LIMIT;

    const filter: QueryFilter<TransactionDocument> = { shopId: shop, customerId: customer._id, type: HIDDEN_FROM_SHOP };
    if (query.cursor) {
      const { createdAt, id } = decodeCursor(query.cursor);
      filter.$or = [{ createdAt: { $lt: createdAt } }, { createdAt, _id: { $lt: id } }];
    }

    const docs = await this.transactionModel
      .find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .limit(limit + 1)
      .exec();
    const page = docs.slice(0, limit);
    const last = page[page.length - 1];

    return {
      items: page.map((doc) => this.toResponse(doc)),
      nextCursor: docs.length > limit && last ? encodeCursor(last) : null,
      balance: customer.balance,
      shopDue: shopDueOf(customer),
      receivedFromKaapy: receivedFromKaapyOf(customer),
    };
  }

  private async findReplay(
    shop: Types.ObjectId,
    customer: Types.ObjectId,
    clientRequestId: string,
  ): Promise<CreateResult | null> {
    const existing = await this.transactionModel.findOne({ shopId: shop, clientRequestId }).exec();
    if (!existing) return null;
    if (!existing.customerId.equals(customer)) {
      throw new ConflictException('This clientRequestId was already used for another customer');
    }
    const current = await this.customerModel
      .findOne({ _id: customer, shopId: shop })
      .select('balance')
      .lean()
      .exec();
    return {
      transaction: this.toResponse(existing),
      balance: current?.balance ?? existing.balanceAfter,
      created: false,
    };
  }

  /** Active customer of this shop; anything else is a 404. */
  private async findOwnCustomer(shop: Types.ObjectId, customer: Types.ObjectId) {
    const found = await this.customerModel
      .findOne({ _id: customer, shopId: shop, isArchived: false })
      .select('balance kaapyFunded shopUnsettled walletUnsettled')
      .lean()
      .exec();
    if (!found) throw new NotFoundException('Customer not found');
    return found;
  }

  private customerObjectId(id: string): Types.ObjectId {
    if (!isValidObjectId(id)) throw new NotFoundException('Customer not found');
    return new Types.ObjectId(id);
  }

  private toResponse(doc: TransactionDocument): TransactionResponseDto {
    return {
      id: doc.id,
      ref: doc.ref ?? null,
      customerId: doc.customerId.toString(),
      type: doc.type,
      amount: doc.amount,
      note: doc.note ?? null,
      balanceAfter: doc.balanceAfter,
      createdAt: doc.createdAt,
      notification: {
        // Entries saved before notifications existed have none: report 'unknown'.
        status: doc.notification?.status ?? 'unknown',
      },
      ...(doc.type === TransactionType.INTEREST
        ? { interestPeriod: doc.interestPeriod, kaapyShare: doc.kaapyShare, shopShare: doc.shopShare }
        : {}),
      ...(doc.toShopWallet ? { toShopWallet: doc.toShopWallet } : {}),
      ...(doc.fromShopWallet ? { fromShopWallet: doc.fromShopWallet } : {}),
      ...(doc.toWallet ? { toWallet: doc.toWallet } : {}),
    };
  }
}
