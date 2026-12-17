import { HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { codedError } from '../payments/errors.js';

const MIN_HASH_KEY_LENGTH = 32;
export const DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash';

export type KycSettings = {
  cloudinary: { cloudName: string; apiKey: string; apiSecret: string };
  gemini: { apiKey: string; model: string };
  hashKey: string;
};

/**
 * KYC settings from the environment. Without Cloudinary, Gemini or
 * KYC_HASH_KEY, KYC can't be sent (503 kyc_unavailable). KYC_REQUIRED=true
 * makes withdrawals, bank details and Kaapy credit wait for a verified KYC.
 */
@Injectable()
export class KycConfig {
  constructor(private readonly config: ConfigService) {}

  private value(key: string): string {
    return this.config.get<string>(key)?.trim() ?? '';
  }

  get required(): boolean {
    return this.value('KYC_REQUIRED').toLowerCase() === 'true';
  }

  get available(): boolean {
    return this.read() !== null;
  }

  private read(): KycSettings | null {
    const settings: KycSettings = {
      cloudinary: {
        apiKey: this.value('CLOUDINARY_API_KEY'),
        apiSecret: this.value('CLOUDINARY_API_SECRET'),
        cloudName: this.value('CLOUDINARY_CLOUD_NAME'),
      },
      gemini: { apiKey: this.value('GEMINI_API_KEY'), model: this.value('GEMINI_MODEL') || DEFAULT_GEMINI_MODEL },
      hashKey: this.value('KYC_HASH_KEY'),
    };
    const { cloudinary, gemini, hashKey } = settings;
    if (!cloudinary.apiKey || !cloudinary.apiSecret || !cloudinary.cloudName) return null;
    if (!gemini.apiKey || hashKey.length < MIN_HASH_KEY_LENGTH) return null;
    return settings;
  }

  /** Throws 503 kyc_unavailable when something is missing. */
  settings(): KycSettings {
    const settings = this.read();
    if (!settings) {
      throw codedError(HttpStatus.SERVICE_UNAVAILABLE, 'kyc_unavailable', 'KYC is not available right now. Please try again later.');
    }
    return settings;
  }
}
