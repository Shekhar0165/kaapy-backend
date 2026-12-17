import { HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { codedError } from '../payments/errors.js';
import { KycRecord, KycRecordDocument, type KycRole } from './schemas/kyc-record.schema.js';

/**
 * Blocks what needs a verified KYC (shops: bank details and withdrawals;
 * customers: turning on Kaapy credit) when KYC_REQUIRED=true. Off otherwise.
 */
@Injectable()
export class KycGate {
  constructor(
    @InjectModel(KycRecord.name) private readonly kycModel: Model<KycRecordDocument>,
    private readonly config: ConfigService,
  ) {}

  async assertVerified(role: KycRole, ownerId: string | Types.ObjectId): Promise<void> {
    if (this.config.get<string>('KYC_REQUIRED')?.trim().toLowerCase() !== 'true') return;
    const verified = await this.kycModel
      .exists({ ownerId: new Types.ObjectId(String(ownerId)), role, status: 'verified' })
      .exec();
    if (!verified) {
      throw codedError(HttpStatus.FORBIDDEN, 'kyc_required', 'Complete your KYC (Aadhaar) first.');
    }
  }
}
