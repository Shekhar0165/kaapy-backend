import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, SchemaTypes, Types } from 'mongoose';

export const CYCLE_STATUSES = ['open', 'closing', 'good', 'not_counted', 'cancelled'] as const;
export type CycleStatus = (typeof CYCLE_STATUSES)[number];

/** Why a cycle didn't count as good (see limit.rules.ts GOOD_CYCLE). */
export const CYCLE_REASONS = [
  'low_use',
  'too_quick',
  'late',
  'too_soon',
  'shop_limit',
  'overdue',
  'blocked',
  'suspended',
  'cash_out',
] as const;
export type CycleReason = (typeof CYCLE_REASONS)[number];

/** Why the limit didn't go up after a good cycle. */
export const STEP_BLOCKERS = ['max', 'frozen', 'score', 'cycles', 'age', 'shops', 'online'] as const;
export type StepBlocker = (typeof STEP_BLOCKERS)[number];

/**
 * One repayment cycle: the customer's Kaapy credit used went from ₹0 to more
 * (udhaar not paid by their wallet), then back to ₹0 at every shop. A good
 * cycle raises the score and can raise the limit one step.
 */
@Schema({ collection: 'credit_cycles', timestamps: true })
export class CreditCycle {
  @Prop({ type: SchemaTypes.ObjectId, ref: 'CustomerAccount', required: true })
  accountId!: Types.ObjectId;

  @Prop({ type: String, enum: CYCLE_STATUSES, default: 'open' })
  status!: CycleStatus;

  @Prop({ type: Date, required: true })
  startedAt!: Date;

  @Prop({ type: Date, default: null })
  endedAt?: Date | null;

  /** Their limit when the cycle started (paise). */
  @Prop({ type: Number, required: true, min: 0 })
  limitAtStart!: number;

  /** Highest Kaapy credit used across all shops during the cycle, right after udhaar (paise). */
  @Prop({ type: Number, default: 0, min: 0 })
  peakUsed!: number;

  /** Kaapy credit used per shop during the cycle: shopId → paise. */
  @Prop({ type: Map, of: Number, default: {} })
  shops!: Map<string, number>;

  /** Repaid to shops in cash (shop "got" entries), paise. */
  @Prop({ type: Number, default: 0, min: 0 })
  repaidCash!: number;

  /** Repaid online through Kaapy, paise. */
  @Prop({ type: Number, default: 0, min: 0 })
  repaidOnline!: number;

  /** The shop with the most credit used in the cycle (set when it ends). */
  @Prop({ type: SchemaTypes.ObjectId, ref: 'Shop', default: null })
  primaryShopId?: Types.ObjectId | null;

  @Prop({ type: [String], enum: CYCLE_REASONS, default: [] })
  reasons!: CycleReason[];

  /** Score points it gave (good cycles). */
  @Prop({ type: Number, default: 0 })
  points!: number;

  @Prop({ type: [String], enum: STEP_BLOCKERS, default: [] })
  stepBlockers!: StepBlocker[];

  @Prop({ type: Number, default: null })
  limitBefore?: number | null;

  @Prop({ type: Number, default: null })
  limitAfter?: number | null;

  createdAt!: Date;
  updatedAt!: Date;
}

export type CreditCycleDocument = HydratedDocument<CreditCycle>;
export const CreditCycleSchema = SchemaFactory.createForClass(CreditCycle);
// At most one open cycle per customer.
CreditCycleSchema.index({ accountId: 1 }, { unique: true, partialFilterExpression: { status: 'open' } });
CreditCycleSchema.index({ accountId: 1, status: 1, endedAt: -1 });

export const LIMIT_CHANGE_REASONS = [
  'good_cycle',
  'partial_bill',
  'late_bill',
  'late_bill_twice',
  'overdue_60_days',
  'score_below_step',
  'shop_cash_out',
  'admin',
] as const;
export type LimitChangeReason = (typeof LIMIT_CHANGE_REASONS)[number];

/** One change to a customer's credit limit, with the reason. */
@Schema({ collection: 'limit_events', timestamps: { createdAt: true, updatedAt: false } })
export class LimitEvent {
  @Prop({ type: SchemaTypes.ObjectId, ref: 'CustomerAccount', required: true })
  accountId!: Types.ObjectId;

  @Prop({ type: String, enum: LIMIT_CHANGE_REASONS, required: true })
  reason!: LimitChangeReason;

  /** Paise. */
  @Prop({ type: Number, required: true, min: 0 })
  before!: number;

  /** Paise. */
  @Prop({ type: Number, required: true, min: 0 })
  after!: number;

  /** Score when it changed. */
  @Prop({ type: Number, default: null })
  score?: number | null;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'CreditCycle', default: null })
  cycleId?: Types.ObjectId | null;

  /** Monthly bill "YYYY-MM" for bill-driven changes. */
  @Prop({ type: String, default: null })
  period?: string | null;

  /** Bills unpaid in a row (late changes). */
  @Prop({ type: Number, default: null })
  lateMonths?: number | null;

  /** Freeze set: the next N good cycles give no step up (partial bill). */
  @Prop({ type: Number, default: null })
  freezeCycles?: number | null;

  createdAt!: Date;
}

export type LimitEventDocument = HydratedDocument<LimitEvent>;
export const LimitEventSchema = SchemaFactory.createForClass(LimitEvent);
LimitEventSchema.index({ accountId: 1, createdAt: -1 });
