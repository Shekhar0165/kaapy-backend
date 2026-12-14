import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, SchemaTypes, Types } from 'mongoose';

/** good_cycle: a good repayment cycle (paid back on time); its points are in delta. */
export const SCORE_EVENT_TYPES = ['on_time', 'partial', 'late', 'recovered', 'good_cycle'] as const;
export type ScoreEventType = (typeof SCORE_EVENT_TYPES)[number];

export const STATEMENT_OUTCOMES = ['open', 'on_time', 'partial', 'late', 'nothing_due'] as const;
export type StatementOutcome = (typeof STATEMENT_OUTCOMES)[number];

/**
 * What a customer owed on the 1st (all shops + Kaapy, including that month's
 * interest). Reviewed on the next 1st against what they paid in between.
 */
@Schema({ collection: 'score_statements', timestamps: true })
export class ScoreStatement {
  @Prop({ type: SchemaTypes.ObjectId, ref: 'CustomerAccount', required: true })
  accountId!: Types.ObjectId;

  /** "YYYY-MM", India time. */
  @Prop({ type: String, required: true })
  period!: string;

  /** The 1st, 00:00 IST. */
  @Prop({ type: Date, required: true })
  at!: Date;

  /** The next 1st: pay by then. */
  @Prop({ type: Date, required: true })
  dueBy!: Date;

  @Prop({ type: Number, required: true, min: 0 })
  due!: number;

  @Prop({ type: Number, required: true, min: 0 })
  shopsDue!: number;

  @Prop({ type: Number, required: true, min: 0 })
  kaapyDue!: number;

  /** Paid during the month (set when reviewed). */
  @Prop({ type: Number, default: null })
  paid?: number | null;

  @Prop({ type: String, enum: STATEMENT_OUTCOMES, default: 'open' })
  outcome!: StatementOutcome;

  @Prop({ type: Date, default: null })
  reviewedAt?: Date | null;

  createdAt!: Date;
}

export type ScoreStatementDocument = HydratedDocument<ScoreStatement>;
export const ScoreStatementSchema = SchemaFactory.createForClass(ScoreStatement);
ScoreStatementSchema.index({ accountId: 1, period: 1 }, { unique: true });
ScoreStatementSchema.index({ accountId: 1, at: -1 });

/** One change to a customer's score, with the reason. */
@Schema({ collection: 'score_events', timestamps: { createdAt: true, updatedAt: false } })
export class ScoreEvent {
  @Prop({ type: SchemaTypes.ObjectId, ref: 'CustomerAccount', required: true })
  accountId!: Types.ObjectId;

  /** Makes each change happen once, e.g. "review:2026-11" or "recovered:<asOf>". */
  @Prop({ type: String, required: true })
  key!: string;

  @Prop({ type: String, enum: SCORE_EVENT_TYPES, required: true })
  type!: ScoreEventType;

  /** Points actually applied (after keeping the score within 0 to 100). */
  @Prop({ type: Number, required: true })
  delta!: number;

  @Prop({ type: Number, required: true })
  scoreAfter!: number;

  @Prop({ type: String, default: null })
  period?: string | null;

  @Prop({ type: Number, default: null })
  due?: number | null;

  @Prop({ type: Number, default: null })
  paid?: number | null;

  @Prop({ type: Number, default: null })
  lateMonths?: number | null;

  createdAt!: Date;
}

export type ScoreEventDocument = HydratedDocument<ScoreEvent>;
export const ScoreEventSchema = SchemaFactory.createForClass(ScoreEvent);
ScoreEventSchema.index({ accountId: 1, key: 1 }, { unique: true });
ScoreEventSchema.index({ accountId: 1, createdAt: -1 });
