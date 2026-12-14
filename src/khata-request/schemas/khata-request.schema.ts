import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, SchemaTypes, Types } from 'mongoose';

export type KhataRequestDocument = HydratedDocument<KhataRequest>;

export const KHATA_REQUEST_STATUSES = ['pending', 'accepted', 'declined'] as const;
export type KhataRequestStatus = (typeof KHATA_REQUEST_STATUSES)[number];

export const KHATA_REQUEST_SOURCES = ['qr', 'app'] as const;
/** qr: the customer scanned the shop's QR code; app: they asked from the shop's page. */
export type KhataRequestSource = (typeof KHATA_REQUEST_SOURCES)[number];

/**
 * A customer asking a shop to open a khata for them. Shops can't add
 * customers themselves: a khata starts only when the shop accepts a request.
 */
@Schema({ timestamps: true, collection: 'khata_requests' })
export class KhataRequest {
  @Prop({ type: SchemaTypes.ObjectId, ref: 'Shop', required: true })
  shopId!: Types.ObjectId;

  @Prop({ type: SchemaTypes.ObjectId, ref: 'CustomerAccount', required: true })
  accountId!: Types.ObjectId;

  /** The customer's verified number when they asked; the khata is saved under it. */
  @Prop({ required: true, match: /^\+91[6-9]\d{9}$/ })
  phone!: string;

  /** The customer's own name when they asked (the shop can change it when accepting). */
  @Prop({ type: String, trim: true, maxlength: 60, default: null })
  name!: string | null;

  @Prop({ type: String, enum: KHATA_REQUEST_SOURCES, required: true })
  source!: KhataRequestSource;

  @Prop({ type: String, enum: KHATA_REQUEST_STATUSES, default: 'pending' })
  status!: KhataRequestStatus;

  @Prop({ type: Date, default: null })
  decidedAt!: Date | null;

  /** The khata (shop customer record) opened when the shop accepted. */
  @Prop({ type: SchemaTypes.ObjectId, ref: 'Customer', default: null })
  khataId!: Types.ObjectId | null;

  createdAt!: Date;
  updatedAt!: Date;
}

export const KhataRequestSchema = SchemaFactory.createForClass(KhataRequest);

// At most one open request per customer per shop (a rescan returns the open one).
KhataRequestSchema.index(
  { accountId: 1, shopId: 1 },
  { name: 'one_pending_per_shop', partialFilterExpression: { status: 'pending' }, unique: true },
);
// The shop's inbox, newest first.
KhataRequestSchema.index({ shopId: 1, status: 1, createdAt: -1 });
// The customer's daily limit and their latest request per shop.
KhataRequestSchema.index({ accountId: 1, createdAt: -1 });
