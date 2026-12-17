import { BadRequestException, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { isValidObjectId, Model, Types } from 'mongoose';
import { CashOut, CashOutDocument } from '../credit/schemas/cash-out.schema.js';
import { CustomerAccount, CustomerAccountDocument } from '../customer-app/schemas/customer-account.schema.js';
import { Customer, CustomerDocument } from '../customer/schemas/customer.schema.js';
import { Payment, PaymentDocument } from '../payments/schemas/payment.schema.js';
import { Withdrawal, WithdrawalDocument } from '../payments/schemas/withdrawal.schema.js';
import { Shop, ShopDocument } from '../shop/schemas/shop.schema.js';
import { HIDDEN_FROM_SHOP, Transaction, TransactionDocument, TransactionType } from '../transaction/schemas/transaction.schema.js';

export const SHOP_HISTORY_FILTERS = ['all', 'gave', 'got', 'interest', 'payouts'] as const;
export type ShopHistoryFilter = (typeof SHOP_HISTORY_FILTERS)[number];
export const CUSTOMER_HISTORY_FILTERS = ['all', 'took', 'paid', 'interest'] as const;
export type CustomerHistoryFilter = (typeof CUSTOMER_HISTORY_FILTERS)[number];

const DEFAULT_LIMIT = 30;
const MAX_LIMIT = 100;

/** Money the shop received ('paid_online' is never shown to the shop: its due stays until it withdraws). */
const SHOP_IN = [TransactionType.GOT, TransactionType.WALLET_PAID, TransactionType.KAAPY_PAID];
/** Entries a customer sees ('paid_online' is shown as the payment itself instead). */
const CUSTOMER_ENTRY_TYPES = [
  TransactionType.GAVE,
  TransactionType.GOT,
  TransactionType.INTEREST,
  TransactionType.WALLET_PAID,
  TransactionType.KAAPY_PAID,
  TransactionType.TO_WALLET,
];

type Cursor = { at: Date; id: Types.ObjectId };
type Dated = { id: string; at: Date };

function encodeCursor(item: Dated): string {
  return Buffer.from(`${item.at.toISOString()}|${item.id}`).toString('base64url');
}

function decodeCursor(raw: string | undefined): Cursor | null {
  if (!raw) return null;
  const [iso, id] = Buffer.from(raw, 'base64url').toString('utf8').split('|');
  const at = new Date(iso ?? '');
  if (Number.isNaN(at.getTime()) || !id || !isValidObjectId(id)) throw new BadRequestException('Invalid cursor');
  return { at, id: new Types.ObjectId(id) };
}

/** Older than the cursor, in (date, id) order, on the given date field. */
function before(cursor: Cursor | null, field: string): Record<string, unknown> {
  if (!cursor) return {};
  return { $or: [{ [field]: { $lt: cursor.at } }, { [field]: cursor.at, _id: { $lt: cursor.id } }] };
}

/** Newest first across several sources, one page, with the cursor for the next. */
function page<T extends Dated>(sources: T[][], limit: number): { items: T[]; nextCursor: string | null } {
  const merged = sources
    .flat()
    .sort((a, b) => b.at.getTime() - a.at.getTime() || (b.id < a.id ? -1 : b.id > a.id ? 1 : 0));
  const items = merged.slice(0, limit);
  return { items, nextCursor: merged.length > limit ? encodeCursor(items[items.length - 1]) : null };
}

function limitOf(raw: number | undefined): number {
  return Math.min(Math.max(raw ?? DEFAULT_LIMIT, 1), MAX_LIMIT);
}

/**
 * History tabs: every money movement, newest first. A shop sees its own
 * entries (all customers), withdrawals and cash-outs; a customer sees their
 * entries at every shop and their online payments. Nothing of anyone else's.
 */
@Injectable()
export class HistoryService {
  constructor(
    @InjectModel(Transaction.name) private readonly transactionModel: Model<TransactionDocument>,
    @InjectModel(Customer.name) private readonly customerModel: Model<CustomerDocument>,
    @InjectModel(Shop.name) private readonly shopModel: Model<ShopDocument>,
    @InjectModel(Withdrawal.name) private readonly withdrawalModel: Model<WithdrawalDocument>,
    @InjectModel(CashOut.name) private readonly cashOutModel: Model<CashOutDocument>,
    @InjectModel(Payment.name) private readonly paymentModel: Model<PaymentDocument>,
    @InjectModel(CustomerAccount.name) private readonly accountModel: Model<CustomerAccountDocument>,
  ) {}

  async shop(shopId: string, filter: ShopHistoryFilter = 'all', rawCursor?: string, rawLimit?: number) {
    if (!isValidObjectId(shopId)) throw new UnauthorizedException('Shop not found');
    const shop = new Types.ObjectId(shopId);
    const cursor = decodeCursor(rawCursor);
    const limit = limitOf(rawLimit);
    const fetch = limit + 1;
    const entryTypes =
      filter === 'gave' ? [TransactionType.GAVE] : filter === 'got' ? SHOP_IN : filter === 'interest' ? [TransactionType.INTEREST] : null;
    const withEntries = filter !== 'payouts';
    const withPayouts = filter === 'all' || filter === 'payouts';

    const [entries, withdrawals, cashOuts, totals] = await Promise.all([
      withEntries
        ? this.transactionModel
            .find({ shopId: shop, type: entryTypes ? { $in: entryTypes } : HIDDEN_FROM_SHOP, ...before(cursor, 'createdAt') })
            .sort({ createdAt: -1, _id: -1 })
            .limit(fetch)
            .lean()
            .exec()
        : Promise.resolve([]),
      withPayouts
        ? this.withdrawalModel.find({ shopId: shop, ...before(cursor, 'createdAt') }).sort({ createdAt: -1, _id: -1 }).limit(fetch).lean().exec()
        : Promise.resolve([]),
      withPayouts
        ? this.cashOutModel.find({ shopId: shop, ...before(cursor, 'createdAt') }).sort({ createdAt: -1, _id: -1 }).limit(fetch).lean().exec()
        : Promise.resolve([]),
      this.transactionModel
        .aggregate<{ _id: string; total: number }>([
          { $match: { shopId: shop, type: { $in: [TransactionType.GAVE, ...SHOP_IN] } } },
          { $group: { _id: { $cond: [{ $eq: ['$type', TransactionType.GAVE] }, 'gave', 'got'] }, total: { $sum: '$amount' } } },
        ])
        .exec(),
    ]);

    const names = await this.customerNames(entries.map((entry) => entry.customerId));
    const result = page<Dated & Record<string, unknown>>(
      [
        entries.map((entry) => ({
          amount: entry.amount,
          at: entry.createdAt,
          customerId: entry.customerId.toString(),
          customerName: names.get(entry.customerId.toString()) ?? '',
          id: entry._id.toString(),
          note: entry.note ?? null,
          ref: entry.ref ?? null,
          source: 'entry' as const,
          type: entry.type,
        })),
        withdrawals.map((item) => ({
          accountNumberLast4: item.bank.accountNumberLast4,
          amount: item.amount,
          at: item.createdAt,
          bankName: item.bank.bankName,
          id: item._id.toString(),
          netAmount: item.netAmount,
          ref: item.ref ?? null,
          source: 'withdrawal' as const,
          status: item.status,
        })),
        cashOuts.map((item) => ({
          amount: item.amount,
          at: item.createdAt,
          customerId: item.customerId.toString(),
          customerName: item.customerName,
          id: item._id.toString(),
          netAmount: item.netAmount,
          ref: item.ref ?? null,
          source: 'cash_out' as const,
          status: item.status,
        })),
      ],
      limit,
    );
    return {
      ...result,
      totals: {
        gave: totals.find((row) => row._id === 'gave')?.total ?? 0,
        got: totals.find((row) => row._id === 'got')?.total ?? 0,
      },
    };
  }

  async customer(accountId: string, filter: CustomerHistoryFilter = 'all', rawCursor?: string, rawLimit?: number) {
    const account = isValidObjectId(accountId) ? await this.accountModel.findById(accountId).select('phone').lean().exec() : null;
    if (!account) throw new NotFoundException('Customer not found');
    const cursor = decodeCursor(rawCursor);
    const limit = limitOf(rawLimit);
    const fetch = limit + 1;
    const khatas = account.phone ? await this.customerModel.find({ phone: account.phone }).select('_id shopId').lean().exec() : [];
    const khataIds = khatas.map((khata) => khata._id);
    const entryTypes =
      filter === 'took'
        ? [TransactionType.GAVE]
        : filter === 'paid'
          ? [TransactionType.GOT, TransactionType.WALLET_PAID]
          : filter === 'interest'
            ? [TransactionType.INTEREST]
            : CUSTOMER_ENTRY_TYPES;
    const withPayments = filter === 'all' || filter === 'paid';
    const paidPayments = { accountId: account._id, status: 'paid' as const };

    const [entries, payments, entryTotals, paymentTotal] = await Promise.all([
      khataIds.length
        ? this.transactionModel
            .find({ customerId: { $in: khataIds }, type: { $in: entryTypes }, ...before(cursor, 'createdAt') })
            .sort({ createdAt: -1, _id: -1 })
            .limit(fetch)
            .lean()
            .exec()
        : Promise.resolve([]),
      withPayments
        ? this.paymentModel.find({ ...paidPayments, ...before(cursor, 'paidAt') }).sort({ paidAt: -1, _id: -1 }).limit(fetch).lean().exec()
        : Promise.resolve([]),
      khataIds.length
        ? this.transactionModel
            .aggregate<{ _id: string; total: number }>([
              { $match: { customerId: { $in: khataIds }, type: { $in: [TransactionType.GAVE, TransactionType.GOT] } } },
              { $group: { _id: '$type', total: { $sum: '$amount' } } },
            ])
            .exec()
        : Promise.resolve([]),
      this.paymentModel
        .aggregate<{ total: number }>([{ $match: paidPayments }, { $group: { _id: null, total: { $sum: '$amount' } } }])
        .exec(),
    ]);

    const shopNames = await this.shopNames(khatas.map((khata) => khata.shopId));
    const result = page<Dated & Record<string, unknown>>(
      [
        entries.map((entry) => ({
          amount: entry.amount,
          at: entry.createdAt,
          id: entry._id.toString(),
          note: entry.note ?? null,
          ref: entry.ref ?? null,
          shopId: entry.shopId.toString(),
          shopName: shopNames.get(entry.shopId.toString()) ?? '',
          source: 'entry' as const,
          type: entry.type,
        })),
        payments.map((payment) => ({
          allocation: {
            kaapyDebt: payment.allocation?.kaapyDebt ?? 0,
            shops: (payment.allocation?.shops ?? []).map((share) => ({ amount: share.amount, shopName: share.shopName })),
            wallet: payment.allocation?.wallet ?? 0,
          },
          amount: payment.amount,
          at: payment.paidAt ?? payment.createdAt,
          id: payment._id.toString(),
          ref: payment.ref ?? null,
          source: 'payment' as const,
        })),
      ],
      limit,
    );
    const sumOf = (type: TransactionType) => entryTotals.find((row) => row._id === (type as string))?.total ?? 0;
    return {
      ...result,
      totals: { paid: sumOf(TransactionType.GOT) + (paymentTotal[0]?.total ?? 0), took: sumOf(TransactionType.GAVE) },
    };
  }

  private async customerNames(ids: Types.ObjectId[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const rows = await this.customerModel.find({ _id: { $in: ids } }).select('name').lean().exec();
    return new Map(rows.map((row) => [row._id.toString(), row.name]));
  }

  private async shopNames(ids: Types.ObjectId[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const rows = await this.shopModel.find({ _id: { $in: ids } }).select('shopName').lean().exec();
    return new Map(rows.map((row) => [row._id.toString(), row.shopName]));
  }
}
