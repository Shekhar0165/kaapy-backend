import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, SchemaTypes, Types } from 'mongoose';
import { addRef } from '../../common/ref.js';

export type ComplaintDocument = HydratedDocument<Complaint>;

export const COMPLAINT_REASONS = ['wrong_amount', 'not_mine', 'payment_missing', 'withdrawal_missing', 'other'] as const;
export type ComplaintReason = (typeof COMPLAINT_REASONS)[number];

export const COMPLAINT_STATUSES = ['open', 'in_review', 'resolved', 'rejected'] as const;
export type ComplaintStatus = (typeof COMPLAINT_STATUSES)[number];
/** Still being looked at: at most one of these per record, raiser and recipient. */
export const OPEN_STATUSES: readonly ComplaintStatus[] = ['open', 'in_review'];
/** What the handler (shop or Kaapy) can set. */
export const HANDLER_STATUSES = ['in_review', 'resolved', 'rejected'] as const;
export type HandlerStatus = (typeof HANDLER_STATUSES)[number];

export const COMPLAINT_PARTIES = ['customer', 'shop'] as const;
export type ComplaintParty = (typeof COMPLAINT_PARTIES)[number];
export const COMPLAINT_RECIPIENTS = ['shop', 'kaapy'] as const;
export type ComplaintRecipient = (typeof COMPLAINT_RECIPIENTS)[number];
export type ReplyAuthor = 'customer' | 'shop' | 'kaapy';

export const RECORD_SOURCES = ['entry', 'payment', 'withdrawal', 'cash_out'] as const;

export const COMPLAINT_TEXT_MAX = 500;

@Schema({ _id: false, versionKey: false })
export class ComplaintReply {
  @Prop({ type: String, enum: ['customer', 'shop', 'kaapy'], required: true })
  by!: ReplyAuthor;

  @Prop({ type: String, required: true, trim: true, maxlength: COMPLAINT_TEXT_MAX })
  text!: string;

  @Prop({ type: Date, required: true })
  at!: Date;
}
export const ComplaintReplySchema = SchemaFactory.createForClass(ComplaintReply);

/** What the record looked like when the complaint was made, for lists. Paise. */
@Schema({ _id: false, versionKey: false })
export class RecordSummary {
  /** Entries: the entry type. */
  @Prop({ type: String, default: undefined })
  type?: string;

  @Prop({ type: Number, required: true })
  amount!: number;

  @Prop({ type: Date, required: true })
  at!: Date;
}
export const RecordSummarySchema = SchemaFactory.createForClass(RecordSummary);

/**
 * A customer or a shop saying something is wrong with one record (khata
 * entry, online payment, withdrawal, cash-out), sent to the shop or to Kaapy.
 */
@Schema({ timestamps: true, collection: 'complaints' })
export class Complaint {
  /** CP-XXXX-XXXX; set on create, never changed. */
  @Prop({ type: String, immutable: true })
  ref?: string;

  /** The record complained about (KP-/WD- ref). */
  @Prop({ type: String, required: true })
  recordRef!: string;

  @Prop({ type: String, enum: RECORD_SOURCES, required: true })
  recordSource!: (typeof RECORD_SOURCES)[number];

  @Prop({ type: RecordSummarySchema, required: true })
  recordSummary!: RecordSummary;

  @Prop({ type: String, enum: COMPLAINT_PARTIES, required: true })
  raisedBy!: ComplaintParty;

  /** The customer account that raised it (customer complaints only). */
  @Prop({ type: SchemaTypes.ObjectId, ref: 'CustomerAccount', default: null })
  accountId!: Types.ObjectId | null;

  /** The record's shop; null for a customer's online payment (it can span shops). */
  @Prop({ type: SchemaTypes.ObjectId, ref: 'Shop', default: null })
  shopId!: Types.ObjectId | null;

  /** The khata (shop's Customer record), when the record has one. */
  @Prop({ type: SchemaTypes.ObjectId, ref: 'Customer', default: null })
  khataId!: Types.ObjectId | null;

  @Prop({ type: String, enum: COMPLAINT_RECIPIENTS, required: true })
  sentTo!: ComplaintRecipient;

  @Prop({ type: String, enum: COMPLAINT_REASONS, required: true })
  reason!: ComplaintReason;

  @Prop({ type: String, default: null, trim: true, maxlength: COMPLAINT_TEXT_MAX })
  message!: string | null;

  @Prop({ type: String, enum: COMPLAINT_STATUSES, default: 'open' })
  status!: ComplaintStatus;

  @Prop({ type: [ComplaintReplySchema], default: [] })
  replies!: ComplaintReply[];

  /** The complaint to the shop this one escalated to Kaapy. */
  @Prop({ type: SchemaTypes.ObjectId, ref: 'Complaint', default: null })
  escalatedFrom!: Types.ObjectId | null;

  @Prop({ type: Date, default: null })
  resolvedAt!: Date | null;

  /**
   * Set while open or in review (record|raiser|recipient), removed when
   * resolved or rejected: the unique index allows one open complaint each.
   */
  @Prop({ type: String, default: undefined })
  openKey?: string;

  createdAt!: Date;
  updatedAt!: Date;
}

export const ComplaintSchema = SchemaFactory.createForClass(Complaint);
addRef(ComplaintSchema, 'CP');
ComplaintSchema.index({ openKey: 1 }, { name: 'open_once', partialFilterExpression: { openKey: { $type: 'string' } }, unique: true });
// The customer's list.
ComplaintSchema.index({ accountId: 1, createdAt: -1, _id: -1 }, { partialFilterExpression: { accountId: { $type: 'objectId' } } });
// The shop's boxes (mine: raisedBy shop; received: sentTo shop).
ComplaintSchema.index({ shopId: 1, raisedBy: 1, createdAt: -1, _id: -1 });
ComplaintSchema.index({ shopId: 1, sentTo: 1, status: 1 });
// The admin list and badges.
ComplaintSchema.index({ sentTo: 1, status: 1, createdAt: -1 });
ComplaintSchema.index({ recordRef: 1 });
ComplaintSchema.index({ escalatedFrom: 1 }, { partialFilterExpression: { escalatedFrom: { $type: 'objectId' } } });
