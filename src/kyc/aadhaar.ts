import { createHmac } from 'node:crypto';

// Verhoeff tables (the check digit scheme Aadhaar numbers use).
const D = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
  [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
  [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
  [4, 0, 1, 2, 3, 9, 5, 6, 7, 8],
  [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2],
  [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
  [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
  [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
];
const P = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
  [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
  [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
  [9, 4, 5, 3, 1, 2, 6, 8, 7, 0],
  [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
  [2, 7, 9, 3, 8, 0, 6, 4, 1, 5],
  [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
];

/** Digits only ("1234 5678 9012" -> "123456789012"). */
export function normalizeAadhaar(value: string | null | undefined): string {
  return (value ?? '').replace(/\D/g, '');
}

/** 12 digits, not starting with 0 or 1, and a valid Verhoeff check digit. */
export function isValidAadhaar(digits: string): boolean {
  if (!/^[2-9]\d{11}$/.test(digits)) return false;
  let c = 0;
  const reversed = digits.split('').reverse();
  for (let i = 0; i < reversed.length; i++) {
    c = D[c][P[i % 8][Number(reversed[i])]];
  }
  return c === 0;
}

/** Keyed fingerprint of the number: equal numbers give equal values, but it can't be turned back into the number. */
export function aadhaarFingerprint(digits: string, key: string): string {
  return createHmac('sha256', key).update(`aadhaar:${digits}`).digest('hex');
}

const TITLES = new Set(['mr', 'mrs', 'ms', 'miss', 'shri', 'sri', 'smt', 'kumari', 'dr', 'km']);

function tokens(name: string): string[] {
  return name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z\s]/g, ' ')
    .split(/\s+/)
    .filter((token) => token && !TITLES.has(token));
}

function covers(longer: string[], shorter: string[]): boolean {
  return shorter.every((token) =>
    token.length === 1 ? longer.some((other) => other.startsWith(token)) : longer.includes(token),
  );
}

/**
 * Whether a name typed in the app fits the name printed on the card: every
 * word of one appears in the other (an initial matches a word starting with
 * it), with at least one full word in common. Spelling differences fail and
 * send the KYC to staff review.
 */
export function namesMatch(accountName: string, cardName: string): boolean {
  const a = tokens(accountName);
  const b = tokens(cardName);
  if (!a.length || !b.length) return false;
  if (!a.some((token) => token.length > 1 && b.includes(token))) return false;
  return covers(b, a) || covers(a, b);
}
