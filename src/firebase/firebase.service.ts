import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { cert, deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getMessaging } from 'firebase-admin/messaging';

/** What Kaapy needs from a verified Firebase ID token. */
export interface FirebasePhoneIdentity {
  uid: string;
  /** E.164, exactly as Firebase verified it (e.g. +919876543210). */
  phoneNumber: string;
}

export interface PushMessage {
  title: string;
  body: string;
  /** String values only (FCM data payload). */
  data: Record<string, string>;
}

export interface PushResult {
  successCount: number;
  /** Tokens FCM says are gone for good; the caller deletes them. */
  invalidTokens: string[];
}

/** Errors that mean "this token will never work again". */
const DEAD_TOKEN_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
  'messaging/invalid-argument',
]);

export class FirebaseNotConfiguredError extends Error {
  constructor() {
    super('Firebase is not configured');
  }
}

/**
 * Firebase Admin: verifies customers' phone sign-ins and sends push
 * notifications (FCM). Turned off, with no error at startup, until a
 * service account is configured:
 *   FIREBASE_SERVICE_ACCOUNT  the service-account JSON (raw or base64), or
 *   FIREBASE_PROJECT_ID + FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY.
 */
@Injectable()
export class FirebaseService {
  private readonly logger = new Logger(FirebaseService.name);
  private app: App | null | undefined;

  constructor(private readonly config: ConfigService) {}

  get isConfigured(): boolean {
    return this.getApp() !== null;
  }

  /** Throws FirebaseNotConfiguredError, or an error when the token is invalid or has no phone. */
  async verifyPhoneIdToken(idToken: string): Promise<FirebasePhoneIdentity> {
    const app = this.getApp();
    if (!app) throw new FirebaseNotConfiguredError();
    const decoded = await getAuth(app).verifyIdToken(idToken, true);
    if (!decoded.phone_number) throw new Error('The Firebase sign-in has no verified phone number');
    return { phoneNumber: decoded.phone_number, uid: decoded.uid };
  }

  /** Sends one notification to every token. Never throws; logs counts only. */
  async sendToTokens(tokens: string[], message: PushMessage): Promise<PushResult> {
    const app = this.getApp();
    if (!app || tokens.length === 0) return { invalidTokens: [], successCount: 0 };
    try {
      const response = await getMessaging(app).sendEachForMulticast({
        android: { notification: { channelId: 'ledger', sound: 'default' }, priority: 'high' },
        apns: { payload: { aps: { sound: 'default' } } },
        data: message.data,
        notification: { body: message.body, title: message.title },
        tokens,
      });
      const invalidTokens = response.responses.flatMap((result, index) =>
        !result.success && result.error && DEAD_TOKEN_CODES.has(result.error.code) ? [tokens[index]] : [],
      );
      return { invalidTokens, successCount: response.successCount };
    } catch {
      this.logger.warn('FCM send failed');
      return { invalidTokens: [], successCount: 0 };
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (this.app) await deleteApp(this.app).catch(() => undefined);
  }

  private getApp(): App | null {
    if (this.app !== undefined) return this.app;
    const credentials = this.readCredentials();
    if (!credentials) {
      this.app = null;
      this.logger.log('Firebase is not configured: customer sign-in and push notifications are off');
      return null;
    }
    try {
      // A named app, so tests or other code using the default app never clash with it.
      this.app = initializeApp({ credential: cert(credentials), projectId: credentials.projectId }, 'kaapy');
    } catch {
      this.logger.error('Firebase credentials are invalid: customer sign-in and push notifications are off');
      this.app = null;
    }
    return this.app;
  }

  private readCredentials(): { projectId: string; clientEmail: string; privateKey: string } | null {
    const json = this.config.get<string>('FIREBASE_SERVICE_ACCOUNT')?.trim();
    if (json) {
      try {
        const text = json.startsWith('{') ? json : Buffer.from(json, 'base64').toString('utf8');
        const parsed = JSON.parse(text) as { project_id?: string; client_email?: string; private_key?: string };
        if (parsed.project_id && parsed.client_email && parsed.private_key) {
          return { clientEmail: parsed.client_email, privateKey: parsed.private_key, projectId: parsed.project_id };
        }
      } catch {
        // Falls through to "invalid".
      }
      this.logger.error('FIREBASE_SERVICE_ACCOUNT is not a valid service-account JSON');
      return null;
    }
    const projectId = this.config.get<string>('FIREBASE_PROJECT_ID');
    const clientEmail = this.config.get<string>('FIREBASE_CLIENT_EMAIL');
    // .env files usually hold the key on one line with literal "\n".
    const privateKey = this.config.get<string>('FIREBASE_PRIVATE_KEY')?.replace(/\\n/g, '\n');
    return projectId && clientEmail && privateKey ? { clientEmail, privateKey, projectId } : null;
  }
}
