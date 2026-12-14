import { ApiProperty } from '@nestjs/swagger';
import type { ClientSession, Model } from 'mongoose';
import type { CustomerDocument } from '../customer/schemas/customer.schema.js';

/**
 * Kaapy credit: every customer who signs up in the customer app starts with
 * ₹100 (10,000 paise) to buy on udhaar at any Kaapy shop. It is one limit
 * across all their shops, and it refills as they pay back. A shop can't save
 * a "You gave" entry that would take them over it. Khatas of people without a
 * customer account (no app) have no limit.
 *
 * The limit is stored on the account (`creditLimit`) so it can change later
 * (e.g. a credit score); accounts made before this feature read as the start value.
 */
export const STARTING_CREDIT_PAISE = 10_000;

/** Nobody's limit goes above ₹5,000, automatically or set by an admin (see score/limit.rules.ts). */
export const CREDIT_LIMIT_CAP_PAISE = 500_000;

/** off: not turned on yet (terms not accepted); on: usable; blocked: owes Kaapy after a cash-out. */
export const CREDIT_STATUSES = ['off', 'on', 'blocked'] as const;
export type CreditStatus = (typeof CREDIT_STATUSES)[number];

/** 2% a month: interest in basis points of the balance owed on the 1st. */
export const MONTHLY_INTEREST_BPS = 200;

export class CreditDto {
  @ApiProperty({ enum: CREDIT_STATUSES, description: 'off: not turned on yet; on: usable; blocked: owes Kaapy' })
  status!: CreditStatus;

  @ApiProperty({ example: 10000, description: 'Credit limit, in paise (₹100 to start)' })
  limit!: number;

  @ApiProperty({ example: 6000, description: 'Owed across all shops right now, in paise (advances not counted)' })
  used!: number;

  @ApiProperty({
    example: 4000,
    description: 'What they can spend now, in paise: credit left (0 unless status is on) plus their Kaapy wallet',
  })
  available!: number;

  @ApiProperty({ example: 0, description: 'Kaapy wallet: paid online beyond what they owed (paise); pays for udhaar first' })
  wallet!: number;
}

type CreditAccount = {
  creditLimit?: number | null;
  creditTermsAcceptedAt?: Date | null;
  creditBlockedAt?: Date | null;
  suspendedAt?: Date | null;
  walletBalance?: number | null;
};

export function creditStatusOf(account: CreditAccount): CreditStatus {
  // Suspended by Kaapy staff, or owes Kaapy after a cash-out.
  if (account.creditBlockedAt || account.suspendedAt) return 'blocked';
  return account.creditTermsAcceptedAt ? 'on' : 'off';
}

/** Monthly interest on a balance owed (paise), rounded to the nearest paisa. */
export function monthlyInterest(owed: number): number {
  return owed > 0 ? Math.round((owed * MONTHLY_INTEREST_BPS) / 10_000) : 0;
}

/** The interest split: half to the shop (rounded down), the rest to Kaapy. */
export function splitInterest(interest: number): { shopShare: number; kaapyShare: number } {
  const shopShare = Math.floor(interest / 2);
  return { kaapyShare: interest - shopShare, shopShare };
}

export function creditLimitOf(account: CreditAccount): number {
  return Math.min(typeof account.creditLimit === 'number' ? account.creditLimit : STARTING_CREDIT_PAISE, CREDIT_LIMIT_CAP_PAISE);
}

/**
 * What this phone number owes across every shop: the sum of positive
 * balances. An advance at one shop doesn't pay for udhaar at another.
 */
export async function creditUsed(
  customerModel: Model<CustomerDocument>,
  phone: string,
  session?: ClientSession,
): Promise<number> {
  const [row] = await customerModel
    .aggregate<{ used: number }>([
      { $match: { isArchived: false, phone } },
      { $group: { _id: null, used: { $sum: { $max: ['$balance', 0] } } } },
    ])
    .session(session ?? null)
    .exec();
  return row?.used ?? 0;
}

export function creditOf(account: CreditAccount, used: number): CreditDto {
  const limit = creditLimitOf(account);
  const status = creditStatusOf(account);
  const wallet = account.walletBalance ?? 0;
  return { available: (status === 'on' ? Math.max(0, limit - used) : 0) + wallet, limit, status, used, wallet };
}
