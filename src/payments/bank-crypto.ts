import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

const MIN_SECRET_LENGTH = 32;

/**
 * Encrypts bank account numbers at rest (AES-256-GCM). The key is derived
 * from BANK_DETAILS_KEY (at least 32 characters); without it, bank details
 * can't be saved or read (503 bank_details_unavailable).
 * Stored as "v1.<iv>.<tag>.<ciphertext>", base64url parts.
 */
@Injectable()
export class BankCrypto {
  constructor(private readonly config: ConfigService) {}

  private key(): Buffer {
    const secret = this.config.get<string>('BANK_DETAILS_KEY')?.trim();
    if (!secret || secret.length < MIN_SECRET_LENGTH) {
      throw new ServiceUnavailableException({
        code: 'bank_details_unavailable',
        message: 'Bank details are not available right now. Please try again later.',
        statusCode: 503,
      });
    }
    return createHash('sha256').update(secret).digest();
  }

  /** Throws 503 when BANK_DETAILS_KEY is missing. */
  assertConfigured(): void {
    this.key();
  }

  encrypt(plain: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key(), iv);
    const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    return ['v1', iv, cipher.getAuthTag(), data].map((part) => (typeof part === 'string' ? part : part.toString('base64url'))).join('.');
  }

  decrypt(stored: string): string {
    const [version, iv, tag, data] = stored.split('.');
    if (version !== 'v1' || !iv || !tag || !data) throw new Error('Unknown bank details format');
    const decipher = createDecipheriv('aes-256-gcm', this.key(), Buffer.from(iv, 'base64url'));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([decipher.update(Buffer.from(data, 'base64url')), decipher.final()]).toString('utf8');
  }
}
