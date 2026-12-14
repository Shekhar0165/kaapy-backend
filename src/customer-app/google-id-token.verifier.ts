import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OAuth2Client } from 'google-auth-library';

export type GoogleIdentity = { sub: string; email: string; name: string | null };

/** Checks a Google ID token from Continue with Google (same web client id as the shop sign-in). */
@Injectable()
export class GoogleIdTokenVerifier {
  private readonly client = new OAuth2Client();

  constructor(private readonly config: ConfigService) {}

  /** Throws when the token is invalid, expired, for another app, or its email is not verified. */
  async verify(idToken: string): Promise<GoogleIdentity> {
    const ticket = await this.client.verifyIdToken({
      audience: this.config.getOrThrow<string>('GOOGLE_WEB_CLIENT_ID'),
      idToken,
    });
    const payload = ticket.getPayload();
    if (!payload?.sub || !payload.email || payload.email_verified !== true) {
      throw new Error('Google account email is not verified');
    }
    return { email: payload.email.trim().toLowerCase(), name: payload.name?.trim() || null, sub: payload.sub };
  }
}
