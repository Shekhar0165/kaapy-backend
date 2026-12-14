import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument } from 'mongoose';
import { ENABLED_LANGUAGES, type LanguageCode } from '../../common/languages.js';

export type CustomerAccountDocument = HydratedDocument<CustomerAccount>;

/**
 * Where the customer said they are: one GPS fix they chose to share (never
 * tracked in the background), with the area looked up from it. Only stored for
 * now: no shop sees it.
 */
export type ScoreOverdueState = {
  /** First late review of this run. */
  since: Date;
  /** Month start the latest late review was made as of; payments from then on count towards `remaining`. */
  asOf: Date;
  remaining: number;
  lateMonths: number;
  pointsLost: number;
};

@Schema({ _id: false })
export class CustomerLocation {
  @Prop({ required: true, min: -90, max: 90 })
  latitude!: number;

  @Prop({ required: true, min: -180, max: 180 })
  longitude!: number;

  /** GPS accuracy radius in metres, when the phone reported one. */
  @Prop({ type: Number, default: null, min: 0 })
  accuracyMeters!: number | null;

  /** Looked up from the coordinates (best effort; empty when the lookup failed). */
  @Prop({ type: String, default: '' })
  area!: string;

  @Prop({ type: String, default: '' })
  city!: string;

  @Prop({ type: String, default: '' })
  state!: string;

  @Prop({ type: String, default: '' })
  pincode!: string;

  @Prop({ type: Date, required: true })
  updatedAt!: Date;
}

const CustomerLocationSchema = SchemaFactory.createForClass(CustomerLocation);

/**
 * A customer who signed in to the Kaapy app. Separate from `Customer`, which
 * is one shop's record of a person.
 *
 * The account's identity is its email: Continue with Google, or email and
 * password (the email confirmed by an emailed code before the account exists).
 * The phone number is added later and only after an SMS code proves it; that
 * verified phone links the account to every shop's khata saved under it.
 */
@Schema({ timestamps: true, collection: 'customer_accounts' })
export class CustomerAccount {
  /** Lowercased, proved by Google or by an emailed code. */
  @Prop({ required: true, trim: true, lowercase: true, maxlength: 254 })
  email!: string;

  /** scrypt `salt:hash` (auth/password.ts). Absent for Google-only accounts. Never selected by default. */
  @Prop({ type: String, select: false, default: undefined })
  passwordHash?: string;

  /** Google account id, when the customer has used Continue with Google. */
  @Prop({ type: String, default: undefined })
  googleSub?: string;

  /** E.164 (+91XXXXXXXXXX). Set only after an SMS code verified it; absent until then. */
  @Prop({ type: String, default: undefined, match: /^\+91[6-9]\d{9}$/ })
  phone?: string;

  @Prop({ type: Date, default: undefined })
  phoneVerifiedAt?: Date;

  /** What the customer calls themselves (optional; shops keep their own names). */
  @Prop({ type: String, trim: true, maxlength: 60, default: null })
  name!: string | null;

  @Prop({ type: String, enum: ENABLED_LANGUAGES, default: 'en' })
  language!: LanguageCode;

  /** Optional; shared by the customer from the app and removable by them. */
  @Prop({ type: CustomerLocationSchema, default: undefined })
  location?: CustomerLocation;

  /**
   * Kaapy credit limit in paise: how much they may owe across all shops
   * (₹100 to start; see credit/credit.ts). Missing on older accounts, which
   * read as the starting value.
   */
  @Prop({ type: Number, min: 0, default: 10_000 })
  creditLimit?: number;

  /**
   * After a partly paid monthly bill: the next this-many good repayment
   * cycles give score points but no limit step up (see score/limit.rules.ts).
   */
  @Prop({ type: Number, min: 0, default: 0 })
  limitFreezeCycles?: number;

  /**
   * Bumped inside every "You gave" transaction for this customer, so two
   * shops saving at the same moment conflict and run one after the other:
   * the limit can't be passed by saving in parallel.
   */
  @Prop({ type: Number, default: 0 })
  creditVersion?: number;

  /**
   * When the customer turned on Kaapy credit in the app, agreeing to its terms
   * (2% a month from the 1st). Until then shops can't give them udhaar and no
   * interest is charged.
   */
  @Prop({ type: Date, default: null })
  creditTermsAcceptedAt?: Date | null;

  /**
   * Set when a shop cashed out their khata and Kaapy took the debt over: no new
   * udhaar at any shop until every Kaapy debt is paid. Cleared then.
   */
  @Prop({ type: Date, default: null })
  creditBlockedAt?: Date | null;

  /**
   * Kaapy wallet (paise): what the customer paid online beyond what they owed.
   * It pays automatically for their next udhaar at any shop. Their credit
   * limit doesn't change; they can spend limit + wallet.
   */
  @Prop({ type: Number, min: 0, default: 0 })
  walletBalance?: number;

  /** Kaapy score (CIBIL-like, 0 to 100, starts at 75). See score/score.service.ts. */
  @Prop({ type: Number, min: 0, max: 100, default: 75, index: true })
  score?: number;

  /** Set while they are late paying a monthly statement; cleared when they pay it back. */
  @Prop({ type: Object, default: null })
  scoreOverdue?: ScoreOverdueState | null;

  /**
   * Set by Kaapy staff from the admin panel: the account is suspended (can't
   * log in, every device is logged out, Kaapy credit blocked). Cleared when staff unsuspend it.
   */
  @Prop({ type: Date, default: null })
  suspendedAt?: Date | null;

  /** Why staff suspended it (shown only in the admin panel). */
  @Prop({ type: String, default: null, maxlength: 200 })
  suspendReason?: string | null;

  createdAt!: Date;
  updatedAt!: Date;
}

export const CustomerAccountSchema = SchemaFactory.createForClass(CustomerAccount);

/** Name of the partial unique phone index (the older plain `phone_1` index is dropped at startup). */
export const PHONE_INDEX_NAME = 'phone_verified_unique';

CustomerAccountSchema.index(
  { email: 1 },
  { name: 'email_unique', partialFilterExpression: { email: { $type: 'string' } }, unique: true },
);
// A verified phone belongs to one account at a time; accounts without one don't collide.
CustomerAccountSchema.index(
  { phone: 1 },
  { name: PHONE_INDEX_NAME, partialFilterExpression: { phone: { $type: 'string' } }, unique: true },
);
