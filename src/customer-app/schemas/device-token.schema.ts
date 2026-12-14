import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, SchemaTypes, Types } from 'mongoose';

export type DeviceTokenDocument = HydratedDocument<DeviceToken>;

export const DEVICE_PLATFORMS = ['android', 'ios'] as const;
export type DevicePlatform = (typeof DEVICE_PLATFORMS)[number];

/** An FCM registration token of a phone where a customer is signed in. */
@Schema({ timestamps: true, collection: 'device_tokens' })
export class DeviceToken {
  @Prop({ type: SchemaTypes.ObjectId, ref: 'CustomerAccount', required: true })
  accountId!: Types.ObjectId;

  @Prop({ required: true, maxlength: 4096 })
  token!: string;

  @Prop({ type: String, enum: DEVICE_PLATFORMS, required: true })
  platform!: DevicePlatform;

  createdAt!: Date;
  updatedAt!: Date;
}

export const DeviceTokenSchema = SchemaFactory.createForClass(DeviceToken);

// A phone has one token; when another customer signs in on it, the token moves.
DeviceTokenSchema.index({ token: 1 }, { unique: true });
DeviceTokenSchema.index({ accountId: 1, updatedAt: -1 });
