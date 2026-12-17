import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, SchemaTypes, Types } from 'mongoose';
import { addRef } from '../../common/ref.js';

export type CashOutDocument = HydratedDocument<CashOut>;

export const CASH_OUT_STATUSES = ['pending', 'paid'] as const;
export type CashOutStatus = (typeof CASH_OUT_STATUSES)[number];

/** Kaapy pays a cash-out within this long. */
export const CASH_OUT_SLA_MS = 24 * 60 * 60 * 1000;

/**
 * A shop cashing out one customer's khata: Kaapy owes the shop `netAmount`
 * (what the customer owed, less the Kaapy 1% interest fees the shop still
 * owed), payable to the shop's UPI ID within 24 hours. Marked paid by Kaapy
 * once the money is sent.
 */
@Schema({ timestamps: true, collection: 'cash_outs' })
export class CashOut {
  /** Short readable id shown to people (KP-7XK2-9M4Q); set on create, never changed. Missing only until the startup backfill. */
  @Prop({ type: String, immutable: true })
  ref?: string;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'Shop', required: true, index: true })
  shopId!: Types.ObjectId;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'Customer', required: true })
  customerId!: Types.ObjectId;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'CustomerAccount', required: true })
  accountId!: Types.ObjectId;

  /** The customer's name at the shop, for the shop's list. */
  @Prop({ type: String, required: true })
  customerName!: string;

  /** What the customer owed the shop, paid by Kaapy (paise). */
  @Prop({ type: Number, required: true, min: 1 })
  amount!: number;

  /** Kaapy's 1% interest fees the shop still owed, kept back from this payout (paise). */
  @Prop({ type: Number, required: true, min: 0 })
  feesDeducted!: number;

  /** amount - feesDeducted: what reaches the shop (paise). */
  @Prop({ type: Number, required: true, min: 0 })
  netAmount!: number;

  /** The shop's UPI ID when it cashed out. */
  @Prop({ type: String, required: true })
  upiId!: string;

  @Prop({ type: String, enum: CASH_OUT_STATUSES, default: 'pending', index: true })
  status!: CashOutStatus;

  /** Kaapy pays by this time (24 hours after the request). */
  @Prop({ type: Date, required: true })
  payBy!: Date;

  @Prop({ type: Date, default: null })
  paidAt!: Date | null;

  /** The payment reference Kaapy noted when it sent the money. */
  @Prop({ type: String, default: null, maxlength: 100 })
  paymentReference!: string | null;

  createdAt!: Date;
  updatedAt!: Date;
}

export const CashOutSchema = SchemaFactory.createForClass(CashOut);
addRef(CashOutSchema, 'KP');
CashOutSchema.index({ shopId: 1, createdAt: -1 });
