import { Injectable, Logger } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { type ClientSession, type Connection, Model, Types } from 'mongoose';
import { creditLimitOf, creditUsed, STARTING_CREDIT_PAISE } from '../credit/credit.js';
import { CustomerAccount, CustomerAccountDocument } from '../customer-app/schemas/customer-account.schema.js';
import { DeviceToken, DeviceTokenDocument } from '../customer-app/schemas/device-token.schema.js';
import { Customer, CustomerDocument } from '../customer/schemas/customer.schema.js';
import { FirebaseService } from '../firebase/firebase.service.js';
import {
  cyclePoints,
  cycleReasons,
  DAY_MS,
  GOOD_CYCLE,
  LIMIT_CAP_PAISE,
  type LimitStep,
  nextStepCheck,
} from './limit.rules.js';
import {
  CreditCycle,
  CreditCycleDocument,
  type CycleReason,
  LimitEvent,
  LimitEventDocument,
  type LimitChangeReason,
  type StepBlocker,
} from './schemas/credit-cycle.schema.js';
import { ScoreEvent, ScoreEventDocument } from './schemas/score.schema.js';
import { applyScoreEvent } from './score-events.js';
import { SCORE_START } from './score.rules.js';

const DUPLICATE_KEY_ERROR = 11000;

type CycleAccount = Pick<
  CustomerAccount,
  'creditLimit' | 'creditBlockedAt' | 'suspendedAt' | 'scoreOverdue' | 'score' | 'limitFreezeCycles' | 'createdAt' | 'phone'
> & { _id: Types.ObjectId };

const ACCOUNT_FIELDS = 'creditLimit creditBlockedAt suspendedAt scoreOverdue score limitFreezeCycles createdAt phone';

export type LimitRequirement = { key: Exclude<StepBlocker, 'max' | 'frozen'>; have: number; need: number; ok: boolean };

export type LimitProgressView = {
  /** Paise. */
  limit: number;
  /** Paise: nobody goes above it. */
  max: number;
  /** The next step and what it needs; null at the top. */
  next: { limit: number; requirements: LimitRequirement[] } | null;
  /** Good cycles that still give no step up (after a partly paid bill). */
  frozenCycles: number;
  goodCycles: number;
  /** The cycle running now: pay it all back by payBy, after at least minHoldHours, to count. */
  cycle: { startedAt: Date; payBy: Date; countsAfter: Date; peakUsed: number; limitAtStart: number; minUse: number } | null;
  history: { id: string; reason: LimitChangeReason; before: number; after: number; createdAt: Date; freezeCycles: number | null }[];
};

export type AdminCycleView = {
  id: string;
  status: CreditCycle['status'];
  startedAt: Date;
  endedAt: Date | null;
  limitAtStart: number;
  peakUsed: number;
  repaidCash: number;
  repaidOnline: number;
  shops: number;
  reasons: CycleReason[];
  points: number;
  stepBlockers: StepBlocker[];
  limitBefore: number | null;
  limitAfter: number | null;
};

/**
 * Repayment cycles and the credit limit. A cycle starts when a customer's
 * Kaapy credit used goes from ₹0 to more and ends when it is back to ₹0 at
 * every shop. When it ends, a good cycle (limit.rules.ts) raises the score at
 * once and the limit one step if the ladder allows. Down moves come with the
 * monthly bill review (score.service.ts) and a shop cash-out (here).
 *
 * Recording use and repayments runs inside the caller's MongoDB transaction;
 * ending a cycle runs after it commits (settle), once (open → closing claim).
 */
@Injectable()
export class CreditCycleService {
  private readonly logger = new Logger(CreditCycleService.name);

  constructor(
    @InjectModel(CreditCycle.name) private readonly cycleModel: Model<CreditCycleDocument>,
    @InjectModel(LimitEvent.name) private readonly limitEventModel: Model<LimitEventDocument>,
    @InjectModel(ScoreEvent.name) private readonly scoreEventModel: Model<ScoreEventDocument>,
    @InjectModel(CustomerAccount.name) private readonly accountModel: Model<CustomerAccountDocument>,
    @InjectModel(Customer.name) private readonly customerModel: Model<CustomerDocument>,
    @InjectModel(DeviceToken.name) private readonly deviceTokenModel: Model<DeviceTokenDocument>,
    @InjectConnection() private readonly connection: Connection,
    private readonly firebase: FirebaseService,
  ) {}

  // ---- Hooks (inside the caller's transaction) -------------------------------------------------

  /** Udhaar a shop gave that Kaapy credit paid (not the customer's wallet): opens or grows the cycle. */
  async recordUse(account: { _id: Types.ObjectId; creditLimit?: number | null }, phone: string, shopId: Types.ObjectId, amount: number, session: ClientSession): Promise<void> {
    if (amount <= 0) return;
    const used = await creditUsed(this.customerModel, phone, session);
    await this.cycleModel
      .updateOne(
        { accountId: account._id, status: 'open' },
        {
          $inc: { [`shops.${shopId.toString()}`]: amount },
          $max: { peakUsed: used },
          $setOnInsert: { limitAtStart: creditLimitOf(account), startedAt: new Date() },
        },
        { session, upsert: true },
      )
      .exec();
  }

  /** A repayment towards a khata (cash entry or online): counted on the open cycle, if any. */
  async recordRepaid(phone: string, kind: 'cash' | 'online', amount: number, session: ClientSession): Promise<void> {
    if (amount <= 0) return;
    const account = await this.accountModel.findOne({ phone }).select('_id').session(session).lean().exec();
    if (!account) return;
    await this.cycleModel
      .updateOne({ accountId: account._id, status: 'open' }, { $inc: { [kind === 'cash' ? 'repaidCash' : 'repaidOnline']: amount } }, { session })
      .exec();
  }

  /** A shop cashed out the khata (the customer didn't pay): the cycle is cancelled and the limit goes back to the start. */
  async onCashOut(accountId: Types.ObjectId, session: ClientSession): Promise<void> {
    const now = new Date();
    await this.cycleModel
      .updateOne({ accountId, status: 'open' }, { $set: { endedAt: now, reasons: ['cash_out'], status: 'cancelled' } }, { session })
      .exec();
    const account = await this.accountModel.findById(accountId).select('creditLimit score').session(session).lean().exec();
    if (!account) return;
    const before = creditLimitOf(account);
    if (before > STARTING_CREDIT_PAISE) {
      await this.setLimit(accountId, before, STARTING_CREDIT_PAISE, 'shop_cash_out', { score: account.score ?? SCORE_START }, session);
    }
  }

  /** Records an admin's change (the caller saved it). */
  async recordAdminChange(accountId: Types.ObjectId, before: number, after: number, score: number): Promise<void> {
    if (before === after) return;
    await this.limitEventModel.create({ accountId, after, before, reason: 'admin', score });
  }

  /** Saves a lower limit or a freeze from the monthly review, inside its transaction. */
  async applyBillChange(
    accountId: Types.ObjectId,
    change: { before: number; after: number; reason: LimitChangeReason; freezeCycles: number; score: number; period: string; lateMonths: number },
    session: ClientSession,
  ): Promise<void> {
    if (change.freezeCycles > 0) {
      await this.accountModel
        .updateOne({ _id: accountId }, { $max: { limitFreezeCycles: change.freezeCycles } }, { session })
        .exec();
    }
    if (change.after < change.before) {
      await this.setLimit(accountId, change.before, change.after, change.reason, change, session);
    } else if (change.freezeCycles > 0) {
      await this.limitEventModel.create(
        [{ accountId, after: change.before, before: change.before, freezeCycles: change.freezeCycles, lateMonths: change.lateMonths, period: change.period, reason: change.reason, score: change.score }],
        { session },
      );
    }
  }

  // ---- After the caller's transaction ------------------------------------------------------------

  /** After a repayment: if nothing is owed any more at any shop, the open cycle ends now. */
  async settle(phone: string): Promise<void> {
    try {
      const account = (await this.accountModel.findOne({ phone }).select(ACCOUNT_FIELDS).lean().exec()) as CycleAccount | null;
      if (!account) return;
      if ((await creditUsed(this.customerModel, phone)) > 0) return;
      const claimed = await this.cycleModel
        .findOneAndUpdate({ accountId: account._id, status: 'open' }, { $set: { endedAt: new Date(), status: 'closing' } }, { returnDocument: 'after' })
        .exec();
      if (claimed) await this.close(claimed, account);
    } catch (error) {
      // The repayment itself is saved; a failed cycle check must never undo it.
      this.logger.error(`Cycle check failed: ${error instanceof Error ? error.message : 'unknown error'}`);
    }
  }

  private async close(cycle: CreditCycleDocument, account: CycleAccount): Promise<void> {
    const endedAt = cycle.endedAt!;
    const since30 = new Date(endedAt.getTime() - 30 * DAY_MS);
    const primaryShopId = this.primaryShop(cycle);
    const [lastGood, goodAtShop] = await Promise.all([
      this.cycleModel.findOne({ accountId: account._id, status: 'good' }).sort({ endedAt: -1 }).select('endedAt').lean().exec(),
      primaryShopId
        ? this.cycleModel.countDocuments({ accountId: account._id, endedAt: { $gte: since30 }, primaryShopId, status: 'good' }).exec()
        : Promise.resolve(0),
    ]);
    const reasons = cycleReasons({
      blocked: Boolean(account.creditBlockedAt),
      endedAt,
      goodAtShopIn30Days: goodAtShop,
      lastGoodEndedAt: lastGood?.endedAt ?? null,
      limitAtStart: cycle.limitAtStart,
      overdue: Boolean(account.scoreOverdue),
      peakUsed: cycle.peakUsed,
      startedAt: cycle.startedAt,
      suspended: Boolean(account.suspendedAt),
    });

    if (reasons.length > 0) {
      await this.cycleModel
        .updateOne({ _id: cycle._id, status: 'closing' }, { $set: { primaryShopId, reasons, status: 'not_counted' } })
        .exec();
      return;
    }

    let stepped: LimitStep | null = null;
    let limitBefore = 0;
    await this.connection.transaction(async (session) => {
      const fresh = (await this.accountModel.findById(account._id).select(ACCOUNT_FIELDS).session(session).lean().exec()) as CycleAccount | null;
      if (!fresh) return;
      const gained = await this.cycleModel
        .aggregate<{ total: number }>([
          { $match: { accountId: account._id, endedAt: { $gte: since30 }, status: 'good' } },
          { $group: { _id: null, total: { $sum: '$points' } } },
        ])
        .session(session)
        .exec();
      const points = cyclePoints(cycle.startedAt, endedAt, gained[0]?.total ?? 0);
      let score = fresh.score ?? SCORE_START;
      if (points > 0) {
        score =
          (await applyScoreEvent(
            { account: this.accountModel, event: this.scoreEventModel },
            { accountId: account._id, delta: points, details: { paid: cycle.repaidCash + cycle.repaidOnline }, key: `cycle:${cycle.id as string}`, type: 'good_cycle' },
            session,
          )) ?? score;
      }
      // The cycle counts as good before the ladder check (it is one of the good cycles).
      await this.cycleModel
        .updateOne({ _id: cycle._id }, { $set: { points, primaryShopId, reasons: [], status: 'good' } }, { session })
        .exec();

      limitBefore = creditLimitOf(fresh);
      const blockers: StepBlocker[] = [];
      if ((fresh.limitFreezeCycles ?? 0) > 0) {
        blockers.push('frozen');
        await this.accountModel.updateOne({ _id: account._id }, { $inc: { limitFreezeCycles: -1 } }, { session }).exec();
      } else {
        const check = nextStepCheck(await this.ladderFacts(fresh, score, session));
        blockers.push(...check.missing);
        if (check.missing.length === 0 && check.next) {
          stepped = check.next;
          await this.setLimit(account._id, limitBefore, Math.min(check.next.limit, LIMIT_CAP_PAISE), 'good_cycle', { cycleId: cycle._id, score }, session);
        }
      }
      await this.cycleModel
        .updateOne(
          { _id: cycle._id },
          { $set: { limitAfter: stepped ? (stepped as LimitStep).limit : limitBefore, limitBefore, stepBlockers: blockers } },
          { session },
        )
        .exec();
    });
    if (stepped) {
      const limit = (stepped as LimitStep).limit;
      await this.push(account._id, {
        body: `You paid back on time, so your Kaapy credit limit went up from Rs.${limitBefore / 100} to Rs.${limit / 100}.`,
        data: { kind: 'credit_limit', limit: String(limit) },
        title: 'Your Kaapy limit went up',
      });
    }
  }

  // ---- Views -----------------------------------------------------------------------------------

  /** The customer's limit, what the next step needs, the cycle running now and the last changes. */
  async progress(accountId: Types.ObjectId): Promise<LimitProgressView | null> {
    const account = (await this.accountModel.findById(accountId).select(ACCOUNT_FIELDS).lean().exec()) as CycleAccount | null;
    if (!account) return null;
    const score = account.score ?? SCORE_START;
    const [facts, open, history] = await Promise.all([
      this.ladderFacts(account, score),
      this.cycleModel.findOne({ accountId, status: 'open' }).lean().exec(),
      this.limitEventModel.find({ accountId }).sort({ createdAt: -1, _id: -1 }).limit(20).lean().exec(),
    ]);
    const { next } = nextStepCheck(facts);
    const needs: Omit<LimitRequirement, 'ok'>[] = next
      ? [
          { have: score, key: 'score', need: next.minScore },
          { have: facts.goodCycles, key: 'cycles', need: next.minCycles },
          { have: facts.accountAgeDays, key: 'age', need: next.minAccountAgeDays },
          ...(next.minShops > 1 ? [{ have: facts.shops, key: 'shops' as const, need: next.minShops }] : []),
          ...(next.minOnlinePercent > 0 ? [{ have: facts.onlinePercent, key: 'online' as const, need: next.minOnlinePercent }] : []),
        ]
      : [];
    const requirements: LimitRequirement[] = needs.map((item) => ({ ...item, ok: item.have >= item.need }));
    return {
      cycle: open
        ? {
            countsAfter: new Date(open.startedAt.getTime() + GOOD_CYCLE.minHoldHours * 60 * 60 * 1000),
            limitAtStart: open.limitAtStart,
            minUse: Math.ceil((open.limitAtStart * GOOD_CYCLE.minUsePercent) / 100),
            payBy: new Date(open.startedAt.getTime() + GOOD_CYCLE.repayWithinDays * DAY_MS),
            peakUsed: open.peakUsed,
            startedAt: open.startedAt,
          }
        : null,
      frozenCycles: account.limitFreezeCycles ?? 0,
      goodCycles: facts.goodCycles,
      history: history.map((event) => ({
        after: event.after,
        before: event.before,
        createdAt: event.createdAt,
        freezeCycles: event.freezeCycles ?? null,
        id: event._id.toString(),
        reason: event.reason,
      })),
      limit: creditLimitOf(account),
      max: LIMIT_CAP_PAISE,
      next: next ? { limit: next.limit, requirements } : null,
    };
  }

  /** The last cycles, for the admin panel. */
  async adminCycles(accountId: Types.ObjectId): Promise<AdminCycleView[]> {
    const cycles = await this.cycleModel.find({ accountId }).sort({ startedAt: -1, _id: -1 }).limit(30).lean().exec();
    return cycles.map((cycle) => ({
      endedAt: cycle.endedAt ?? null,
      id: cycle._id.toString(),
      limitAfter: cycle.limitAfter ?? null,
      limitAtStart: cycle.limitAtStart,
      limitBefore: cycle.limitBefore ?? null,
      peakUsed: cycle.peakUsed,
      points: cycle.points,
      reasons: cycle.reasons,
      repaidCash: cycle.repaidCash,
      repaidOnline: cycle.repaidOnline,
      shops: Object.keys(cycle.shops ?? {}).length,
      startedAt: cycle.startedAt,
      status: cycle.status,
      stepBlockers: cycle.stepBlockers,
    }));
  }

  // ---- Helpers ---------------------------------------------------------------------------------

  private async ladderFacts(account: CycleAccount, score: number, session?: ClientSession) {
    const [row] = await this.cycleModel
      .aggregate<{ count: number; shops: Types.ObjectId[]; online: number; cash: number }>([
        { $match: { accountId: account._id, status: 'good' } },
        {
          $group: {
            _id: null,
            cash: { $sum: '$repaidCash' },
            count: { $sum: 1 },
            online: { $sum: '$repaidOnline' },
            shops: { $addToSet: '$primaryShopId' },
          },
        },
      ])
      .session(session ?? null)
      .exec();
    const repaid = (row?.online ?? 0) + (row?.cash ?? 0);
    const createdAt = account.createdAt ? new Date(account.createdAt) : new Date();
    return {
      accountAgeDays: Math.floor((Date.now() - createdAt.getTime()) / DAY_MS),
      goodCycles: row?.count ?? 0,
      limit: creditLimitOf(account),
      onlinePercent: repaid > 0 ? Math.floor(((row?.online ?? 0) * 100) / repaid) : 0,
      score,
      shops: (row?.shops ?? []).filter(Boolean).length,
    };
  }

  private primaryShop(cycle: CreditCycleDocument): Types.ObjectId | null {
    let best: [string, number] | null = null;
    for (const [shopId, amount] of cycle.shops ?? new Map<string, number>()) {
      if (!best || amount > best[1]) best = [shopId, amount];
    }
    return best ? new Types.ObjectId(best[0]) : null;
  }

  private async setLimit(
    accountId: Types.ObjectId,
    before: number,
    after: number,
    reason: LimitChangeReason,
    details: { score?: number; cycleId?: Types.ObjectId; period?: string; lateMonths?: number },
    session: ClientSession,
  ): Promise<void> {
    await this.accountModel.updateOne({ _id: accountId }, { $set: { creditLimit: after } }, { session }).exec();
    try {
      await this.limitEventModel.create(
        [
          {
            accountId,
            after,
            before,
            cycleId: details.cycleId ?? null,
            lateMonths: details.lateMonths ?? null,
            period: details.period ?? null,
            reason,
            score: details.score ?? null,
          },
        ],
        { session },
      );
    } catch (error) {
      if ((error as { code?: number }).code !== DUPLICATE_KEY_ERROR) throw error;
    }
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
