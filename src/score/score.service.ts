import { Injectable, Logger, NotFoundException, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { type Connection, isValidObjectId, Model, Types } from 'mongoose';
import { khataBalanceAt } from '../credit/balance-at.js';
import { periodKey } from '../credit/interest.service.js';
import { KaapyDebt, KaapyDebtDocument } from '../credit/schemas/kaapy-debt.schema.js';
import {
  CustomerAccount,
  CustomerAccountDocument,
  type ScoreOverdueState,
} from '../customer-app/schemas/customer-account.schema.js';
import { Customer, CustomerDocument } from '../customer/schemas/customer.schema.js';
import { istPeriodStart } from '../reports/ist-period.js';
import { Transaction, TransactionDocument, TransactionType } from '../transaction/schemas/transaction.schema.js';
import {
  ScoreEvent,
  ScoreEventDocument,
  type ScoreEventType,
  ScoreStatement,
  ScoreStatementDocument,
} from './schemas/score.schema.js';
import { creditLimitOf } from '../credit/credit.js';
import { CreditCycleService, type LimitProgressView } from './credit-cycle.service.js';
import { LIMIT_CAP_PAISE, limitAfterBill } from './limit.rules.js';
import { applyScoreEvent } from './score-events.js';
import { bandOf, pointsBack, reviewStatement, SCORE_MAX, SCORE_START, type ScoreBand } from './score.rules.js';

const CHECK_EVERY_MS = 60 * 60 * 1000;
const FIRST_CHECK_AFTER_MS = 60 * 1000;
const DUPLICATE_KEY_ERROR = 11000;
/** Payments towards what a customer owes: shop "got" entries, online and wallet payments. */
const PAYMENT_TYPES = [TransactionType.GOT, TransactionType.PAID_ONLINE, TransactionType.WALLET_PAID];

export type ScoreEventView = {
  id: string;
  type: ScoreEventType;
  delta: number;
  scoreAfter: number;
  period: string | null;
  due: number | null;
  paid: number | null;
  lateMonths: number | null;
  createdAt: Date;
};

export type ScoreStatementView = {
  period: string;
  due: number;
  shopsDue: number;
  kaapyDue: number;
  dueBy: Date;
  paid: number;
  outcome: ScoreStatement['outcome'];
};

export type ScoreView = {
  score: number;
  max: typeof SCORE_MAX;
  band: ScoreBand;
  overdue: {
    remaining: number;
    lateMonths: number;
    pointsLost: number;
    pointsBack: number;
    since: Date;
  } | null;
  current: ScoreStatementView | null;
  events: ScoreEventView[];
  /** The credit limit, what the next step needs and the last limit changes. */
  limit: LimitProgressView | null;
};

export type ScoreRunResult = { period: string; alreadyDone: boolean; reviewed: number; statements: number; recovered: number };

type ScoreAccount = Pick<CustomerAccount, 'phone' | 'score' | 'scoreOverdue'> & { _id: Types.ObjectId };

function nextMonthStart(monthStart: Date): Date {
  return istPeriodStart('month', new Date(monthStart.getTime() + 32 * 24 * 60 * 60 * 1000))!;
}

function previousMonthStart(monthStart: Date): Date {
  return istPeriodStart('month', new Date(monthStart.getTime() - 1))!;
}

/**
 * Kaapy score: CIBIL-like, 0 to 100, new customers start at 75.
 *
 * On the 1st of each month, once that month's interest is charged, each
 * customer gets a statement: everything they owe (shops + Kaapy, interest
 * included). On the next 1st it is reviewed against what they paid that
 * month: paid in full +3; at least half: half the late penalty; less:
 * -10 / -15 / -20 for the 1st / 2nd / 3rd+ late month in a row. While late
 * they are overdue; paying the overdue amount gives back what that run cost
 * them, less 2 points per late month (the late mark).
 *
 * Every change is idempotent (unique statement per month, unique key per
 * event), so a re-run or two servers checking at once change nothing twice.
 * Information only: the score doesn't change limits.
 */
@Injectable()
export class ScoreService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(ScoreService.name);
  private timers: NodeJS.Timeout[] = [];
  private running = false;

  constructor(
    @InjectModel(CustomerAccount.name) private readonly accountModel: Model<CustomerAccountDocument>,
    @InjectModel(Customer.name) private readonly customerModel: Model<CustomerDocument>,
    @InjectModel(Transaction.name) private readonly transactionModel: Model<TransactionDocument>,
    @InjectModel(KaapyDebt.name) private readonly debtModel: Model<KaapyDebtDocument>,
    @InjectModel(ScoreStatement.name) private readonly statementModel: Model<ScoreStatementDocument>,
    @InjectModel(ScoreEvent.name) private readonly eventModel: Model<ScoreEventDocument>,
    @InjectConnection() private readonly connection: Connection,
    private readonly cycles: CreditCycleService,
  ) {}

  onApplicationBootstrap(): void {
    if (process.env.NODE_ENV === 'test') return;
    const tick = () => {
      void this.tick().catch((error: unknown) =>
        this.logger.error(`Score check failed: ${error instanceof Error ? error.message : 'unknown error'}`),
      );
    };
    this.timers.push(setTimeout(tick, FIRST_CHECK_AFTER_MS));
    this.timers.push(setInterval(tick, CHECK_EVERY_MS));
  }

  onModuleDestroy(): void {
    this.timers.forEach((timer) => clearTimeout(timer));
  }

  private async tick(): Promise<void> {
    // Accounts from before the score existed start at 75 too.
    await this.accountModel.updateMany({ score: { $exists: false } }, { $set: { score: SCORE_START } }).exec();
    // Nobody's limit goes above the cap (limits an admin set higher before the cap existed).
    await this.accountModel.updateMany({ creditLimit: { $gt: LIMIT_CAP_PAISE } }, { $set: { creditLimit: LIMIT_CAP_PAISE } }).exec();
    await this.runDue();
    await this.sweepOverdue();
  }

  // ---- Monthly review ---------------------------------------------------------------------------

  /**
   * The month's review, once this month's interest has been charged:
   * recovery checks, last month's statements reviewed, this month's made.
   */
  async runDue(now: Date = new Date()): Promise<ScoreRunResult> {
    const monthStart = istPeriodStart('month', now)!;
    const period = periodKey(monthStart);
    const result: ScoreRunResult = { alreadyDone: false, period, recovered: 0, reviewed: 0, statements: 0 };
    const runs = this.connection.collection<{ _id: string; finishedAt: Date }>('score_runs');
    if (await runs.findOne({ _id: period })) return { ...result, alreadyDone: true };
    // Statements include this month's interest: wait for it.
    const interest = await this.connection.collection<{ _id: string }>('credit_interest_runs').findOne({ _id: period });
    if (!interest || this.running) return result;
    this.running = true;
    try {
      const previousStart = previousMonthStart(monthStart);
      const previousPeriod = periodKey(previousStart);
      const accounts = this.accountModel
        .find({ phone: { $type: 'string' } })
        .select('_id phone score scoreOverdue')
        .lean()
        .cursor();
      for await (const raw of accounts) {
        let account = raw as ScoreAccount;
        if (await this.checkRecovery(account, monthStart)) {
          result.recovered += 1;
          account = (await this.findScoreAccount(account._id)) ?? account;
        }
        if (await this.review(account, previousPeriod, monthStart)) result.reviewed += 1;
        if (await this.makeStatement(account, period, monthStart)) result.statements += 1;
      }
      await runs.updateOne({ _id: period }, { $set: { finishedAt: new Date() } }, { upsert: true });
      this.logger.log(`Score ${period}: ${result.reviewed} reviewed, ${result.statements} statements, ${result.recovered} recovered`);
      return result;
    } finally {
      this.running = false;
    }
  }

  /** Overdue customers who have paid since: give the points back without waiting for the 1st. */
  async sweepOverdue(now: Date = new Date()): Promise<number> {
    let recovered = 0;
    const accounts = this.accountModel
      .find({ scoreOverdue: { $ne: null } })
      .select('_id phone score scoreOverdue')
      .lean()
      .cursor();
    for await (const account of accounts) {
      if (await this.checkRecovery(account as ScoreAccount, now)) recovered += 1;
    }
    return recovered;
  }

  /** What they owed on the 1st (after interest), as this month's statement. */
  private async makeStatement(account: ScoreAccount, period: string, monthStart: Date): Promise<boolean> {
    if (await this.statementModel.exists({ accountId: account._id, period }).exec()) return false;
    const [shopsDue, kaapyDue] = await Promise.all([this.shopsOwedAt(account, monthStart, period), this.kaapyOwedAt(account, monthStart, period)]);
    try {
      await this.statementModel.create({
        accountId: account._id,
        at: monthStart,
        due: shopsDue + kaapyDue,
        dueBy: nextMonthStart(monthStart),
        kaapyDue,
        outcome: 'open',
        period,
        shopsDue,
      });
      return true;
    } catch (error) {
      if ((error as { code?: number }).code === DUPLICATE_KEY_ERROR) return false;
      throw error;
    }
  }

  /** Last month's statement vs what they paid during that month. */
  private async review(account: ScoreAccount, period: string, monthStart: Date): Promise<boolean> {
    const statement = await this.statementModel.findOne({ accountId: account._id, outcome: 'open', period }).exec();
    if (!statement) return false;
    const paid = await this.paidBetween(account, statement.at, monthStart);
    const overdue = account.scoreOverdue ?? null;
    const review = reviewStatement(statement.due, paid, overdue?.lateMonths ?? 0);
    const reviewedAt = new Date();
    if (review.outcome === 'nothing_due') {
      await this.statementModel
        .updateOne({ _id: statement._id, outcome: 'open' }, { $set: { outcome: 'nothing_due', paid, reviewedAt } })
        .exec();
      return true;
    }
    await this.connection.transaction(async (session) => {
      const closed = await this.statementModel
        .updateOne({ _id: statement._id, outcome: 'open' }, { $set: { outcome: review.outcome, paid, reviewedAt } }, { session })
        .exec();
      if (closed.modifiedCount !== 1) return; // reviewed by someone else
      const base = { due: statement.due, paid, period };
      if (review.outcome === 'on_time') {
        // Points for paying come per good repayment cycle; a bill paid in full only records the outcome.
        if (review.delta !== 0) {
          await this.applyEvent(account._id, `review:${period}`, 'on_time', review.delta, { ...base, lateMonths: null }, undefined, session);
        }
        return;
      }
      await this.applyEvent(
        account._id,
        `review:${period}`,
        review.outcome,
        review.delta,
        { ...base, lateMonths: review.lateMonths },
        (applied) => ({
          asOf: monthStart,
          lateMonths: review.lateMonths,
          pointsLost: (overdue?.pointsLost ?? 0) - applied,
          remaining: review.remaining,
          since: overdue?.since ?? monthStart,
        }),
        session,
      );
      // The limit: freeze, down 1 or 2 steps, or back to the start; never above what the new score allows.
      const after = await this.accountModel.findById(account._id).select('score creditLimit').session(session).lean().exec();
      if (!after) return;
      const before = creditLimitOf(after);
      const score = after.score ?? SCORE_START;
      const change = limitAfterBill({ limit: before, lateMonths: review.lateMonths, outcome: review.outcome, score });
      if (change.reason) {
        await this.cycles.applyBillChange(
          account._id,
          { after: change.limit, before, freezeCycles: change.freezeCycles, lateMonths: review.lateMonths, period, reason: change.reason, score },
          session,
        );
      }
    });
    return true;
  }

  /** Paid the overdue amount since the late review: points back, less the late mark. */
  private async checkRecovery(account: ScoreAccount, until: Date): Promise<boolean> {
    const overdue = account.scoreOverdue;
    if (!overdue) return false;
    const paid = await this.paidBetween(account, new Date(overdue.asOf), until);
    if (paid < overdue.remaining) return false;
    const back = pointsBack(overdue.pointsLost, overdue.lateMonths);
    return this.connection.transaction(async (session) =>
      this.applyEvent(
        account._id,
        `recovered:${new Date(overdue.asOf).toISOString()}`,
        'recovered',
        back,
        { due: overdue.remaining, lateMonths: overdue.lateMonths, paid, period: null },
        () => null,
        session,
      ),
    );
  }

  /**
   * Moves the score (kept within 0 to 100) and records why, once per key.
   * `overdue` (given the points actually applied) replaces the overdue state;
   * undefined leaves it. False if this key was already applied.
   */
  private async applyEvent(
    accountId: Types.ObjectId,
    key: string,
    type: ScoreEventType,
    delta: number,
    details: Pick<ScoreEvent, 'period' | 'due' | 'paid' | 'lateMonths'>,
    overdue: ((applied: number) => ScoreOverdueState | null) | undefined,
    session: import('mongoose').ClientSession,
  ): Promise<boolean> {
    const after = await applyScoreEvent(
      { account: this.accountModel, event: this.eventModel },
      { accountId, delta, details, key, overdue, type },
      session,
    );
    return after !== null;
  }

  // ---- Money ----------------------------------------------------------------------------------

  private async khatasOf(account: ScoreAccount) {
    if (!account.phone) return [];
    return this.customerModel.find({ phone: account.phone }).select('_id shopId balance createdAt isArchived').lean().exec();
  }

  /** Owed to shops at the month start, plus this month's interest on it. */
  private async shopsOwedAt(account: ScoreAccount, monthStart: Date, period: string): Promise<number> {
    let total = 0;
    for (const khata of await this.khatasOf(account)) {
      if (khata.isArchived) continue;
      const owed = await khataBalanceAt(this.transactionModel, khata, monthStart);
      if (owed <= 0) continue;
      const interest = await this.transactionModel
        .findOne({ customerId: khata._id, interestPeriod: period, type: TransactionType.INTEREST })
        .select('amount')
        .lean()
        .exec();
      total += owed + (interest?.amount ?? 0);
    }
    return total;
  }

  /** Owed to Kaapy (after shops cashed out) at the month start, plus this month's interest. */
  private async kaapyOwedAt(account: ScoreAccount, monthStart: Date, period: string): Promise<number> {
    const debts = await this.debtModel.find({ accountId: account._id, createdAt: { $lt: monthStart } }).select('events').lean().exec();
    let total = 0;
    for (const debt of debts) {
      const atStart = [...debt.events].reverse().find((event) => event.at < monthStart)?.outstandingAfter ?? 0;
      const interest = debt.events.find((event) => event.type === 'interest' && event.period === period)?.amount ?? 0;
      total += atStart > 0 ? atStart + interest : 0;
    }
    return total;
  }

  /** What they paid shops and Kaapy in [from, to). */
  private async paidBetween(account: ScoreAccount, from: Date, to: Date): Promise<number> {
    if (to <= from) return 0;
    const khataIds = (await this.khatasOf(account)).map((khata) => khata._id);
    const [toShops, toKaapy] = await Promise.all([
      khataIds.length === 0
        ? Promise.resolve([])
        : this.transactionModel
            .aggregate<{ total: number }>([
              { $match: { createdAt: { $gte: from, $lt: to }, customerId: { $in: khataIds }, type: { $in: PAYMENT_TYPES } } },
              { $group: { _id: null, total: { $sum: '$amount' } } },
            ])
            .exec(),
      this.debtModel
        .aggregate<{ total: number }>([
          { $match: { accountId: account._id } },
          { $unwind: '$events' },
          { $match: { 'events.at': { $gte: from, $lt: to }, 'events.type': 'repayment' } },
          { $group: { _id: null, total: { $sum: '$events.amount' } } },
        ])
        .exec(),
    ]);
    return (toShops[0]?.total ?? 0) + (toKaapy[0]?.total ?? 0);
  }

  // ---- Views ----------------------------------------------------------------------------------

  /** The customer's score; checks for recovery first so a payment just made shows at once. */
  async view(accountId: string, options: { events: number; statements?: number } = { events: 30 }): Promise<ScoreView & { statements?: ScoreStatementView[] }> {
    const id = this.objectId(accountId);
    let account = await this.findScoreAccount(id);
    if (!account) throw new NotFoundException('Customer not found');
    const now = new Date();
    if (await this.checkRecovery(account, now)) account = (await this.findScoreAccount(id))!;
    const [events, statements] = await Promise.all([
      this.eventModel.find({ accountId: id }).sort({ createdAt: -1, _id: -1 }).limit(options.events).lean().exec(),
      this.statementModel
        .find({ accountId: id })
        .sort({ at: -1 })
        .limit(Math.max(options.statements ?? 1, 1))
        .lean()
        .exec(),
    ]);
    const statementViews = await Promise.all(
      statements.map(async (statement) => ({
        due: statement.due,
        dueBy: statement.dueBy,
        kaapyDue: statement.kaapyDue,
        outcome: statement.outcome,
        paid: statement.outcome === 'open' ? await this.paidBetween(account, statement.at, now) : (statement.paid ?? 0),
        period: statement.period,
        shopsDue: statement.shopsDue,
      })),
    );
    const score = account.score ?? SCORE_START;
    const overdue = account.scoreOverdue ?? null;
    return {
      band: bandOf(score),
      current: statementViews[0] ?? null,
      events: events.map((event) => ({
        createdAt: event.createdAt,
        delta: event.delta,
        due: event.due ?? null,
        id: event._id.toString(),
        lateMonths: event.lateMonths ?? null,
        paid: event.paid ?? null,
        period: event.period ?? null,
        scoreAfter: event.scoreAfter,
        type: event.type,
      })),
      max: SCORE_MAX,
      overdue: overdue
        ? {
            lateMonths: overdue.lateMonths,
            pointsBack: pointsBack(overdue.pointsLost, overdue.lateMonths),
            pointsLost: overdue.pointsLost,
            remaining: Math.max(0, overdue.remaining - (await this.paidBetween(account, new Date(overdue.asOf), now))),
            since: overdue.since,
          }
        : null,
      limit: await this.cycles.progress(id),
      score,
      ...(options.statements ? { statements: statementViews } : {}),
    };
  }

  /** Average and band counts for the admin overview. */
  async distribution() {
    const [row] = await this.accountModel
      .aggregate<{ average: number | null; excellent: number; good: number; fair: number; poor: number; overdue: number }>([
        { $project: { overdue: { $cond: [{ $ifNull: ['$scoreOverdue', false] }, 1, 0] }, score: { $ifNull: ['$score', SCORE_START] } } },
        {
          $group: {
            _id: null,
            average: { $avg: '$score' },
            excellent: { $sum: { $cond: [{ $gte: ['$score', 85] }, 1, 0] } },
            fair: { $sum: { $cond: [{ $and: [{ $gte: ['$score', 50] }, { $lt: ['$score', 70] }] }, 1, 0] } },
            good: { $sum: { $cond: [{ $and: [{ $gte: ['$score', 70] }, { $lt: ['$score', 85] }] }, 1, 0] } },
            overdue: { $sum: '$overdue' },
            poor: { $sum: { $cond: [{ $lt: ['$score', 50] }, 1, 0] } },
          },
        },
      ])
      .exec();
    return {
      average: row?.average === null || row?.average === undefined ? null : Math.round(row.average * 10) / 10,
      excellent: row?.excellent ?? 0,
      fair: row?.fair ?? 0,
      good: row?.good ?? 0,
      overdue: row?.overdue ?? 0,
      poor: row?.poor ?? 0,
    };
  }

  private findScoreAccount(id: Types.ObjectId): Promise<ScoreAccount | null> {
    return this.accountModel.findById(id).select('_id phone score scoreOverdue').lean().exec() as Promise<ScoreAccount | null>;
  }

  private objectId(id: string): Types.ObjectId {
    if (!isValidObjectId(id)) throw new NotFoundException('Customer not found');
    return new Types.ObjectId(id);
  }
}
