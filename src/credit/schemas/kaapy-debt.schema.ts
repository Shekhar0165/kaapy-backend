import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, SchemaTypes, Types } from 'mongoose';

export type KaapyDebtDocument = HydratedDocument<KaapyDebt>;

@Schema({ _id: false })
export class KaapyDebtEvent {
  /** opened: Kaapy paid the shop; interest: 2% on the 1st; repayment: the customer paid Kaapy. */
  @Prop({ type: String, enum: ['opened', 'interest', 'repayment'], required: true })
  type!: 'opened' | 'interest' | 'repayment';

  /** Paise, > 0. */
  @Prop({ type: Number, required: true, min: 1 })
  amount!: number;

  @Prop({ type: Number, required: true })
  outstandingAfter!: number;

  /** Interest: 'YYYY-MM'. */
  @Prop({ type: String, default: undefined })
  period?: string;

  /** Repayment: the payment reference noted by Kaapy (UPI ref, etc.). */
  @Prop({ type: String, default: undefined, maxlength: 100 })
  reference?: string;

  @Prop({ type: Date, required: true })
  at!: Date;
}
const KaapyDebtEventSchema = SchemaFactory.createForClass(KaapyDebtEvent);

/**
 * What a customer owes Kaapy after a shop cashed out their khata: Kaapy paid
 * the shop, and the customer now owes Kaapy instead. 2% interest on the 1st
 * of each month, all of it Kaapy's, until it is paid. While any debt is open
 * the customer's Kaapy credit is blocked at every shop.
 */
@Schema({ timestamps: true, collection: 'kaapy_debts' })
export class KaapyDebt {
  @Prop({ type: SchemaTypes.ObjectId, ref: 'CustomerAccount', required: true, index: true })
  accountId!: Types.ObjectId;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'Shop', required: true })
  shopId!: Types.ObjectId;

  /** The shop's khata (customer record) that was paid off. */
  @Prop({ type: SchemaTypes.ObjectId, ref: 'Customer', required: true })
  customerId!: Types.ObjectId;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'CashOut', required: true, unique: true })
  cashOutId!: Types.ObjectId;

  /** What Kaapy paid the shop for this khata (paise). */
  @Prop({ type: Number, required: true, min: 1 })
  principal!: number;

  /** What the customer owes Kaapy now (paise). */
  @Prop({ type: Number, required: true, min: 0 })
  outstanding!: number;

  @Prop({ type: String, enum: ['open', 'closed'], default: 'open', index: true })
  status!: 'open' | 'closed';

  /** Months already charged ('YYYY-MM'): interest is added at most once a month. */
  @Prop({ type: [String], default: [] })
  interestPeriods!: string[];

  @Prop({ type: [KaapyDebtEventSchema], default: [] })
  events!: KaapyDebtEvent[];

  @Prop({ type: Date, default: null })
  closedAt!: Date | null;

  createdAt!: Date;
  updatedAt!: Date;
}

export const KaapyDebtSchema = SchemaFactory.createForClass(KaapyDebt);
KaapyDebtSchema.index({ accountId: 1, status: 1 });
