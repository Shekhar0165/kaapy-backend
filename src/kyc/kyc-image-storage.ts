import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { v2 as cloudinary, type UploadApiResponse } from 'cloudinary';
import { codedError } from '../payments/errors.js';
import { KycConfig } from './kyc-config.js';
import type { KycImage } from './schemas/kyc-record.schema.js';

/** How long a staff link to a KYC image works. */
export const IMAGE_LINK_SECONDS = 5 * 60;

/**
 * KYC images on Cloudinary, uploaded as `authenticated` (private): there is no
 * public URL; staff open them through signed links that expire.
 */
@Injectable()
export class KycImageStorage {
  private readonly logger = new Logger(KycImageStorage.name);

  constructor(private readonly kycConfig: KycConfig) {}

  private credentials() {
    const { cloudinary: c } = this.kycConfig.settings();
    return { api_key: c.apiKey, api_secret: c.apiSecret, cloud_name: c.cloudName };
  }

  async upload(buffer: Buffer, folder: string): Promise<KycImage> {
    const options = {
      ...this.credentials(),
      folder,
      overwrite: false,
      resource_type: 'image' as const,
      type: 'authenticated' as const,
      unique_filename: true,
    };
    try {
      const result = await new Promise<UploadApiResponse>((resolve, reject) => {
        const stream = cloudinary.uploader.upload_stream(options, (error, uploaded) =>
          error || !uploaded ? reject(error ?? new Error('No upload result')) : resolve(uploaded),
        );
        stream.end(buffer);
      });
      return { format: result.format, publicId: result.public_id };
    } catch (error) {
      this.logger.warn(`Cloudinary upload failed: ${(error as { message?: string }).message ?? 'unknown'}`);
      throw codedError(HttpStatus.SERVICE_UNAVAILABLE, 'kyc_upload_failed', "We couldn't save your documents. Please try again.");
    }
  }

  /** Best effort: a failed delete is logged, never thrown. */
  async remove(images: (KycImage | undefined)[]): Promise<void> {
    const credentials = this.credentials();
    await Promise.all(
      images
        .filter((image): image is KycImage => Boolean(image))
        .map((image) =>
          cloudinary.uploader
            .destroy(image.publicId, { ...credentials, invalidate: true, resource_type: 'image', type: 'authenticated' })
            .catch((error: { message?: string }) => this.logger.warn(`Cloudinary delete failed: ${error.message ?? 'unknown'}`)),
        ),
    );
  }

  /** A link that opens the image for IMAGE_LINK_SECONDS. */
  link(image: KycImage): string {
    const credentials = this.credentials();
    return cloudinary.utils.private_download_url(image.publicId, image.format, {
      ...credentials,
      expires_at: Math.floor(Date.now() / 1000) + IMAGE_LINK_SECONDS,
      resource_type: 'image',
      type: 'authenticated',
    });
  }
}
