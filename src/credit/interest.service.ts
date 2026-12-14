import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import type { Connection } from 'mongoose';
import { Model, Types } from 'mongoose';
import { CustomerAccount, CustomerAccountDocument } from '../customer-app/schemas/customer-account.schema.js';
import { DeviceToken, DeviceTokenDocument } from '../customer-app/schemas/device-token.schema.js';
import { Customer, CustomerDocument } from '../customer/schemas/customer.schema.js';
import { FirebaseService } from '../firebase/firebase.service.js';
import { istPeriodStart } from '../reports/ist-period.js';
import { Shop, ShopDocument } from '../shop/schemas/shop.schema.js';
import { Transaction, TransactionDocument, TransactionType } from '../transaction/schemas/transaction.schema.js';
import { khataBalanceAt } from './balance-at.js';
import { monthlyInterest, splitInterest } from './credit.js';
import { KaapyDebt, KaapyDebtDocument } from './schemas/kaapy-debt.schema.js';

const DUPLICATE_KEY_ERROR = 11000;
const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;
/** How often the server checks whether this month's interest is done (it runs once per month). */
const CHECK_EVERY_MS = 60 * 60 * 1000;
const FIRST_CHECK_AFTER_MS = 15 * 1000;

/** 'YYYY-MM' of an IST month start. */
export function periodKey(monthStart: Date): string {
  const ist = new Date(monthStart.getTime() + IST_OFFSET_MS);
  return `${ist.getUTCFullYear()}-${String(ist.getUTCMonth() + 1).padStart(2, '0')}`;
}

export type InterestRunResult = { period: string; khatasCharged: number; debtsCharged: number; alreadyDone: boolean };

/**
 * Kaapy credit interest, 1st to 1st (India time). On the 1st of each month,
 * every khata of a customer who turned on Kaapy credit before that day gets
 * one interest entry: 2% of what they owed at 00:00 IST, for the whole month
 * ahead (paying back on the 2nd doesn't refund it; udhaar taken on the 20th
 * is free until the next 1st). 1% is the shop's, 1% Kaapy's. Debts Kaapy took
 * over after a cash-out get 2% too, all Kaapy's.
 *
 * Runs on its own (checked hourly, so a server that was down on the 1st
 * catches up), and every step is idempotent: at most one interest entry per
 * khata per month, one charge per debt per month.
 */
@Injectable()
export class InterestService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(InterestService.name);
  private timers: NodeJS.Timeout[] = [];
  private running = false;

  constructor(
    @InjectModel(CustomerAccount.name) private readonly accountModel: Model<CustomerAccountDocument>,
    @InjectModel(DeviceToken.name) private readonly deviceTokenModel: Model<DeviceTokenDocument>,
    @InjectModel(Customer.name) private readonly customerModel: Model<CustomerDocument>,
    @InjectModel(Transaction.name) private readonly transactionModel: Model<TransactionDocument>,
    @InjectModel(KaapyDebt.name) private readonly debtModel: Model<KaapyDebtDocument>,
    @InjectModel(Shop.name) private readonly shopModel: Model<ShopDocument>,
    @InjectConnection() private readonly connection: Connection,
    private readonly firebase: FirebaseService,
  ) {}

  onApplicationBootstrap(): void {
    if (process.env.NODE_ENV === 'test') return;
    const tick = () => {
      void this.runDue().catch((error: unknown) =>
        this.logger.error(`Interest run failed: ${error instanceof Error ? error.message : 'unknown error'}`),
      );
    };
    this.timers.push(setTimeout(tick, FIRST_CHECK_AFTER_MS));
    this.timers.push(setInterval(tick, CHECK_EVERY_MS));
  }

  onModuleDestroy(): void {
    this.timers.forEach((timer) => clearTimeout(timer));
  }

  /** Charges the current month (India time) if not done yet. */
  async runDue(now: Date = new Date()): Promise<InterestRunResult> {
    const monthStart = istPeriodStart('month', now)!;
    const period = periodKey(monthStart);
    const runs = this.connection.collection<{ _id: string; finishedAt: Date }>('credit_interest_runs');
    if (await runs.findOne({ _id: period })) return { alreadyDone: true, debtsCharged: 0, khatasCharged: 0, period };
    if (this.running) return { alreadyDone: false, debtsCharged: 0, khatasCharged: 0, period };
    this.running = true;
    try {
      const khatasCharged = await this.chargeKhatas(monthStart, period);
      const debtsCharged = await this.chargeDebts(monthStart, period);
      await runs.updateOne({ _id: period }, { $set: { finishedAt: new Date() } }, { upsert: true });
      if (khatasCharged + debtsCharged > 0) {
        this.logger.log(`Interest for ${period}: ${khatasCharged} khatas, ${debtsCharged} Kaapy debts`);
      }
      return { alreadyDone: false, debtsCharged, khatasCharged, period };
    } finally {
      this.running = false;
    }
  }

  private async chargeKhatas(monthStart: Date, period: string): Promise<number> {
    let charged = 0;
    // Customers who had turned credit on before the month began.
    const accounts = this.accountModel
      .find({ creditTermsAcceptedAt: { $lt: monthStart }, phone: { $type: 'string' } })
      .select('_id phone')
      .lean()
      .cursor();
    for await (const account of accounts) {
      let total = 0;
      const khatas = await this.customerModel
        .find({ isArchived: false, phone: account.phone })
        .select('_id shopId balance createdAt')
        .lean()
        .exec();
      for (const khata of khatas) {
        const owed = await this.balanceAt(khata, monthStart);
        const interest = monthlyInterest(owed);
        if (interest > 0 && (await this.addInterestEntry(khata._id, khata.shopId, interest, period))) {
          charged += 1;
          total += interest;
        }
      }
      if (total > 0) {
        await this.push(account._id, {
          body: `2% Kaapy credit interest for this month was added to your khatas: Rs.${(total / 100).toFixed(2)}.`,
          data: { kind: 'credit_interest', period },
          title: 'Kaapy credit: monthly interest',
        });
      }
    }
    return charged;
  }

  /** What the khata owed at the month start. */
  private balanceAt(khata: { _id: Types.ObjectId; balance: number; createdAt?: Date }, monthStart: Date): Promise<number> {
    return khataBalanceAt(this.transactionModel, khata, monthStart);
  }

  /** One interest entry, moving the balance with it. False if this month was already charged. */
  private async addInterestEntry(
    customerId: Types.ObjectId,
    shopId: Types.ObjectId,
    interest: number,
    period: string,
  ): Promise<boolean> {
    const { kaapyShare, shopShare } = splitInterest(interest);
    try {
      await this.connection.transaction(async (session) => {
        const now = new Date();
        const updated = await this.customerModel
          .findOneAndUpdate(
            { _id: customerId, isArchived: false },
            // The whole interest counts as Kaapy-paid: the shop gets its 1% now (below), Kaapy collects the rest.
            { $inc: { balance: interest, kaapyFunded: interest }, $set: { lastEntryAt: now } },
            { returnDocument: 'after', session },
          )
          .exec();
        if (!updated) throw new Error('khata gone');
        await this.transactionModel.create(
          [
            {
              amount: interest,
              balanceAfter: updated.balance,
              // Unique per shop: a second run in the same month can't add it again.
              clientRequestId: `interest:${period}:${customerId.toString()}`,
              createdAt: now,
              customerId,
              interestPeriod: period,
              kaapyShare,
              note: null,
              notification: { status: 'skipped' },
              shopId,
              shopShare,
              toShopWallet: shopShare,
              type: TransactionType.INTEREST,
            },
          ],
          { session },
        );
        // The shop's 1% goes into its Kaapy wallet now.
        await this.shopModel.updateOne({ _id: shopId }, { $inc: { payoutBalance: shopShare } }, { session }).exec();
      });
      return true;
    } catch (error) {
      if ((error as { code?: number }).code === DUPLICATE_KEY_ERROR) return false;
      if (error instanceof Error && error.message === 'khata gone') return false;
      throw error;
    }
  }

  private async chargeDebts(monthStart: Date, period: string): Promise<number> {
    let charged = 0;
    const debts = this.debtModel
      .find({ createdAt: { $lt: monthStart }, interestPeriods: { $ne: period }, status: 'open' })
      .select('_id')
      .lean()
      .cursor();
    for await (const { _id } of debts) {
      const done = await this.connection.transaction(async (session) => {
        const debt = await this.debtModel.findOne({ _id, interestPeriods: { $ne: period }, status: 'open' }).session(session).exec();
        if (!debt) return false;
        // What was owed at the month start.
        const atStart = [...debt.events].reverse().find((event) => event.at < monthStart)?.outstandingAfter ?? 0;
        const interest = monthlyInterest(atStart);
        debt.interestPeriods.push(period);
        if (interest > 0) {
          debt.outstanding += interest;
          debt.events.push({ amount: interest, at: new Date(), outstandingAfter: debt.outstanding, period, type: 'interest' });
        }
        await debt.save({ session });
        return interest > 0;
      });
      if (done) charged += 1;
    }
    return charged;
  }

  private async push(accountId: Types.ObjectId, message: { title: string; body: string; data: Record<string, string> }) {
    if (!this.firebase.isConfigured) return;
    const devices = await this.deviceTokenModel.find({ accountId }).sort({ updatedAt: -1 }).limit(10).select('token').lean().exec();
    if (devices.length === 0) return;
    const result = await this.firebase.sendToTokens(
      devices.map((device) => device.token),
      message,
    );
    if (result.invalidTokens.length > 0) {
      await this.deviceTokenModel.deleteMany({ token: { $in: result.invalidTokens } }).exec();
    }
  }
}
