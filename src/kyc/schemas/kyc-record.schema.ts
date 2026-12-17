import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';

export type KycRecordDocument = HydratedDocument<KycRecord>;

export const KYC_ROLES = ['shop', 'customer'] as const;
export type KycRole = (typeof KYC_ROLES)[number];

export const KYC_STATUSES = ['pending_review', 'verified', 'rejected'] as const;
export type KycStatus = (typeof KYC_STATUSES)[number];

export const KYC_IMAGE_KINDS = ['front', 'back', 'selfie'] as const;
export type KycImageKind = (typeof KYC_IMAGE_KINDS)[number];

/** One file from the multipart upload (multer, memory storage). */
export type UploadedImage = { buffer: Buffer; mimetype?: string; size?: number };

/** One image on Cloudinary (private: `type: authenticated`, opened only through expiring links). */
@Schema({ _id: false })
export class KycImage {
  @Prop({ required: true })
  publicId!: string;

  @Prop({ required: true })
  format!: string;
}

/** What Gemini read from the images, and the server's own checks on it. Never holds the full Aadhaar number. */
@Schema({ _id: false })
export class KycChecks {
  @Prop({ type: Boolean, default: false })
  looksLikeAadhaar!: boolean;

  /** The 12 digits passed the Verhoeff check digit. */
  @Prop({ type: Boolean, default: false })
  checksumOk!: boolean;

  /** The number on the back is the same as on the front (true when the back shows none). */
  @Prop({ type: Boolean, default: false })
  numbersAgree!: boolean;

  /** The name on the card fits the account's name (null: the account has no name to compare). */
  @Prop({ type: Boolean, default: null })
  nameMatch!: boolean | null;

  /** Customers only: the selfie shows the same face as the card ('not_applicable' for shops). */
  @Prop({ type: String, default: 'not_applicable' })
  faceMatch!: 'match' | 'no_match' | 'unsure' | 'not_applicable';

  @Prop({ type: Boolean, default: false })
  tamperingSuspected!: boolean;

  /** Gemini's own confidence, 0 to 1. */
  @Prop({ type: Number, default: 0 })
  confidence!: number;

  /** Short notes from Gemini for the reviewer. */
  @Prop({ type: [String], default: [] })
  notes!: string[];
}

const KycChecksSchema = SchemaFactory.createForClass(KycChecks);

/**
 * A shop's or customer's KYC (Aadhaar). One record per account, replaced when
 * a rejected one is sent again.
 *
 * One person, one account per role: `aadhaarClaim` (a keyed HMAC of the
 * Aadhaar number, never the number itself) is set while the record is
 * pending or verified and is unique per role, so a second shop (or second
 * customer account) can't use the same Aadhaar. It is removed when the record
 * is rejected, which frees the number again.
 */
@Schema({ timestamps: true, collection: 'kyc_records' })
export class KycRecord {
  @Prop({ type: String, enum: KYC_ROLES, required: true })
  role!: KycRole;

  /** The Shop's or CustomerAccount's id. */
  @Prop({ type: Types.ObjectId, required: true })
  ownerId!: Types.ObjectId;

  @Prop({ type: String, enum: KYC_STATUSES, required: true })
  status!: KycStatus;

  /** HMAC-SHA256 of the 12 digits (KYC_HASH_KEY); only while pending or verified. */
  @Prop({ type: String, default: undefined })
  aadhaarClaim?: string;

  /** Same HMAC, kept after a rejection for staff to spot repeat attempts. */
  @Prop({ type: String, default: undefined })
  aadhaarHash?: string;

  @Prop({ type: String, default: '' })
  aadhaarLast4!: string;

  @Prop({ type: String, default: '' })
  nameOnCard!: string;

  @Prop({ type: String, default: '' })
  dateOfBirth!: string;

  @Prop({ type: Object, default: {} })
  images!: Partial<Record<KycImageKind, KycImage>>;

  @Prop({ type: KycChecksSchema, default: () => ({}) })
  checks!: KycChecks;

  /** Machine code for the apps (not_aadhaar, unreadable, masked_number, invalid_number, numbers_differ, rejected_by_staff). */
  @Prop({ type: String, default: null })
  rejectCode!: string | null;

  /** Shown to the person (staff's reason, or why the automatic check failed). */
  @Prop({ type: String, default: null, maxlength: 300 })
  rejectReason!: string | null;

  /** 'auto' (the automatic check decided) or 'admin'. Null while waiting for staff. */
  @Prop({ type: String, default: null })
  decidedBy!: 'auto' | 'admin' | null;

  @Prop({ type: Date, required: true })
  submittedAt!: Date;

  @Prop({ type: Date, default: null })
  decidedAt!: Date | null;

  createdAt!: Date;
  updatedAt!: Date;
}

export const KycRecordSchema = SchemaFactory.createForClass(KycRecord);

KycRecordSchema.index({ role: 1, ownerId: 1 }, { unique: true, name: 'kyc_owner_unique' });
// One Aadhaar per role: partial, so rejected records (no claim) never collide.
KycRecordSchema.index(
  { role: 1, aadhaarClaim: 1 },
  { unique: true, name: 'kyc_aadhaar_claim_unique', partialFilterExpression: { aadhaarClaim: { $type: 'string' } } },
);
KycRecordSchema.index({ status: 1, submittedAt: -1 });
KycRecordSchema.index({ aadhaarHash: 1 });

/** KYC_IMAGE_KINDS each role must send. */
export function requiredImages(): KycImageKind[] {
  return ['front', 'back', 'selfie'];
}
