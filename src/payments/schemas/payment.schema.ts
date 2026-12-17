import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, SchemaTypes, Types } from 'mongoose';
import { addRef } from '../../common/ref.js';

export type PaymentDocument = HydratedDocument<Payment>;

export const PAYMENT_STATUSES = ['created', 'paid', 'failed'] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

@Schema({ _id: false })
export class PaymentShopShare {
  @Prop({ type: SchemaTypes.ObjectId, required: true })
  khataId!: Types.ObjectId;

  @Prop({ type: SchemaTypes.ObjectId, required: true })
  shopId!: Types.ObjectId;

  @Prop({ required: true })
  shopName!: string;

  @Prop({ type: Number, required: true, min: 1 })
  amount!: number;
}

/** How a paid payment was split: Kaapy debts, then shop dues (oldest first), the rest to the wallet. */
@Schema({ _id: false })
export class PaymentAllocation {
  @Prop({ type: Number, required: true, min: 0 })
  kaapyDebt!: number;

  @Prop({ type: [SchemaFactory.createForClass(PaymentShopShare)], default: [] })
  shops!: PaymentShopShare[];

  @Prop({ type: Number, required: true, min: 0 })
  wallet!: number;
}

/**
 * A customer paying Kaapy online through Razorpay. Created with the Razorpay
 * order; applied once (status created → paid) when the app verifies the
 * checkout signature or Razorpay's webhook arrives, whichever is first.
 */
@Schema({ timestamps: true, collection: 'payments' })
export class Payment {
  /** Short readable id shown to people (KP-7XK2-9M4Q); set on create, never changed. Missing only until the startup backfill. */
  @Prop({ type: String, immutable: true })
  ref?: string;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'CustomerAccount', required: true, index: true })
  accountId!: Types.ObjectId;

  @Prop({ type: Number, required: true, min: 1 })
  amount!: number;

  @Prop({ type: String, required: true, unique: true })
  razorpayOrderId!: string;

  @Prop({ type: String, default: null })
  razorpayPaymentId!: string | null;

  @Prop({ type: String, enum: PAYMENT_STATUSES, default: 'created', index: true })
  status!: PaymentStatus;

  @Prop({ type: SchemaFactory.createForClass(PaymentAllocation), default: null })
  allocation!: PaymentAllocation | null;

  @Prop({ type: Date, default: null })
  paidAt!: Date | null;

  createdAt!: Date;
  updatedAt!: Date;
}

export const PaymentSchema = SchemaFactory.createForClass(Payment);
addRef(PaymentSchema, 'KP');
PaymentSchema.index({ accountId: 1, createdAt: -1 });
