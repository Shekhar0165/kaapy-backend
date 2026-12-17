import { randomInt } from 'node:crypto';
import type { Schema } from 'mongoose';

/**
 * Short readable record ids ("refs") shown to people: `KP-7XK2-9M4Q`.
 * WD for shop withdrawals, CP for complaints, KP for everything else (khata
 * entries, online payments, cash-outs). 8 characters from an alphabet without 0/1/I/O, so
 * they can be read out over the phone; 32^8 ≈ 1.1 × 10^12 per prefix.
 */
export const REF_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
export const REF_PREFIXES = ['KP', 'WD', 'CP'] as const;
export type RefPrefix = (typeof REF_PREFIXES)[number];

/** The stored and displayed shape: `KP-XXXX-XXXX`. */
export const REF_PATTERN = /^(KP|WD|CP)-[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/;

/** A new random ref (crypto random), e.g. `newRef('WD')` → `WD-3H8K-QZ2M`. */
export function newRef(prefix: RefPrefix): string {
  let body = '';
  for (let index = 0; index < 8; index++) body += REF_ALPHABET[randomInt(REF_ALPHABET.length)];
  return `${prefix}-${body.slice(0, 4)}-${body.slice(4)}`;
}

/**
 * What a person typed ("kp 7xk2 9m4q", "KP7XK29M4Q", " kp-7xk2-9m4q ") as a
 * stored ref, or null when it can't be one.
 */
export function normalizeRef(input: unknown): string | null {
  if (typeof input !== 'string' || input.length > 40) return null;
  const compact = input.toUpperCase().replace(/[\s-]/g, '');
  if (compact.length !== 10) return null;
  const ref = `${compact.slice(0, 2)}-${compact.slice(2, 6)}-${compact.slice(6)}`;
  return REF_PATTERN.test(ref) ? ref : null;
}

/**
 * Unique once set; documents saved before refs existed have none until the
 * backfill gives them one, so they are left out of the index.
 */
export const REF_INDEX_NAME = 'ref_1';
export const REF_INDEX_OPTIONS = {
  name: REF_INDEX_NAME,
  partialFilterExpression: { ref: { $type: 'string' } },
  unique: true,
} as const;

/**
 * Gives every new document of this schema a ref, and adds the unique index.
 * Set when the document is created (save / Model.create, also in arrays with a
 * session, and insertMany), never on read: an old document loaded before the
 * backfill reached it keeps no ref rather than getting a made-up one.
 * Declare the field itself on the class: `@Prop({ type: String, immutable: true }) ref?: string`.
 */
export function addRef(schema: Schema, prefix: RefPrefix): void {
  schema.pre('validate', function () {
    if (this.isNew && !this.get('ref')) this.set('ref', newRef(prefix));
  });
  schema.pre('insertMany', function (docs: unknown) {
    for (const doc of Array.isArray(docs) ? docs : [docs]) {
      if (!doc || typeof doc !== 'object') continue;
      const target = doc as { ref?: unknown; get?: (path: string) => unknown; set?: (path: string, value: unknown) => void };
      if (typeof target.get === 'function' && typeof target.set === 'function') {
        if (!target.get('ref')) target.set('ref', newRef(prefix));
      } else if (!target.ref) {
        target.ref = newRef(prefix);
      }
    }
  });
  schema.index({ ref: 1 }, REF_INDEX_OPTIONS);
}
