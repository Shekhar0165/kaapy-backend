import { HttpStatus, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { isValidObjectId, Model, Types } from 'mongoose';
import { CustomerAccount, CustomerAccountDocument } from '../customer-app/schemas/customer-account.schema.js';
import { codedError } from '../payments/errors.js';
import { RedisService } from '../redis/redis.service.js';
import { Shop, ShopDocument } from '../shop/schemas/shop.schema.js';
import { aadhaarFingerprint, isValidAadhaar, namesMatch, normalizeAadhaar } from './aadhaar.js';
import type { AdminKycQueryDto } from './dto/kyc.dto.js';
import { GeminiDocumentReader, type AadhaarReading, type KycUpload } from './gemini-document-reader.js';
import { KycConfig } from './kyc-config.js';
import { IMAGE_LINK_SECONDS, KycImageStorage } from './kyc-image-storage.js';
import {
  KYC_IMAGE_KINDS,
  KycChecks,
  KycImage,
  KycImageKind,
  KycRecord,
  KycRecordDocument,
  type KycRole,
  type KycStatus,
  requiredImages,
  type UploadedImage,
} from './schemas/kyc-record.schema.js';

const DUPLICATE_KEY_ERROR = 11000;
/** Submissions per account per day (each one calls Gemini). */
const MAX_SUBMISSIONS_PER_DAY = 5;
/** Gemini confidence needed to approve without staff. */
const AUTO_APPROVE_CONFIDENCE = 0.85;
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

export type KycView = {
  status: 'none' | KycStatus;
  /** KYC is needed for withdrawals / bank details (shops) or Kaapy credit (customers). */
  required: boolean;
  /** False when the server isn't set up for KYC (sending would fail with 503). */
  available: boolean;
  aadhaarLast4: string | null;
  nameOnCard: string | null;
  submittedAt: Date | null;
  decidedAt: Date | null;
  rejectCode: string | null;
  rejectReason: string | null;
};

const REJECT_MESSAGES: Record<string, string> = {
  invalid_number: "The Aadhaar number couldn't be read correctly. Take clearer photos in good light and try again.",
  masked_number: 'This is a masked Aadhaar. Please use your full Aadhaar card where the whole number shows.',
  not_aadhaar: "These photos don't look like the front and back of an Aadhaar card. Please try again.",
  numbers_differ: "The numbers on the front and back don't match. Please photograph both sides of the same card.",
  unreadable: "We couldn't read your Aadhaar number. Take clearer photos in good light and try again.",
};

type Owner = { name: string; label: string };

/**
 * Aadhaar KYC for shops and customers: Gemini reads the card, the server
 * checks the number (Verhoeff) and the name, and the record is approved at
 * once when every check passes, else waits for Kaapy staff. One Aadhaar can
 * hold one shop account and one customer account (see KycRecord).
 */
@Injectable()
export class KycService {
  constructor(
    @InjectModel(KycRecord.name) private readonly kycModel: Model<KycRecordDocument>,
    @InjectModel(Shop.name) private readonly shopModel: Model<ShopDocument>,
    @InjectModel(CustomerAccount.name) private readonly accountModel: Model<CustomerAccountDocument>,
    private readonly kycConfig: KycConfig,
    private readonly reader: GeminiDocumentReader,
    private readonly storage: KycImageStorage,
    private readonly redis: RedisService,
  ) {}

  async status(role: KycRole, ownerId: string): Promise<KycView> {
    const record = await this.kycModel.findOne({ ownerId: new Types.ObjectId(ownerId), role }).exec();
    return this.toView(record);
  }

  async submit(role: KycRole, ownerId: string, uploads: Partial<Record<KycImageKind, UploadedImage>>): Promise<KycView> {
    const settings = this.kycConfig.settings();
    const owner = await this.owner(role, ownerId);
    const images = this.validateImages(uploads);
    const ownerObjectId = new Types.ObjectId(ownerId);

    const existing = await this.kycModel.findOne({ ownerId: ownerObjectId, role }).exec();
    this.assertCanSubmit(existing);

    const count = await this.redis.increment(`kyc:submit:${role}:${ownerId}`, 24 * 60 * 60);
    if (count > MAX_SUBMISSIONS_PER_DAY) {
      throw codedError(HttpStatus.TOO_MANY_REQUESTS, 'kyc_too_many_attempts', 'Too many tries today. Please try again tomorrow.');
    }
    const lockKey = `kyc:lock:${role}:${ownerId}`;
    if (!(await this.redis.setIfAbsent(lockKey, '1', 120))) {
      throw codedError(HttpStatus.CONFLICT, 'kyc_in_progress', 'Your documents are already being checked.');
    }
    try {
      const reading = await this.reader.read(images);
      const now = new Date();
      const rejection = this.autoRejection(reading);
      if (rejection) {
        const saved = await this.save(existing, ownerObjectId, role, {
          aadhaarClaim: undefined,
          aadhaarHash: undefined,
          aadhaarLast4: '',
          checks: this.checks(role, reading, owner, false),
          dateOfBirth: '',
          decidedAt: now,
          decidedBy: 'auto',
          images: {},
          nameOnCard: reading.name,
          rejectCode: rejection,
          rejectReason: REJECT_MESSAGES[rejection],
          status: 'rejected',
          submittedAt: now,
        });
        if (existing) await this.storage.remove(Object.values(existing.images ?? {}));
        return this.toView(saved);
      }

      const digits = normalizeAadhaar(reading.aadhaarNumber);
      const hash = aadhaarFingerprint(digits, settings.hashKey);
      await this.assertNotClaimed(role, hash, ownerObjectId);

      const checks = this.checks(role, reading, owner, true);
      const autoApprove = this.passesAll(role, checks);
      const folder = `kaapy-kyc/${role}/${ownerId}`;
      const stored: Partial<Record<KycImageKind, KycImage>> = {};
      try {
        for (const image of images) stored[image.kind] = await this.storage.upload(image.buffer, folder);
      } catch (error) {
        await this.storage.remove(Object.values(stored));
        throw error;
      }
      try {
        const saved = await this.save(existing, ownerObjectId, role, {
          aadhaarClaim: hash,
          aadhaarHash: hash,
          aadhaarLast4: digits.slice(-4),
          checks,
          dateOfBirth: reading.dateOfBirth,
          decidedAt: autoApprove ? now : null,
          decidedBy: autoApprove ? 'auto' : null,
          images: stored,
          nameOnCard: reading.name,
          rejectCode: null,
          rejectReason: null,
          status: autoApprove ? 'verified' : 'pending_review',
          submittedAt: now,
        });
        if (existing) await this.storage.remove(Object.values(existing.images ?? {}));
        return this.toView(saved);
      } catch (error) {
        await this.storage.remove(Object.values(stored));
        if ((error as { code?: number }).code === DUPLICATE_KEY_ERROR) throw this.alreadyUsed(role);
        throw error;
      }
    } finally {
      await this.redis.delete(lockKey);
    }
  }

  // ---- Staff -----------------------------------------------------------------------------

  async adminList(query: AdminKycQueryDto) {
    const filter: Record<string, unknown> = {};
    if (query.status) filter.status = query.status;
    if (query.role) filter.role = query.role;
    const page = query.page ?? 1;
    const pageSize = query.pageSize ?? 25;
    const [items, total] = await Promise.all([
      this.kycModel
        .find(filter)
        .sort({ submittedAt: query.status === 'pending_review' ? 1 : -1 })
        .skip((page - 1) * pageSize)
        .limit(pageSize)
        .exec(),
      this.kycModel.countDocuments(filter).exec(),
    ]);
    const owners = await this.ownerLabels(items);
    return {
      items: items.map((item) => this.toAdminSummary(item, owners)),
      page,
      pageSize,
      total,
    };
  }

  async adminDetail(id: string) {
    const record = await this.findRecord(id);
    const owners = await this.ownerLabels([record]);
    const sameNumber = record.aadhaarHash
      ? await this.kycModel
          .find({ _id: { $ne: record._id }, aadhaarHash: record.aadhaarHash })
          .select('_id role ownerId status')
          .lean()
          .exec()
      : [];
    const images: Partial<Record<KycImageKind, string>> = {};
    if (this.kycConfig.available) {
      for (const kind of KYC_IMAGE_KINDS) {
        const image = record.images?.[kind];
        if (image) images[kind] = this.storage.link(image);
      }
    }
    return {
      ...this.toAdminSummary(record, owners),
      checks: record.checks,
      dateOfBirth: record.dateOfBirth,
      imageLinkSeconds: IMAGE_LINK_SECONDS,
      images,
      // Other accounts that sent the same Aadhaar (e.g. the same person's shop and customer accounts, or earlier rejected tries).
      sameAadhaar: sameNumber.map((other) => ({
        id: String(other._id),
        ownerId: String(other.ownerId),
        role: other.role,
        status: other.status,
      })),
    };
  }

  async adminForOwner(role: KycRole, ownerId: string) {
    if (!isValidObjectId(ownerId)) throw new NotFoundException('Account not found');
    const record = await this.kycModel.findOne({ ownerId: new Types.ObjectId(ownerId), role }).exec();
    if (!record) return null;
    const owners = await this.ownerLabels([record]);
    return this.toAdminSummary(record, owners);
  }

  async approve(id: string) {
    const record = await this.findRecord(id);
    if (record.status !== 'pending_review') {
      throw codedError(HttpStatus.CONFLICT, 'kyc_not_pending', 'Only KYC waiting for review can be approved');
    }
    record.status = 'verified';
    record.decidedBy = 'admin';
    record.decidedAt = new Date();
    await record.save();
    return this.adminDetail(id);
  }

  /** Rejects a pending KYC, or revokes a verified one: the Aadhaar is freed and the images deleted. */
  async reject(id: string, reason: string) {
    const record = await this.findRecord(id);
    if (record.status === 'rejected') {
      throw codedError(HttpStatus.CONFLICT, 'kyc_already_rejected', 'This KYC is already rejected');
    }
    const images = Object.values(record.images ?? {});
    record.status = 'rejected';
    record.aadhaarClaim = undefined;
    record.rejectCode = 'rejected_by_staff';
    record.rejectReason = reason;
    record.decidedBy = 'admin';
    record.decidedAt = new Date();
    record.images = {};
    record.markModified('images');
    await record.save();
    if (this.kycConfig.available) await this.storage.remove(images);
    return this.adminDetail(id);
  }

  // ---- Helpers ------------------------------------------------------------------------------

  private assertCanSubmit(existing: KycRecordDocument | null) {
    if (existing?.status === 'verified') {
      throw codedError(HttpStatus.CONFLICT, 'kyc_already_verified', 'Your KYC is already verified.');
    }
    if (existing?.status === 'pending_review') {
      throw codedError(HttpStatus.CONFLICT, 'kyc_pending', 'Your KYC is being reviewed. We will update you soon.');
    }
  }

  private validateImages(uploads: Partial<Record<KycImageKind, UploadedImage>>): KycUpload[] {
    const needed = requiredImages();
    const images: KycUpload[] = [];
    for (const kind of needed) {
      const file = uploads[kind];
      if (!file?.buffer?.length) {
        throw codedError(HttpStatus.BAD_REQUEST, 'kyc_image_missing', `Please add the ${kind} photo.`, { image: kind });
      }
      if (file.buffer.length > MAX_IMAGE_BYTES) {
        throw codedError(HttpStatus.BAD_REQUEST, 'kyc_image_too_large', 'Each photo must be under 4 MB.', { image: kind });
      }
      const mimeType = sniffImage(file.buffer);
      if (!mimeType) {
        throw codedError(HttpStatus.BAD_REQUEST, 'kyc_image_invalid', 'Photos must be JPEG, PNG or WebP images.', { image: kind });
      }
      images.push({ buffer: file.buffer, kind, mimeType });
    }
    return images;
  }

  /** A reason code when the card can't be accepted at all (nothing is stored then), else null. */
  private autoRejection(reading: AadhaarReading): string | null {
    if (!reading.isAadhaarFront || !reading.isAadhaarBack) return 'not_aadhaar';
    if (reading.numberIsMasked) return 'masked_number';
    const digits = normalizeAadhaar(reading.aadhaarNumber);
    if (digits.length !== 12) return 'unreadable';
    if (!isValidAadhaar(digits)) return 'invalid_number';
    const back = normalizeAadhaar(reading.aadhaarNumberOnBack);
    if (back.length === 12 && back !== digits) return 'numbers_differ';
    return null;
  }

  private checks(role: KycRole, reading: AadhaarReading, owner: Owner, numberOk: boolean): KycChecks {
    const back = normalizeAadhaar(reading.aadhaarNumberOnBack);
    return {
      checksumOk: numberOk,
      confidence: reading.confidence,
      faceMatch: reading.selfieShowsRealPerson ? reading.faceMatch : 'unsure',
      looksLikeAadhaar: reading.isAadhaarFront && reading.isAadhaarBack,
      nameMatch: owner.name ? (reading.name ? namesMatch(owner.name, reading.name) : false) : null,
      notes: reading.notes,
      numbersAgree: back.length !== 12 || back === normalizeAadhaar(reading.aadhaarNumber),
      tamperingSuspected: reading.tamperingSuspected,
    };
  }

  /**
   * Approve without staff: a genuine-looking card read with high confidence,
   * and the person is shown to be its holder: the selfie matches the card
   * photo, and the name matches (customers may have no name on the account).
   */
  private passesAll(role: KycRole, checks: KycChecks): boolean {
    if (!checks.looksLikeAadhaar || !checks.checksumOk || !checks.numbersAgree) return false;
    if (checks.tamperingSuspected || checks.confidence < AUTO_APPROVE_CONFIDENCE) return false;
    if (checks.faceMatch !== 'match') return false;
    return role === 'shop' ? checks.nameMatch === true : checks.nameMatch !== false;
  }

  private async assertNotClaimed(role: KycRole, hash: string, ownerId: Types.ObjectId) {
    const other = await this.kycModel.exists({ aadhaarClaim: hash, ownerId: { $ne: ownerId }, role }).exec();
    if (other) throw this.alreadyUsed(role);
  }

  private alreadyUsed(role: KycRole) {
    return codedError(
      HttpStatus.CONFLICT,
      'aadhaar_already_used',
      role === 'shop'
        ? 'This Aadhaar is already linked to another shop account.'
        : 'This Aadhaar is already linked to another Kaapy account.',
    );
  }

  private async save(
    existing: KycRecordDocument | null,
    ownerId: Types.ObjectId,
    role: KycRole,
    fields: Omit<KycRecord, 'role' | 'ownerId' | 'createdAt' | 'updatedAt'>,
  ): Promise<KycRecordDocument> {
    if (!existing) return this.kycModel.create({ ...fields, ownerId, role });
    // Only a rejected record is replaced (assertCanSubmit); the filter keeps a parallel approval safe.
    const $set: Record<string, unknown> = {};
    const $unset: Record<string, 1> = {};
    for (const [key, value] of Object.entries(fields)) {
      if (value === undefined) $unset[key] = 1;
      else $set[key] = value;
    }
    const update = Object.keys($unset).length ? { $set, $unset } : { $set };
    const saved = await this.kycModel
      .findOneAndUpdate({ _id: existing._id, status: 'rejected' }, update, { returnDocument: 'after' })
      .exec();
    if (!saved) throw codedError(HttpStatus.CONFLICT, 'kyc_pending', 'Your KYC is being reviewed. We will update you soon.');
    return saved;
  }

  private async owner(role: KycRole, ownerId: string): Promise<Owner> {
    if (role === 'shop') {
      const shop = await this.shopModel.findById(ownerId).select('fullName shopName').lean().exec();
      if (!shop) throw new UnauthorizedException('Shop not found');
      return { label: shop.shopName, name: shop.fullName };
    }
    const account = await this.accountModel.findById(ownerId).select('name email').lean().exec();
    if (!account) throw new UnauthorizedException('Account not found');
    return { label: account.name || account.email, name: account.name ?? '' };
  }

  private async ownerLabels(records: KycRecordDocument[]) {
    const shopIds = records.filter((record) => record.role === 'shop').map((record) => record.ownerId);
    const accountIds = records.filter((record) => record.role === 'customer').map((record) => record.ownerId);
    const [shops, accounts] = await Promise.all([
      shopIds.length ? this.shopModel.find({ _id: { $in: shopIds } }).select('fullName shopName gmail').lean().exec() : [],
      accountIds.length ? this.accountModel.find({ _id: { $in: accountIds } }).select('name email phone').lean().exec() : [],
    ]);
    const labels = new Map<string, { name: string; detail: string }>();
    for (const shop of shops) labels.set(`shop:${String(shop._id)}`, { detail: `${shop.fullName} · ${shop.gmail}`, name: shop.shopName });
    for (const account of accounts) {
      labels.set(`customer:${String(account._id)}`, { detail: account.phone ?? account.email, name: account.name || account.email });
    }
    return labels;
  }

  private toAdminSummary(record: KycRecordDocument, owners: Map<string, { name: string; detail: string }>) {
    const owner = owners.get(`${record.role}:${String(record.ownerId)}`);
    return {
      aadhaarLast4: record.aadhaarLast4 || null,
      checks: {
        checksumOk: record.checks?.checksumOk ?? false,
        confidence: record.checks?.confidence ?? 0,
        faceMatch: record.checks?.faceMatch ?? 'not_applicable',
        nameMatch: record.checks?.nameMatch ?? null,
        tamperingSuspected: record.checks?.tamperingSuspected ?? false,
      },
      decidedAt: record.decidedAt,
      decidedBy: record.decidedBy,
      id: String(record._id),
      nameOnCard: record.nameOnCard || null,
      ownerDetail: owner?.detail ?? null,
      ownerId: String(record.ownerId),
      ownerName: owner?.name ?? '(deleted account)',
      rejectCode: record.rejectCode,
      rejectReason: record.rejectReason,
      role: record.role,
      status: record.status,
      submittedAt: record.submittedAt,
    };
  }

  private async findRecord(id: string): Promise<KycRecordDocument> {
    if (!isValidObjectId(id)) throw new NotFoundException('KYC not found');
    const record = await this.kycModel.findById(id).exec();
    if (!record) throw new NotFoundException('KYC not found');
    return record;
  }

  private toView(record: KycRecordDocument | null): KycView {
    return {
      aadhaarLast4: record?.aadhaarLast4 || null,
      available: this.kycConfig.available,
      decidedAt: record?.decidedAt ?? null,
      nameOnCard: record?.nameOnCard || null,
      rejectCode: record?.status === 'rejected' ? record.rejectCode : null,
      rejectReason: record?.status === 'rejected' ? record.rejectReason : null,
      required: this.kycConfig.required,
      status: record?.status ?? 'none',
      submittedAt: record?.submittedAt ?? null,
    };
  }
}

/** The image type from its first bytes (the client's content type isn't trusted). */
export function sniffImage(buffer: Buffer): string | null {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}
