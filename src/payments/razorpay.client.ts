import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { codedError } from './errors.js';

const API = 'https://api.razorpay.com/v1';
const TIMEOUT_MS = 15_000;

export type RazorpayOrder = { id: string; amount: number; currency: string; status: string };

function sameHex(expected: string, received: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(received, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * The few Razorpay calls Kaapy needs, over its REST API (no SDK). Keys come
 * from RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET; the webhook secret from
 * RAZORPAY_WEBHOOK_SECRET. Without keys, online payments are off.
 */
@Injectable()
export class RazorpayClient {
  private readonly logger = new Logger(RazorpayClient.name);

  constructor(private readonly config: ConfigService) {}

  private get keyId() {
    return this.config.get<string>('RAZORPAY_KEY_ID')?.trim() ?? '';
  }

  private get keySecret() {
    return this.config.get<string>('RAZORPAY_KEY_SECRET')?.trim() ?? '';
  }

  get isConfigured(): boolean {
    return Boolean(this.keyId && this.keySecret);
  }

  /** The public key the app's checkout needs. */
  get publicKeyId(): string {
    return this.keyId;
  }

  assertConfigured(): void {
    if (!this.isConfigured) {
      throw codedError(HttpStatus.SERVICE_UNAVAILABLE, 'payments_unavailable', 'Online payments are not available yet');
    }
  }

  async createOrder(amount: number, receipt: string, notes: Record<string, string>): Promise<RazorpayOrder> {
    this.assertConfigured();
    let response: Response;
    try {
      response = await fetch(`${API}/orders`, {
        body: JSON.stringify({ amount, currency: 'INR', notes, receipt }),
        headers: {
          Authorization: `Basic ${Buffer.from(`${this.keyId}:${this.keySecret}`).toString('base64')}`,
          'Content-Type': 'application/json',
        },
        method: 'POST',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw codedError(HttpStatus.BAD_GATEWAY, 'payment_provider_error', 'Could not reach the payment service. Please try again.');
    }
    if (!response.ok) {
      this.logger.warn(`Razorpay order failed with HTTP ${response.status}`);
      throw codedError(HttpStatus.BAD_GATEWAY, 'payment_provider_error', 'The payment service refused the order. Please try again.');
    }
    return (await response.json()) as RazorpayOrder;
  }

  /** Checkout success: HMAC-SHA256 of "order_id|payment_id" with the key secret. */
  isValidCheckoutSignature(orderId: string, paymentId: string, signature: string): boolean {
    if (!this.isConfigured) return false;
    const expected = createHmac('sha256', this.keySecret).update(`${orderId}|${paymentId}`).digest('hex');
    return sameHex(expected, signature);
  }

  /** Webhooks: HMAC-SHA256 of the raw body with the webhook secret. */
  isValidWebhook(rawBody: Buffer, signature: string | undefined): boolean {
    const secret = this.config.get<string>('RAZORPAY_WEBHOOK_SECRET')?.trim();
    if (!secret || !signature) return false;
    const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
    return sameHex(expected, signature);
  }
}
