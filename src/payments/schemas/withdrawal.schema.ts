import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, SchemaTypes, Types } from 'mongoose';
import { addRef } from '../../common/ref.js';
import { ShopBankDetails, ShopBankDetailsSchema } from '../../shop/schemas/shop.schema.js';

export type WithdrawalDocument = HydratedDocument<Withdrawal>;

export const WITHDRAWAL_STATUSES = ['pending', 'paid', 'failed'] as const;
export type WithdrawalStatus = (typeof WITHDRAWAL_STATUSES)[number];

/** Kaapy sends a withdrawal within this long. */
export const WITHDRAWAL_SLA_MS = 24 * 60 * 60 * 1000;

/**
 * A shop taking money out of its Kaapy balance to its bank account. Kaapy
 * staff send it (within 24 hours) and mark it paid, or failed, which returns
 * the amount to the shop's balance.
 */
@Schema({ timestamps: true, collection: 'withdrawals' })
export class Withdrawal {
  /** Short readable id shown to people (WD-3H8K-QZ2M); set on create, never changed. Missing only until the startup backfill. */
  @Prop({ type: String, immutable: true })
  ref?: string;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'Shop', required: true })
  shopId!: Types.ObjectId;

  /** Taken from the shop's balance (paise). */
  @Prop({ type: Number, required: true, min: 1 })
  amount!: number;

  /** Kaapy's 1% interest share the shop still owed, kept from this withdrawal. */
  @Prop({ type: Number, required: true, min: 0 })
  feesDeducted!: number;

  /** Sent to the bank: amount − feesDeducted. */
  @Prop({ type: Number, required: true, min: 0 })
  netAmount!: number;

  /** The bank account at the time of the request. */
  @Prop({ type: ShopBankDetailsSchema, required: true })
  bank!: ShopBankDetails;

  @Prop({ type: String, enum: WITHDRAWAL_STATUSES, default: 'pending', index: true })
  status!: WithdrawalStatus;

  @Prop({ type: Date, required: true })
  payBy!: Date;

  @Prop({ type: Date, default: null })
  paidAt!: Date | null;

  @Prop({ type: String, default: null, maxlength: 100 })
  paymentReference!: string | null;

  @Prop({ type: String, default: null, maxlength: 200 })
  failureReason!: string | null;

  /** The app's id for this request: a retry returns the same withdrawal. */
  @Prop({ type: String, required: true })
  clientRequestId!: string;

  /**
   * The udhaar this withdrawal settled, per khata; given back if it fails.
   * amount: Kaapy-credit udhaar; wallet: udhaar the customer's Kaapy wallet paid.
   */
  @Prop({ type: [{ _id: false, amount: Number, customerId: SchemaTypes.ObjectId, wallet: Number }], default: [] })
  settled!: { customerId: Types.ObjectId; amount: number; wallet?: number }[];

  createdAt!: Date;
  updatedAt!: Date;
}

export const WithdrawalSchema = SchemaFactory.createForClass(Withdrawal);
addRef(WithdrawalSchema, 'WD');
WithdrawalSchema.index({ shopId: 1, clientRequestId: 1 }, { unique: true });
WithdrawalSchema.index({ shopId: 1, createdAt: -1 });
