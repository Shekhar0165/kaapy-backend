/**
 * Kaapy credit limit rules, driven by the score and repayment cycles.
 * Pure constants and functions, no database. The admin panel shows them
 * (GET /admin/scores/rules) and the server runs them (credit-cycle.service.ts,
 * score.service.ts), so what admins see is what the server does.
 *
 * Up: after each good repayment cycle (at once, one step at most).
 * Down: with the monthly bill review on the 1st, and at once for a shop cash-out.
 */
import { CREDIT_LIMIT_CAP_PAISE, STARTING_CREDIT_PAISE } from '../credit/credit.js';
import type { CycleReason, LimitChangeReason, StepBlocker } from './schemas/credit-cycle.schema.js';
import {
  BAND_RANGES,
  LATE_MARK_POINTS,
  LATE_PENALTIES,
  ON_TIME_POINTS,
  SCORE_BANDS,
  SCORE_MAX,
  SCORE_MIN,
  SCORE_START,
} from './score.rules.js';

/** No customer's limit can go above this, automatically or by an admin (₹5,000). */
export const LIMIT_CAP_PAISE = CREDIT_LIMIT_CAP_PAISE;

const HOUR_MS = 60 * 60 * 1000;
export const DAY_MS = 24 * HOUR_MS;

/**
 * A repayment cycle: Kaapy credit used goes from ₹0 to more, then back to ₹0
 * at every shop. It counts as good (score and limit can go up) only if all of these hold.
 */
export const GOOD_CYCLE = {
  /** Used at least this share of the limit during the cycle. */
  minUsePercent: 50,
  /** The money stayed borrowed at least this long. */
  minHoldHours: 24,
  /** Cleared within this many days of the cycle's start. */
  repayWithinDays: 30,
  /** At least this many days after the previous good cycle. */
  minDaysBetween: 7,
  /** At most this many good cycles per shop in a rolling 30 days. */
  maxPerShopPer30Days: 2,
} as const;

/** Score points for a good cycle, by how fast it was cleared. */
export const CYCLE_POINTS = {
  fast: { withinDays: 7, points: 2 },
  normal: { withinDays: 30, points: 1 },
  /** The score can't rise more than this through good cycles in a rolling 30 days. */
  maxGainPer30Days: 5,
} as const;

/** A partly paid bill: the next this-many good cycles give no step up. */
export const PARTIAL_FREEZE_CYCLES = 2;

export interface LimitStep {
  /** Paise. */
  limit: number;
  minScore: number;
  /** Good cycles in total. */
  minCycles: number;
  minAccountAgeDays: number;
  /** Good cycles at at least this many different shops. */
  minShops: number;
  /** Share of repayments in good cycles made online through Kaapy (not shop cash entries), percent. */
  minOnlinePercent: number;
}

/** The ladder: up at most one step per good cycle, when every condition of the step holds. */
export const LIMIT_STEPS: readonly LimitStep[] = [
  { limit: STARTING_CREDIT_PAISE, minScore: 0, minCycles: 0, minAccountAgeDays: 0, minShops: 1, minOnlinePercent: 0 },
  { limit: 25_000, minScore: 76, minCycles: 1, minAccountAgeDays: 7, minShops: 1, minOnlinePercent: 0 },
  { limit: 50_000, minScore: 78, minCycles: 2, minAccountAgeDays: 14, minShops: 1, minOnlinePercent: 0 },
  { limit: 100_000, minScore: 80, minCycles: 4, minAccountAgeDays: 30, minShops: 1, minOnlinePercent: 0 },
  { limit: 200_000, minScore: 84, minCycles: 6, minAccountAgeDays: 60, minShops: 2, minOnlinePercent: 0 },
  { limit: 350_000, minScore: 88, minCycles: 9, minAccountAgeDays: 90, minShops: 2, minOnlinePercent: 50 },
  { limit: LIMIT_CAP_PAISE, minScore: 92, minCycles: 12, minAccountAgeDays: 120, minShops: 2, minOnlinePercent: 50 },
];

/** Index of the highest step at or below this limit (an admin may set a limit between steps). */
export function stepIndexOf(limit: number): number {
  let index = 0;
  LIMIT_STEPS.forEach((step, i) => {
    if (step.limit <= limit) index = i;
  });
  return index;
}

/** The next step above this limit, or null at the top. */
export function nextStepAbove(limit: number): LimitStep | null {
  return LIMIT_STEPS.find((step) => step.limit > limit) ?? null;
}

/** `steps` steps below this limit (a limit between steps counts its own step as the first one down). */
export function stepsDown(limit: number, steps: number): number {
  const index = stepIndexOf(limit);
  const between = LIMIT_STEPS[index].limit < limit ? 1 : 0;
  return LIMIT_STEPS[Math.max(0, index - steps + between)].limit;
}

/** The highest limit this score allows (the top step whose score it meets). */
export function scoreCapLimit(score: number): number {
  let cap = LIMIT_STEPS[0].limit;
  for (const step of LIMIT_STEPS) if (score >= step.minScore) cap = step.limit;
  return cap;
}

// ---- A cycle ends --------------------------------------------------------------------------

export interface CycleFacts {
  startedAt: Date;
  endedAt: Date;
  limitAtStart: number;
  peakUsed: number;
  /** When the previous good cycle ended, if any. */
  lastGoodEndedAt: Date | null;
  /** Good cycles in the last 30 days whose main shop is this cycle's main shop. */
  goodAtShopIn30Days: number;
  overdue: boolean;
  blocked: boolean;
  suspended: boolean;
}

/** Why the cycle isn't good; empty: it is. */
export function cycleReasons(facts: CycleFacts): CycleReason[] {
  const reasons: CycleReason[] = [];
  const held = facts.endedAt.getTime() - facts.startedAt.getTime();
  if (facts.peakUsed * 100 < GOOD_CYCLE.minUsePercent * facts.limitAtStart) reasons.push('low_use');
  if (held < GOOD_CYCLE.minHoldHours * HOUR_MS) reasons.push('too_quick');
  if (held > GOOD_CYCLE.repayWithinDays * DAY_MS) reasons.push('late');
  if (facts.lastGoodEndedAt && facts.endedAt.getTime() - facts.lastGoodEndedAt.getTime() < GOOD_CYCLE.minDaysBetween * DAY_MS) {
    reasons.push('too_soon');
  }
  if (facts.goodAtShopIn30Days >= GOOD_CYCLE.maxPerShopPer30Days) reasons.push('shop_limit');
  if (facts.overdue) reasons.push('overdue');
  if (facts.blocked) reasons.push('blocked');
  if (facts.suspended) reasons.push('suspended');
  return reasons;
}

/** Points for a good cycle, within what the 30-day gain cap still allows. */
export function cyclePoints(startedAt: Date, endedAt: Date, gainedIn30Days: number): number {
  const days = (endedAt.getTime() - startedAt.getTime()) / DAY_MS;
  const points = days <= CYCLE_POINTS.fast.withinDays ? CYCLE_POINTS.fast.points : CYCLE_POINTS.normal.points;
  return Math.max(0, Math.min(points, CYCLE_POINTS.maxGainPer30Days - gainedIn30Days));
}

export interface LadderFacts {
  limit: number;
  score: number;
  goodCycles: number;
  accountAgeDays: number;
  /** Different main shops across good cycles. */
  shops: number;
  /** Repaid online / all repaid, across good cycles, percent. */
  onlinePercent: number;
}

/** What the next step needs and what is still missing (empty: it can step up now). */
export function nextStepCheck(facts: LadderFacts): { next: LimitStep | null; missing: StepBlocker[] } {
  const next = nextStepAbove(facts.limit);
  if (!next) return { missing: ['max'], next: null };
  const missing: StepBlocker[] = [];
  if (facts.score < next.minScore) missing.push('score');
  if (facts.goodCycles < next.minCycles) missing.push('cycles');
  if (facts.accountAgeDays < next.minAccountAgeDays) missing.push('age');
  if (facts.shops < next.minShops) missing.push('shops');
  if (facts.onlinePercent < next.minOnlinePercent) missing.push('online');
  return { missing, next };
}

// ---- The monthly bill review -----------------------------------------------------------------

export type BillOutcome = 'on_time' | 'partial' | 'late' | 'nothing_due';

/**
 * The limit after a reviewed monthly bill. Never raises it. Partly paid (at
 * least half): no change but the next good cycles give no step up; unpaid
 * (less than half): down 1 step, 2 the 2nd month in a row; 3 months in a row
 * (60+ days overdue): back to the start. Then never above what the score allows.
 */
export function limitAfterBill(input: { limit: number; score: number; outcome: BillOutcome; lateMonths: number }): {
  limit: number;
  reason: LimitChangeReason | null;
  freezeCycles: number;
} {
  const { limit, score, outcome, lateMonths } = input;
  let next = limit;
  let reason: LimitChangeReason | null = null;
  let freezeCycles = 0;
  if ((outcome === 'partial' || outcome === 'late') && lateMonths >= 3) {
    next = Math.min(limit, STARTING_CREDIT_PAISE);
    reason = 'overdue_60_days';
  } else if (outcome === 'late') {
    next = stepsDown(limit, lateMonths >= 2 ? 2 : 1);
    reason = lateMonths >= 2 ? 'late_bill_twice' : 'late_bill';
  } else if (outcome === 'partial') {
    freezeCycles = PARTIAL_FREEZE_CYCLES;
    reason = 'partial_bill';
  }
  const capped = Math.min(next, Math.max(scoreCapLimit(score), STARTING_CREDIT_PAISE));
  if (capped < next) {
    next = capped;
    reason ??= 'score_below_step';
  }
  return { freezeCycles, limit: next, reason: next < limit || freezeCycles > 0 ? reason : null };
}

// ---- The admin panel's rules page ------------------------------------------------------------

export type RuleStatus = 'live' | 'planned';

export const DECREASE_EVENTS = [
  'partial_bill',
  'late_bill',
  'late_bill_twice',
  'overdue_60_days',
  'shop_cash_out',
  'score_below_step',
  'suspended',
] as const;
export type DecreaseEvent = (typeof DECREASE_EVENTS)[number];

export type LimitChange =
  | { kind: 'freeze'; cycles: number }
  | { kind: 'down'; steps: number }
  | { kind: 'reset' }
  | { kind: 'block' }
  | { kind: 'score_cap' };

const [LATE_1, LATE_2, LATE_3] = LATE_PENALTIES;

/** Score points (as the monthly review applies them) and limit change, per bad event. */
export const DECREASE_RULES: Record<DecreaseEvent, { when: 'monthly' | 'at_once'; score: string | null; limit: LimitChange }> = {
  partial_bill: {
    limit: { cycles: PARTIAL_FREEZE_CYCLES, kind: 'freeze' },
    score: `−${Math.round(LATE_1 / 2)} / −${Math.round(LATE_2 / 2)} / −${Math.round(LATE_3 / 2)}`,
    when: 'monthly',
  },
  late_bill: { limit: { kind: 'down', steps: 1 }, score: `−${LATE_1}`, when: 'monthly' },
  late_bill_twice: { limit: { kind: 'down', steps: 2 }, score: `−${LATE_2}`, when: 'monthly' },
  overdue_60_days: { limit: { kind: 'reset' }, score: `−${LATE_3}`, when: 'monthly' },
  shop_cash_out: { limit: { kind: 'reset' }, score: null, when: 'at_once' },
  score_below_step: { limit: { kind: 'score_cap' }, score: null, when: 'monthly' },
  suspended: { limit: { kind: 'block' }, score: null, when: 'at_once' },
};

/** Everything the admin panel shows on its "Score & limit rules" page. */
export function scoreAndLimitRules() {
  const live = 'live' as RuleStatus;
  return {
    score: {
      status: live,
      start: SCORE_START,
      min: SCORE_MIN,
      max: SCORE_MAX,
      bands: SCORE_BANDS.map((band) => ({ band, from: BAND_RANGES[band][0], to: BAND_RANGES[band][1] })),
    },
    /** The monthly bill: penalties and recovery; points for paying come per good cycle. */
    monthlyReview: {
      status: live,
      replacedByCycles: true,
      onTimePoints: ON_TIME_POINTS,
      latePenalties: [...LATE_PENALTIES],
      partialIsHalfPenalty: true,
      lateMarkPoints: LATE_MARK_POINTS,
    },
    limit: {
      start: { status: live, value: STARTING_CREDIT_PAISE },
      cap: { status: live, value: LIMIT_CAP_PAISE, currentAdminMax: LIMIT_CAP_PAISE },
      adminCanSetByHand: { status: live },
      autoContinuesAfterAdminChange: { status: live },
      interestCounts: false,
      wentDownForNoUse: false,
    },
    goodCycle: { status: live, ...GOOD_CYCLE, walletAndInterestCount: false, mustClearAllShops: true },
    cyclePoints: { status: live, ...CYCLE_POINTS },
    steps: { status: live, items: [...LIMIT_STEPS] },
    decreases: {
      status: live,
      items: DECREASE_EVENTS.map((event) => ({ event, ...DECREASE_RULES[event] })),
    },
  };
}

export type ScoreAndLimitRules = ReturnType<typeof scoreAndLimitRules>;
