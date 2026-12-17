import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Types } from 'mongoose';
import { ENABLED_LANGUAGES, type LanguageCode } from '../../common/languages.js';
import { addRef } from '../../common/ref.js';

export type TransactionDocument = HydratedDocument<Transaction>;

export enum TransactionType {
  /** The shop gave goods or credit: the customer's balance goes up. */
  GAVE = 'gave',
  /** The shop received money: the customer's balance goes down. */
  GOT = 'got',
  /**
   * Kaapy credit interest, added by the server on the 1st of each month
   * (2% of what was owed at 00:00 IST that day; 1% for the shop, 1% for Kaapy).
   * Balance goes up. Never sent by a client.
   */
  INTEREST = 'interest',
  /**
   * The shop cashed out: Kaapy paid the shop what this customer owed and took
   * the debt over. Balance goes down to zero. Never sent by a client.
   */
  KAAPY_PAID = 'kaapy_paid',
  /**
   * The customer paid this due online to Kaapy (Razorpay); the money went into
   * the shop's Kaapy balance. Balance goes down. Never sent by a client.
   */
  PAID_ONLINE = 'paid_online',
  /**
   * Paid automatically from the customer's Kaapy wallet right after a "You
   * gave" entry; the money went into the shop's Kaapy balance. Balance goes down.
   */
  WALLET_PAID = 'wallet_paid',
  /**
   * Right after a "You got" entry, for a customer with the Kaapy app: the cash
   * beyond what they owed this shop went into their Kaapy wallet (spendable at
   * any shop) instead of staying here as an advance. Balance goes up, back to
   * what it was before the advance; the shop kept the cash, so its Kaapy
   * balance goes down by as much.
   */
  TO_WALLET = 'to_wallet',
}

/**
 * Entries the shop app never shows (ledger, history, reports): a customer's
 * online payment changes nothing the shop sees, its due stays until it withdraws.
 */
export const HIDDEN_FROM_SHOP = { $ne: TransactionType.PAID_ONLINE } as const;

/** Entry types that move money into the shop's Kaapy balance (withdrawable). */
export const SHOP_BALANCE_TYPES = [TransactionType.PAID_ONLINE, TransactionType.WALLET_PAID] as const;

/** The entries a shop can save itself; the others are written by the server. */
export const SHOP_ENTRY_TYPES = [TransactionType.GAVE, TransactionType.GOT] as const;

/** 1,00,00,000 rupees in paise. */
export const MAX_AMOUNT_PAISE = 1_000_000_000;

export const NOTIFICATION_STATUSES = [
  /** The server is telling the customer right now (Kaapy app or email). */
  'pending',
  /** In the customer's Kaapy app notification list (pushSent says whether the push went out). */
  'app_sent',
  /** Only on entries saved while the app still sent SMS; kept so they still read correctly. */
  'sms_sent',
  'email_sent',
  'not_delivered',
  'unknown',
  /** Nothing was or will be sent: messages are off, or the customer has neither the app nor an email. */
  'skipped',
] as const;
export type NotificationStatus = (typeof NOTIFICATION_STATUSES)[number];

// Entries saved while the app sent SMS also hold smsResult, smsErrorCode,
// smsDelivered and emailFallback here. Nothing reads them any more.
@Schema({ _id: false })
export class EntryNotification {
  @Prop({ type: String, enum: NOTIFICATION_STATUSES, required: true, default: 'pending' })
  status!: NotificationStatus;

  @Prop({ type: Boolean, default: false })
  emailSent!: boolean;

  /** Short code only (e.g. "timeout", "rate_limited"), never provider details. */
  @Prop({ type: String, default: null })
  emailError!: string | null;

  /** A push notification reached at least one of the customer's phones. */
  @Prop({ type: Boolean, default: false })
  pushSent!: boolean;

  @Prop({ type: Date, default: () => new Date() })
  updatedAt!: Date;

  // The shop's message settings when the entry was saved, so the email follows
  // the choices made then. Read on the server, never from the client. Missing
  // on older entries (English, with the note).
  @Prop({ type: String, enum: ENABLED_LANGUAGES })
  language?: LanguageCode;

  @Prop({ type: Boolean })
  includeNote?: boolean;
}

export const EntryNotificationSchema = SchemaFactory.createForClass(EntryNotification);

/**
 * One ledger entry. Append-only: every field is immutable and there are no
 * update or delete routes. Mistakes will be corrected with a reversal entry.
 */
// No `timestamps` option: createdAt is set explicitly by the server, inside the
// same database transaction that moves the balance, and never accepted from a client.
@Schema({ versionKey: false })
export class Transaction {
  /** Short readable id shown to people (KP-7XK2-9M4Q); set on create, never changed. Missing only until the startup backfill. */
  @Prop({ type: String, immutable: true })
  ref?: string;

  @Prop({ type: Types.ObjectId, ref: 'Shop', required: true, index: true, immutable: true })
  shopId!: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'Customer', required: true, index: true, immutable: true })
  customerId!: Types.ObjectId;

  @Prop({ type: String, required: true, enum: Object.values(TransactionType), immutable: true })
  type!: TransactionType;

  /** Integer paise, > 0. */
  @Prop({
    required: true,
    immutable: true,
    min: 1,
    max: MAX_AMOUNT_PAISE,
    validate: { validator: Number.isInteger, message: 'amount must be an integer number of paise' },
  })
  amount!: number;

  @Prop({ type: String, trim: true, maxlength: 200, default: null, immutable: true })
  note!: string | null;

  /** The customer's balance (integer paise) right after this entry. */
  @Prop({
    required: true,
    immutable: true,
    validate: { validator: Number.isInteger, message: 'balanceAfter must be an integer' },
  })
  balanceAfter!: number;

  /** Server time (UTC) when the entry was saved. */
  @Prop({ type: Date, required: true, immutable: true })
  createdAt!: Date;

  /** Idempotency key generated by the app for this save attempt. */
  @Prop({ type: String, required: true, immutable: true })
  clientRequestId!: string;

  /** Interest entries: the month charged, 'YYYY-MM' (India calendar). */
  @Prop({ type: String, default: undefined, immutable: true })
  interestPeriod?: string;

  /** Interest entries: the shop's 1% (paise). */
  @Prop({ type: Number, default: undefined, immutable: true })
  shopShare?: number;

  /** Interest entries: Kaapy's 1% (paise), owed by the shop to Kaapy once the customer pays. */
  @Prop({ type: Number, default: undefined, immutable: true })
  kaapyShare?: number;

  /** kaapy_paid entries: the cash-out that paid this khata off. */
  @Prop({ type: Types.ObjectId, default: undefined, immutable: true })
  cashOutId?: Types.ObjectId;

  /** gave / interest entries: paid into the shop's Kaapy wallet at once (paise). */
  @Prop({ type: Number, default: undefined, immutable: true })
  toShopWallet?: number;

  /** got entries: taken back from the shop's Kaapy wallet, as Kaapy had already paid that much (paise). */
  @Prop({ type: Number, default: undefined, immutable: true })
  fromShopWallet?: number;

  /** got entries: the extra cash moved into the customer's Kaapy wallet (paise); see TO_WALLET. */
  @Prop({ type: Number, default: undefined, immutable: true })
  toWallet?: number;

  /** paid_online entries: the online payment that paid this due. */
  @Prop({ type: Types.ObjectId, default: undefined, immutable: true })
  paymentId?: Types.ObjectId;

  /** Customer notification state: the only part of an entry that may change. */
  @Prop({ type: EntryNotificationSchema, default: () => ({}) })
  notification!: EntryNotification;
}

export const TransactionSchema = SchemaFactory.createForClass(Transaction);
addRef(TransactionSchema, 'KP');

// A retry or double tap with the same key can never create a second entry.
TransactionSchema.index({ shopId: 1, clientRequestId: 1 }, { unique: true });
// Serves the ledger: newest first, with _id as the cursor tiebreaker.
TransactionSchema.index({ shopId: 1, customerId: 1, createdAt: -1, _id: -1 });
// Serves the Balance report: period totals (shopId + createdAt range) and the shop's recent entries.
TransactionSchema.index({ shopId: 1, createdAt: -1, _id: -1 });

// Kaapy's 1% from interest, summed per shop (fees the shop owes Kaapy).
TransactionSchema.index({ shopId: 1, type: 1 }, { partialFilterExpression: { type: 'interest' } });

// Notification state; also used by the 24h cleanup of stale "pending" entries.
TransactionSchema.index({ 'notification.status': 1, createdAt: 1 });

/** True when an update only $sets fields under `notification.` (nothing else). */
export function touchesOnlyNotification(update: unknown): boolean {
  if (!update || typeof update !== 'object' || Array.isArray(update)) return false;
  const operators = Object.keys(update);
  if (operators.length !== 1 || operators[0] !== '$set') return false;
  const fields = Object.keys((update as { $set: Record<string, unknown> }).$set ?? {});
  return fields.length > 0 && fields.every((field) => field.startsWith('notification.'));
}

// Belt and braces on top of `immutable`: the ledger itself can never be updated
// by query. The only exception is `$set` on `notification.*` fields.
for (const operation of ['updateOne', 'updateMany', 'findOneAndUpdate'] as const) {
  TransactionSchema.pre(operation, function () {
    if (!touchesOnlyNotification(this.getUpdate())) {
      throw new Error('Ledger entries are immutable');
    }
  });
}
for (const operation of ['replaceOne', 'findOneAndReplace'] as const) {
  TransactionSchema.pre(operation, function () {
    throw new Error('Ledger entries are immutable');
  });
}
