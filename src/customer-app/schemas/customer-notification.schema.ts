import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, SchemaTypes, Types } from 'mongoose';
import { TransactionType } from '../../transaction/schemas/transaction.schema.js';

export type CustomerNotificationDocument = HydratedDocument<CustomerNotification>;

/**
 * One entry in a customer's in-app notification list, written when a shop
 * records an entry in their khata. The same text is sent as the push
 * notification. Never changed afterwards except for `readAt`.
 */
@Schema({ versionKey: false, collection: 'customer_notifications' })
export class CustomerNotification {
  @Prop({ type: SchemaTypes.ObjectId, ref: 'CustomerAccount', required: true })
  accountId!: Types.ObjectId;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'Transaction', required: true })
  transactionId!: Types.ObjectId;

  /** The shop's Customer record: the khata this entry belongs to. */
  @Prop({ type: SchemaTypes.ObjectId, ref: 'Customer', required: true })
  khataId!: Types.ObjectId;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'Shop', required: true })
  shopId!: Types.ObjectId;

  @Prop({ required: true })
  shopName!: string;

  @Prop({ type: String, enum: Object.values(TransactionType), required: true })
  type!: TransactionType;

  /** Integer paise. */
  @Prop({ required: true })
  amount!: number;

  /** The khata balance right after the entry (paise; positive = customer owes). */
  @Prop({ required: true })
  balanceAfter!: number;

  @Prop({ required: true })
  title!: string;

  @Prop({ required: true })
  body!: string;

  /** When the push went out (null: no phone registered, push off, or FCM failed). */
  @Prop({ type: Date, default: null })
  pushedAt!: Date | null;

  @Prop({ type: Date, default: null })
  readAt!: Date | null;

  @Prop({ type: Date, required: true })
  createdAt!: Date;
}

export const CustomerNotificationSchema = SchemaFactory.createForClass(CustomerNotification);

// One notification per entry, whatever retries happen.
CustomerNotificationSchema.index({ transactionId: 1 }, { unique: true });
// The customer's list (newest first, _id as cursor tiebreaker) and unread count.
CustomerNotificationSchema.index({ accountId: 1, createdAt: -1, _id: -1 });
CustomerNotificationSchema.index({ accountId: 1, readAt: 1 });
