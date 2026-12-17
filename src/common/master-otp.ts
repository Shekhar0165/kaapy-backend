import { timingSafeEqual } from 'node:crypto';

/**
 * MASTER_OTP: one fixed 6-digit code (for testing) that is accepted wherever a
 * code is asked for: shop and customer sign-up, forgot password, and confirming
 * a customer's mobile number. Read from the environment on every call; empty or
 * not 6 digits turns it off. Remove it before going live.
 */
export function masterOtp(): string | null {
  const value = process.env.MASTER_OTP?.trim();
  return value && /^\d{6}$/.test(value) ? value : null;
}

/** True when the master OTP is on and `given` matches it (constant time). */
export function isMasterOtp(given: string | undefined | null): boolean {
  const master = masterOtp();
  if (!master || typeof given !== 'string') return false;
  const a = Buffer.from(master);
  const b = Buffer.from(given.trim());
  return a.length === b.length && timingSafeEqual(a, b);
}
