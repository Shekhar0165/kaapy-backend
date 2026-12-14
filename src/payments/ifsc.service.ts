import { HttpStatus, Injectable } from '@nestjs/common';
import { codedError } from './errors.js';

export type IfscInfo = { ifsc: string; bank: string; branch: string; city: string; state: string };

export const IFSC_PATTERN = /^[A-Z]{4}0[A-Z0-9]{6}$/;
const LOOKUP = 'https://ifsc.razorpay.com';
const TIMEOUT_MS = 8_000;
const CACHE_MAX = 500;

/** Bank and branch for an IFSC code, from Razorpay's free IFSC service (cached in memory). */
@Injectable()
export class IfscService {
  private readonly cache = new Map<string, IfscInfo>();

  async lookup(raw: string): Promise<IfscInfo> {
    const ifsc = raw.trim().toUpperCase();
    if (!IFSC_PATTERN.test(ifsc)) throw codedError(HttpStatus.NOT_FOUND, 'ifsc_not_found', 'This IFSC code was not found');
    const cached = this.cache.get(ifsc);
    if (cached) return cached;
    let response: Response;
    try {
      response = await fetch(`${LOOKUP}/${ifsc}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch {
      throw codedError(HttpStatus.SERVICE_UNAVAILABLE, 'ifsc_lookup_failed', 'Could not check the IFSC code. Please try again.');
    }
    if (response.status === 404) throw codedError(HttpStatus.NOT_FOUND, 'ifsc_not_found', 'This IFSC code was not found');
    if (!response.ok) {
      throw codedError(HttpStatus.SERVICE_UNAVAILABLE, 'ifsc_lookup_failed', 'Could not check the IFSC code. Please try again.');
    }
    const body = (await response.json()) as { BANK?: string; BRANCH?: string; CITY?: string; STATE?: string };
    if (!body.BANK) throw codedError(HttpStatus.NOT_FOUND, 'ifsc_not_found', 'This IFSC code was not found');
    const info = { bank: body.BANK, branch: body.BRANCH ?? '', city: body.CITY ?? '', ifsc, state: body.STATE ?? '' };
    if (this.cache.size >= CACHE_MAX) this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(ifsc, info);
    return info;
  }
}
