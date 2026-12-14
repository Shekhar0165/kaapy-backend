import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';
import {
  ENABLED_LANGUAGES,
  type LanguageCode,
  MESSAGE_LANGUAGES,
  type MessageLanguage,
} from '../../common/languages.js';

export type ShopDocument = HydratedDocument<Shop>;

export enum ShopProvider {
  GOOGLE = 'google',
  GAMIL = 'gamil',
}

export enum AddressSource {
  GPS = 'gps',
  MANUAL = 'manual',
}

/** GeoJSON Point. Coordinates are [longitude, latitude]. */
@Schema({ _id: false })
export class GeoPoint {
  @Prop({ type: String, enum: ['Point'], required: true, default: 'Point' })
  type!: 'Point';

  @Prop({ type: [Number], required: true })
  coordinates!: [number, number];
}

export const GeoPointSchema = SchemaFactory.createForClass(GeoPoint);

@Schema({ _id: false, timestamps: { createdAt: false, updatedAt: true } })
export class ShopAddress {
  @Prop({ required: true, trim: true })
  line1!: string;

  /** Area or landmark. */
  @Prop({ trim: true })
  line2?: string;

  @Prop({ required: true, trim: true })
  city!: string;

  @Prop({ required: true, trim: true })
  state!: string;

  @Prop({ required: true, trim: true })
  pincode!: string;

  @Prop({ type: String, required: true, enum: Object.values(AddressSource) })
  source!: AddressSource;

  // 2dsphere-indexed (see below): the customer app lists shops nearest first.
  @Prop({ type: GeoPointSchema })
  location?: GeoPoint;

  updatedAt?: Date;
}

export const ShopAddressSchema = SchemaFactory.createForClass(ShopAddress);

/** How the shop's customers are emailed. Read on the server when an entry is saved. */
@Schema({ _id: false })
export class ShopSettings {
  /** 'en' = English; 'app' = the shop's language. */
  @Prop({ type: String, enum: MESSAGE_LANGUAGES, default: 'en' })
  messageLanguage!: MessageLanguage;

  /**
   * Email the customer (when their email is saved) on every entry. Off, or no
   * email saved: entries are saved with status 'skipped'.
   */
  @Prop({ type: Boolean, default: true })
  notifyCustomers!: boolean;

  /**
   * No longer used: it switched the email sent when an SMS failed, and the app
   * no longer sends SMS. Still stored and accepted so older clients keep working.
   */
  @Prop({ type: Boolean, default: true })
  emailFallback!: boolean;

  /** Put the entry's item or note in the message. */
  @Prop({ type: Boolean, default: true })
  includeNote!: boolean;
}

export const ShopSettingsSchema = SchemaFactory.createForClass(ShopSettings);

export const BANK_ACCOUNT_TYPES = ['savings', 'current'] as const;
export type BankAccountType = (typeof BANK_ACCOUNT_TYPES)[number];

/** Where Kaapy sends the shop's withdrawals. The account number is stored encrypted. */
@Schema({ _id: false })
export class ShopBankDetails {
  @Prop({ required: true, trim: true, maxlength: 100 })
  holderName!: string;

  /** AES-256-GCM (see payments/bank-crypto.ts); never sent to the apps. */
  @Prop({ required: true })
  accountNumberEnc!: string;

  @Prop({ required: true })
  accountNumberLast4!: string;

  @Prop({ required: true, uppercase: true })
  ifsc!: string;

  @Prop({ required: true })
  bankName!: string;

  @Prop({ type: String, default: '' })
  branch!: string;

  @Prop({ type: String, default: '' })
  city!: string;

  @Prop({ type: String, enum: BANK_ACCOUNT_TYPES, required: true })
  accountType!: BankAccountType;

  @Prop({ type: Date, required: true })
  updatedAt!: Date;
}

export const ShopBankDetailsSchema = SchemaFactory.createForClass(ShopBankDetails);

export const DEFAULT_SHOP_SETTINGS: ShopSettings = {
  emailFallback: true,
  includeNote: true,
  messageLanguage: 'en',
  notifyCustomers: true,
};

/**
 * Settings with defaults filled in. Shops saved before settings existed (or
 * lean reads) may have none or only some fields.
 */
export function settingsOf(shop: { settings?: Partial<ShopSettings> | null } | null | undefined): ShopSettings {
  const saved = shop?.settings ?? {};
  return {
    emailFallback: typeof saved.emailFallback === 'boolean' ? saved.emailFallback : DEFAULT_SHOP_SETTINGS.emailFallback,
    includeNote: typeof saved.includeNote === 'boolean' ? saved.includeNote : DEFAULT_SHOP_SETTINGS.includeNote,
    messageLanguage: saved.messageLanguage === 'app' ? 'app' : 'en',
    notifyCustomers:
      typeof saved.notifyCustomers === 'boolean' ? saved.notifyCustomers : DEFAULT_SHOP_SETTINGS.notifyCustomers,
  };
}

/** The shop's language, English for unknown or missing values. */
export function languageOf(shop: { language?: string | null } | null | undefined): LanguageCode {
  const value = shop?.language;
  return value && (ENABLED_LANGUAGES as readonly string[]).includes(value) ? (value as LanguageCode) : 'en';
}

@Schema({ timestamps: true })
export class Shop {
  @Prop({ required: true, trim: true })
  fullName!: string;

  @Prop({ required: true, trim: true })
  shopName!: string;

  @Prop({ trim: true })
  phone!: string;

  @Prop({ default: false })
  isPhoneVerify!: boolean;

  @Prop({ required: true, lowercase: true, trim: true })
  gmail!: string;

  @Prop({ required: true, select: false })
  passwordHash!: string;

  @Prop({ default: false })
  isGmailVerify!: boolean;

  @Prop({ type: String, required: true, enum: Object.values(ShopProvider) })
  provider!: ShopProvider;

  /**
   * Legacy free-text address entered at registration ("Not provided" for
   * Google sign-ups). Kept as-is so existing data stays readable; the
   * structured address lives in `addressDetails`.
   */
  @Prop({ required: true, trim: true })
  address!: string;

  @Prop({ type: ShopAddressSchema })
  addressDetails?: ShopAddress;

  /** App and message language chosen by the owner (Tier 1 codes only). */
  @Prop({ type: String, enum: ENABLED_LANGUAGES, default: 'en' })
  language!: LanguageCode;

  @Prop({ type: ShopSettingsSchema, default: () => ({}) })
  settings!: ShopSettings;

  /**
   * The code in the shop's QR (kaapy://shop/<code>), made the first time the
   * owner opens Show QR. Customers scan it to ask for a khata.
   */
  @Prop({ type: String })
  qrCode?: string;

  /** UPI ID Kaapy sends cash-outs to (set by the owner before cashing out). */
  @Prop({ type: String, trim: true, maxlength: 320 })
  payoutUpiId?: string;

  /** Bank account for withdrawals (set by the owner before the first withdrawal). */
  @Prop({ type: ShopBankDetailsSchema, default: undefined })
  bankDetails?: ShopBankDetails;

  /**
   * The shop's Kaapy wallet (paise), withdrawn to the bank account: Kaapy
   * pays every udhaar to a Kaapy-credit customer here at once, plus the
   * shop's 1% of interest and customers' online and wallet payments. Cash a
   * shop collects for what Kaapy already paid is taken back from it, so it
   * can go below zero (the shop then owes Kaapy that much).
   */
  @Prop({ type: Number, default: 0 })
  payoutBalance?: number;

  /**
   * Set by Kaapy staff from the admin panel: the account is suspended (can't
   * log in, every device is logged out, no entries). Cleared when staff unsuspend it.
   */
  @Prop({ type: Date, default: null })
  suspendedAt?: Date | null;

  /** Why staff suspended it (shown only in the admin panel). */
  @Prop({ type: String, default: null, maxlength: 200 })
  suspendReason?: string | null;
}

export const ShopSchema = SchemaFactory.createForClass(Shop);

// One shop per email. The schema already trims and lowercases `gmail`, so this is
// unique on the normalized address (and stops two parallel sign-ups racing).
ShopSchema.index({ gmail: 1 }, { unique: true });
// Customers' "shops near me" list ($geoNear). Shops without a map point are skipped by the index.
ShopSchema.index({ 'addressDetails.location': '2dsphere' });
// Scanned QR codes find their shop; no two shops share one.
ShopSchema.index({ qrCode: 1 }, { unique: true, sparse: true });
