import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';

export type CustomerDocument = HydratedDocument<Customer>;

@Schema({ timestamps: true })
export class Customer {
  @Prop({ type: Types.ObjectId, ref: 'Shop', required: true, index: true })
  shopId!: Types.ObjectId;

  @Prop({ required: true, trim: true, minlength: 2, maxlength: 60 })
  name!: string;

  /** E.164, always +91XXXXXXXXXX. */
  @Prop({ required: true, match: /^\+91[6-9]\d{9}$/ })
  phone!: string;

  /** Optional, not unique. Stored only (no email is sent yet). */
  @Prop({ type: String, lowercase: true, trim: true, maxlength: 100, default: null })
  email!: string | null;

  /**
   * Integer paise (never floats). Positive: the customer owes the shop.
   * Negative: the customer paid in advance.
   */
  @Prop({
    required: true,
    default: 0,
    validate: { validator: Number.isInteger, message: 'balance must be an integer number of paise' },
  })
  balance!: number;

  @Prop({ type: Date, default: null })
  lastEntryAt!: Date | null;

  /**
   * How much of this khata's balance Kaapy has already paid the shop (paise):
   * Kaapy-credit udhaar and interest. Collected back from the shop's wallet
   * when the customer pays the shop in cash; an online payment covers it
   * without paying the shop twice.
   */
  @Prop({ type: Number, min: 0, default: 0 })
  kaapyFunded?: number;

  /**
   * Of kaapyFunded, what the shop has not withdrawn yet (paise): still shown
   * to the shop as due on this khata. A withdrawal settles it (oldest khata
   * first); after that the shop sees the money as received, while the
   * customer still owes it (to Kaapy).
   */
  @Prop({ type: Number, min: 0, default: 0 })
  shopUnsettled?: number;

  /**
   * Udhaar on this khata already paid into the shop's Kaapy wallet that the
   * shop has not withdrawn yet (paise): paid from the customer's Kaapy wallet,
   * or by an online payment (also one that repaid Kaapy credit). The customer
   * owes nothing for it (the balance already went down), but the shop sees it
   * as due until a withdrawal settles it.
   */
  @Prop({ type: Number, min: 0, default: 0 })
  walletUnsettled?: number;

  @Prop({ default: false })
  isArchived!: boolean;

  createdAt!: Date;
  updatedAt!: Date;
}

export const CustomerSchema = SchemaFactory.createForClass(Customer);

// One customer per phone number per shop (archived ones included).
CustomerSchema.index({ shopId: 1, phone: 1 }, { unique: true });
// Serves the default list order.
CustomerSchema.index({ shopId: 1, isArchived: 1, lastEntryAt: -1, createdAt: -1 });
// Serves the customer app: every shop's khata for one verified phone number.
CustomerSchema.index({ phone: 1, isArchived: 1 });
// Serves the Balance report's 'who owes the most' (balance desc, ties by name).
CustomerSchema.index({ shopId: 1, balance: -1, name: 1 });
