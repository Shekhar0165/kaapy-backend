import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { isValidObjectId, Model, Types, type PipelineStage, type QueryFilter } from 'mongoose';
import { SessionService } from '../auth/session.service.js';
import { normalizeRef } from '../common/ref.js';
import type { AdminPaymentQueryDto } from '../payments/dto/payments.dto.js';
import { PaymentsService } from '../payments/payments.service.js';
import { BAND_RANGES, bandOf, SCORE_START } from '../score/score.rules.js';
import { CreditCycleService } from '../score/credit-cycle.service.js';
import { ScoreService } from '../score/score.service.js';
import { Payment, PaymentDocument } from '../payments/schemas/payment.schema.js';
import { Withdrawal, WithdrawalDocument } from '../payments/schemas/withdrawal.schema.js';
import { WithdrawalsService } from '../payments/withdrawals.service.js';
import { creditLimitOf, creditOf } from '../credit/credit.js';
import { CashOut, CashOutDocument } from '../credit/schemas/cash-out.schema.js';
import { KaapyDebt, KaapyDebtDocument } from '../credit/schemas/kaapy-debt.schema.js';
import {
  CustomerAccount,
  CustomerAccountDocument,
} from '../customer-app/schemas/customer-account.schema.js';
import { Customer, CustomerDocument } from '../customer/schemas/customer.schema.js';
import { Shop, ShopDocument } from '../shop/schemas/shop.schema.js';
import {
  SHOP_BALANCE_TYPES,
  Transaction,
  TransactionDocument,
  TransactionType,
} from '../transaction/schemas/transaction.schema.js';
import type {
  AdminCustomer,
  AdminCustomerQueryDto,
  AdminShop,
  AdminShopQueryDto,
  AdminTransaction,
  AdminTransactionQueryDto,
  DayPoint,
  Page,
} from './admin.dto.js';

const IST = '+05:30';
const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const CHART_DAYS = 30;
/** Money the shop received: cash, online payments and Kaapy wallet payments. */
const RECEIVED_TYPES = [TransactionType.GOT, ...SHOP_BALANCE_TYPES];

/** Text typed in the admin search box, matched literally and case-insensitively. */
function searchRegex(text: string): RegExp {
  return new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
}

/** UTC instant where an IST day ("2026-12-09") starts. */
function istDayStart(day: string): Date {
  const [year, month, date] = day.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, date) - IST_OFFSET_MS);
}

/** IST "YYYY-MM-DD" of an instant. */
function istDay(at: Date): string {
  return new Date(at.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

function pageOf(query: { page?: number; pageSize?: number }, fallbackSize = 20) {
  const page = query.page ?? 1;
  const pageSize = query.pageSize ?? fallbackSize;
  return { page, pageSize, skip: (page - 1) * pageSize };
}

type ShopStats = Pick<AdminShop, 'khatas' | 'outstanding' | 'advances' | 'totalGave' | 'totalGot' | 'lastEntryAt'>;
const EMPTY_STATS: ShopStats = { advances: 0, khatas: 0, lastEntryAt: null, outstanding: 0, totalGave: 0, totalGot: 0 };

/**
 * Read models and staff actions for the Kaapy admin panel. Every route is
 * behind the admin key; nothing here is reachable from the apps.
 */
@Injectable()
export class AdminService {
  constructor(
    @InjectModel(Shop.name) private readonly shopModel: Model<ShopDocument>,
    @InjectModel(Customer.name) private readonly customerModel: Model<CustomerDocument>,
    @InjectModel(CustomerAccount.name) private readonly accountModel: Model<CustomerAccountDocument>,
    @InjectModel(Transaction.name) private readonly transactionModel: Model<TransactionDocument>,
    @InjectModel(CashOut.name) private readonly cashOutModel: Model<CashOutDocument>,
    @InjectModel(KaapyDebt.name) private readonly debtModel: Model<KaapyDebtDocument>,
    @InjectModel(Payment.name) private readonly paymentModel: Model<PaymentDocument>,
    @InjectModel(Withdrawal.name) private readonly withdrawalModel: Model<WithdrawalDocument>,
    private readonly sessions: SessionService,
    private readonly payments: PaymentsService,
    private readonly withdrawals: WithdrawalsService,
    private readonly scores: ScoreService,
    private readonly cycles: CreditCycleService,
  ) {}

  // ---- Overview ---------------------------------------------------------------------------

  async overview(now: Date = new Date()) {
    const [
      shops,
      shopsSuspended,
      customers,
      customersSuspended,
      khatas,
      transactions,
      balances,
      byType,
      pendingCashOuts,
      openDebts,
      debtInterest,
      creditRows,
      daily,
      topShops,
      recent,
    ] = await Promise.all([
      this.shopModel.countDocuments().exec(),
      this.shopModel.countDocuments({ suspendedAt: { $ne: null } }).exec(),
      this.accountModel.countDocuments().exec(),
      this.accountModel.countDocuments({ suspendedAt: { $ne: null } }).exec(),
      this.customerModel.countDocuments({ isArchived: false }).exec(),
      this.transactionModel.estimatedDocumentCount().exec(),
      this.customerModel
        .aggregate<{ outstanding: number; advances: number }>([
          { $match: { isArchived: false } },
          {
            $group: {
              _id: null,
              advances: { $sum: { $max: [{ $multiply: ['$balance', -1] }, 0] } },
              outstanding: { $sum: { $max: ['$balance', 0] } },
            },
          },
        ])
        .exec(),
      this.transactionModel
        .aggregate<{ _id: TransactionType; amount: number; kaapyShare: number }>([
          { $group: { _id: '$type', amount: { $sum: '$amount' }, kaapyShare: { $sum: { $ifNull: ['$kaapyShare', 0] } } } },
        ])
        .exec(),
      this.cashOutModel
        .aggregate<{ count: number; amount: number }>([
          { $match: { status: 'pending' } },
          { $group: { _id: null, amount: { $sum: '$netAmount' }, count: { $sum: 1 } } },
        ])
        .exec(),
      this.debtModel
        .aggregate<{ count: number; amount: number }>([
          { $match: { status: 'open' } },
          { $group: { _id: null, amount: { $sum: '$outstanding' }, count: { $sum: 1 } } },
        ])
        .exec(),
      this.debtModel
        .aggregate<{ amount: number }>([
          { $unwind: '$events' },
          { $match: { 'events.type': 'interest' } },
          { $group: { _id: null, amount: { $sum: '$events.amount' } } },
        ])
        .exec(),
      this.accountModel
        .aggregate<{ _id: 'off' | 'on' | 'blocked'; count: number; limit: number }>([
          {
            $group: {
              _id: {
                $cond: [
                  { $or: [{ $ifNull: ['$creditBlockedAt', false] }, { $ifNull: ['$suspendedAt', false] }] },
                  'blocked',
                  { $cond: [{ $ifNull: ['$creditTermsAcceptedAt', false] }, 'on', 'off'] },
                ],
              },
              count: { $sum: 1 },
              limit: { $sum: { $ifNull: ['$creditLimit', 10_000] } },
            },
          },
        ])
        .exec(),
      this.daily({}, now),
      this.customerModel
        .aggregate<{ _id: Types.ObjectId; outstanding: number; khatas: number }>([
          { $match: { isArchived: false } },
          { $group: { _id: '$shopId', khatas: { $sum: 1 }, outstanding: { $sum: { $max: ['$balance', 0] } } } },
          { $sort: { outstanding: -1 } },
          { $limit: 5 },
        ])
        .exec(),
      this.transactionModel.find().sort({ createdAt: -1 }).limit(8).exec(),
    ]);
    const sumOf = async (model: Model<never>, match: Record<string, unknown>, field: string) => {
      const [row] = await model
        .aggregate<{ amount: number; count: number }>([
          { $match: match },
          { $group: { _id: null, amount: { $sum: field }, count: { $sum: 1 } } },
        ])
        .exec();
      return { amount: row?.amount ?? 0, count: row?.count ?? 0 };
    };
    const [wallets, shopBalances, pendingWithdrawals, onlinePayments] = await Promise.all([
      sumOf(this.accountModel as never, { walletBalance: { $gt: 0 } }, '$walletBalance'),
      sumOf(this.shopModel as never, { payoutBalance: { $gt: 0 } }, '$payoutBalance'),
      sumOf(this.withdrawalModel as never, { status: 'pending' }, '$netAmount'),
      sumOf(this.paymentModel as never, { status: 'paid' }, '$amount'),
    ]);

    const amountOf = (type: TransactionType) => byType.find((row) => row._id === type)?.amount ?? 0;
    const interestRow = byType.find((row) => row._id === TransactionType.INTEREST);
    const credit = { blocked: 0, off: 0, on: 0, totalLimit: 0, totalUsed: await this.creditUsedByAccounts() };
    for (const row of creditRows) {
      credit[row._id] = row.count;
      credit.totalLimit += row.limit;
    }
    const topNames = await this.shopNames(topShops.map((row) => row._id));
    const scores = await this.scores.distribution();

    return {
      scores,
      counts: { customers, customersSuspended, khatas, shops, shopsSuspended, transactions },
      credit,
      daily,
      money: {
        advances: balances[0]?.advances ?? 0,
        interestCharged: amountOf(TransactionType.INTEREST) + (debtInterest[0]?.amount ?? 0),
        kaapyDebt: { amount: openDebts[0]?.amount ?? 0, count: openDebts[0]?.count ?? 0 },
        kaapyInterest: (interestRow?.kaapyShare ?? 0) + (debtInterest[0]?.amount ?? 0),
        onlinePayments,
        outstanding: balances[0]?.outstanding ?? 0,
        pendingWithdrawals,
        shopBalances: shopBalances.amount,
        wallets: wallets.amount,
        pendingCashOuts: { amount: pendingCashOuts[0]?.amount ?? 0, count: pendingCashOuts[0]?.count ?? 0 },
        totalGave: amountOf(TransactionType.GAVE),
        totalGot: RECEIVED_TYPES.reduce((sum, type) => sum + amountOf(type), 0),
      },
      recent: await this.toTransactions(recent),
      topShops: topShops.map((row) => ({
        id: row._id.toString(),
        khatas: row.khatas,
        outstanding: row.outstanding,
        shopName: topNames.get(row._id.toString()) ?? '',
      })),
    };
  }

  /** What every customer-app user owes across their shops (khatas matched by phone). */
  private async creditUsedByAccounts(): Promise<number> {
    const phones = await this.accountModel.distinct('phone', { phone: { $type: 'string' } }).exec();
    if (phones.length === 0) return 0;
    const [row] = await this.customerModel
      .aggregate<{ used: number }>([
        { $match: { isArchived: false, phone: { $in: phones } } },
        { $group: { _id: null, used: { $sum: { $max: ['$balance', 0] } } } },
      ])
      .exec();
    return row?.used ?? 0;
  }

  /** Gave / got per IST day for the last 30 days, oldest first, with empty days filled in. */
  private async daily(match: QueryFilter<TransactionDocument>, now: Date): Promise<DayPoint[]> {
    const firstDay = istDay(new Date(now.getTime() - (CHART_DAYS - 1) * DAY_MS));
    const rows = await this.transactionModel
      .aggregate<{ _id: string; gave: number; got: number; entries: number }>([
        { $match: { ...match, createdAt: { $gte: istDayStart(firstDay) } } },
        {
          $group: {
            _id: { $dateToString: { date: '$createdAt', format: '%Y-%m-%d', timezone: IST } },
            entries: { $sum: 1 },
            gave: { $sum: { $cond: [{ $eq: ['$type', TransactionType.GAVE] }, '$amount', 0] } },
            got: { $sum: { $cond: [{ $in: ['$type', RECEIVED_TYPES] }, '$amount', 0] } },
          },
        },
      ])
      .exec();
    const byDay = new Map(rows.map((row) => [row._id, row]));
    const start = istDayStart(firstDay).getTime();
    return Array.from({ length: CHART_DAYS }, (_, index) => {
      const date = istDay(new Date(start + index * DAY_MS));
      const row = byDay.get(date);
      return { date, entries: row?.entries ?? 0, gave: row?.gave ?? 0, got: row?.got ?? 0 };
    });
  }

  // ---- Shops ------------------------------------------------------------------------------

  async shops(query: AdminShopQueryDto): Promise<Page<AdminShop>> {
    const { page, pageSize, skip } = pageOf(query);
    const filter: QueryFilter<ShopDocument> = {};
    if (query.status === 'suspended') filter.suspendedAt = { $ne: null };
    if (query.status === 'active') filter.suspendedAt = null;
    if (query.search) {
      const regex = searchRegex(query.search);
      filter.$or = [{ shopName: regex }, { fullName: regex }, { gmail: regex }, { phone: regex }];
    }
    const sort = query.sort ?? 'outstanding';

    if (sort === 'createdAt') {
      const [total, shops] = await Promise.all([
        this.shopModel.countDocuments(filter).exec(),
        this.shopModel.find(filter).sort({ createdAt: -1 }).skip(skip).limit(pageSize).exec(),
      ]);
      const stats = await this.shopStats(shops.map((shop) => shop._id));
      return { items: shops.map((shop) => this.toShop(shop, stats)), page, pageSize, total };
    }

    // Sorting by money needs every matching shop's numbers (fine at Kaapy's size).
    const shops = await this.shopModel.find(filter).exec();
    const stats = await this.shopStats(shops.map((shop) => shop._id));
    const items = shops
      .map((shop) => this.toShop(shop, stats))
      .sort((a, b) => b[sort] - a[sort] || b.createdAt.getTime() - a.createdAt.getTime());
    return { items: items.slice(skip, skip + pageSize), page, pageSize, total: items.length };
  }

  async shop(id: string) {
    const shop = await this.findShop(id);
    const [stats, khatas, transactions, cashOuts, daily, withdrawals] = await Promise.all([
      this.shopStats([shop._id]),
      this.customerModel.find({ isArchived: false, shopId: shop._id }).sort({ balance: -1 }).limit(500).exec(),
      this.transactionModel.find({ shopId: shop._id }).sort({ createdAt: -1 }).limit(50).exec(),
      this.cashOutModel.find({ shopId: shop._id }).sort({ createdAt: -1 }).limit(100).exec(),
      this.daily({ shopId: shop._id }, new Date()),
      this.withdrawals.adminForShop(shop._id),
    ]);
    return {
      // Full bank details (account number decrypted) for staff sending withdrawals.
      bank: this.withdrawals.adminBank(shop.bankDetails),
      withdrawals,
      cashOuts: cashOuts.map((item) => ({
        amount: item.amount,
        createdAt: item.createdAt,
        customerId: item.customerId.toString(),
        customerName: item.customerName,
        feesDeducted: item.feesDeducted,
        id: item.id as string,
        netAmount: item.netAmount,
        paidAt: item.paidAt ?? null,
        payBy: item.payBy,
        paymentReference: item.paymentReference ?? null,
        ref: item.ref ?? null,
        shopId: shop.id as string,
        shopName: shop.shopName,
        status: item.status,
        upiId: item.upiId,
      })),
      daily,
      khatas: khatas.map((khata) => ({
        balance: khata.balance,
        id: khata.id as string,
        lastEntryAt: khata.lastEntryAt,
        name: khata.name,
        phone: khata.phone,
      })),
      shop: this.toShop(shop, stats),
      transactions: await this.toTransactions(transactions),
    };
  }

  /** Logs the shop out on every device; it can't log in (or add entries) until unsuspended. */
  async suspendShop(id: string, reason: string): Promise<AdminShop> {
    const shop = await this.findShop(id);
    shop.suspendedAt = new Date();
    shop.suspendReason = reason;
    await shop.save();
    await this.sessions.revokeAll(shop.id as string);
    return this.toShop(shop, await this.shopStats([shop._id]));
  }

  async unsuspendShop(id: string): Promise<AdminShop> {
    const shop = await this.findShop(id);
    shop.suspendedAt = null;
    shop.suspendReason = null;
    await shop.save();
    return this.toShop(shop, await this.shopStats([shop._id]));
  }

  private async findShop(id: string): Promise<ShopDocument> {
    const shop = isValidObjectId(id) ? await this.shopModel.findById(id).exec() : null;
    if (!shop) throw new NotFoundException('Shop not found');
    return shop;
  }

  private async shopStats(ids: Types.ObjectId[]): Promise<Map<string, ShopStats>> {
    if (ids.length === 0) return new Map();
    const [balances, totals] = await Promise.all([
      this.customerModel
        .aggregate<{ _id: Types.ObjectId; khatas: number; outstanding: number; advances: number; lastEntryAt: Date | null }>([
          { $match: { isArchived: false, shopId: { $in: ids } } },
          {
            $group: {
              _id: '$shopId',
              advances: { $sum: { $max: [{ $multiply: ['$balance', -1] }, 0] } },
              khatas: { $sum: 1 },
              lastEntryAt: { $max: '$lastEntryAt' },
              outstanding: { $sum: { $max: ['$balance', 0] } },
            },
          },
        ])
        .exec(),
      this.transactionModel
        .aggregate<{ _id: Types.ObjectId; gave: number; got: number }>([
          { $match: { shopId: { $in: ids }, type: { $in: [TransactionType.GAVE, ...RECEIVED_TYPES] } } },
          {
            $group: {
              _id: '$shopId',
              gave: { $sum: { $cond: [{ $eq: ['$type', TransactionType.GAVE] }, '$amount', 0] } },
              got: { $sum: { $cond: [{ $in: ['$type', RECEIVED_TYPES] }, '$amount', 0] } },
            },
          },
        ])
        .exec(),
    ]);
    const stats = new Map<string, ShopStats>();
    for (const row of balances) {
      stats.set(row._id.toString(), {
        ...EMPTY_STATS,
        advances: row.advances,
        khatas: row.khatas,
        lastEntryAt: row.lastEntryAt ?? null,
        outstanding: row.outstanding,
      });
    }
    for (const row of totals) {
      const key = row._id.toString();
      stats.set(key, { ...(stats.get(key) ?? EMPTY_STATS), totalGave: row.gave, totalGot: row.got });
    }
    return stats;
  }

  private toShop(shop: ShopDocument, stats: Map<string, ShopStats>): AdminShop {
    return {
      ...(stats.get(shop.id as string) ?? EMPTY_STATS),
      city: shop.addressDetails?.city ?? null,
      createdAt: (shop as unknown as { createdAt: Date }).createdAt,
      gmail: shop.gmail,
      id: shop.id as string,
      ownerName: shop.fullName,
      payoutBalance: shop.payoutBalance ?? 0,
      payoutUpiId: shop.payoutUpiId ?? null,
      phone: shop.phone || null,
      shopName: shop.shopName,
      suspendedAt: shop.suspendedAt ?? null,
      suspendReason: shop.suspendReason ?? null,
    };
  }

  // ---- Customers (customer-app accounts) --------------------------------------------------------

  async customers(query: AdminCustomerQueryDto): Promise<Page<AdminCustomer>> {
    const { page, pageSize, skip } = pageOf(query);
    const and: QueryFilter<CustomerAccountDocument>[] = [];
    switch (query.status) {
      case 'suspended':
        and.push({ suspendedAt: { $ne: null } });
        break;
      case 'blocked':
        and.push({ $or: [{ creditBlockedAt: { $ne: null } }, { suspendedAt: { $ne: null } }] });
        break;
      case 'on':
        and.push({ creditBlockedAt: null, creditTermsAcceptedAt: { $ne: null }, suspendedAt: null });
        break;
      case 'off':
        and.push({ creditBlockedAt: null, creditTermsAcceptedAt: null, suspendedAt: null });
        break;
    }
    if (query.search) {
      const regex = searchRegex(query.search);
      and.push({ $or: [{ email: regex }, { name: regex }, { phone: regex }] });
    }
    if (query.band) {
      const [min, max] = BAND_RANGES[query.band];
      const inBand: QueryFilter<CustomerAccountDocument> = { score: { $gte: min, $lte: max } };
      // Accounts from before the score existed count as the starting score.
      and.push(SCORE_START >= min && SCORE_START <= max ? { $or: [inBand, { score: { $exists: false } }] } : inBand);
    }
    const filter = and.length > 0 ? { $and: and } : {};
    const sort: Record<string, 1 | -1> =
      query.sort === 'score_asc'
        ? { score: 1, createdAt: -1 }
        : query.sort === 'score_desc'
          ? { score: -1, createdAt: -1 }
          : { createdAt: -1 };
    const [total, accounts] = await Promise.all([
      this.accountModel.countDocuments(filter).exec(),
      this.accountModel.find(filter).sort(sort).skip(skip).limit(pageSize).exec(),
    ]);
    return { items: await this.toCustomers(accounts), page, pageSize, total };
  }

  async customer(id: string) {
    const account = await this.findAccount(id);
    const [[customer], khatas, debts] = await Promise.all([
      this.toCustomers([account]),
      account.phone
        ? this.customerModel.find({ isArchived: false, phone: account.phone }).sort({ balance: -1 }).exec()
        : Promise.resolve([]),
      this.debtModel.find({ accountId: account._id }).sort({ createdAt: -1 }).exec(),
    ]);
    const payments = await this.paymentModel.find({ accountId: account._id }).sort({ createdAt: -1 }).limit(50).exec();
    const shopNames = await this.shopNames([...khatas.map((khata) => khata.shopId), ...debts.map((debt) => debt.shopId)]);
    const transactions = khatas.length
      ? await this.transactionModel
          .find({ customerId: { $in: khatas.map((khata) => khata._id) } })
          .sort({ createdAt: -1 })
          .limit(50)
          .exec()
      : [];
    const [score, cycles] = await Promise.all([
      this.scores.view(account.id as string, { events: 200, statements: 24 }),
      this.cycles.adminCycles(account._id),
    ]);
    return {
      customer,
      score,
      cycles,
      payments: payments.map((payment) => this.payments.toView(payment)),
      debts: debts.map((debt) => ({
        accountId: account.id as string,
        createdAt: debt.createdAt,
        customerEmail: account.email,
        customerName: account.name ?? null,
        id: debt.id as string,
        outstanding: debt.outstanding,
        principal: debt.principal,
        shopName: shopNames.get(debt.shopId.toString()) ?? '',
        status: debt.status,
      })),
      khatas: khatas.map((khata) => ({
        balance: khata.balance,
        id: khata.id as string,
        lastEntryAt: khata.lastEntryAt,
        name: khata.name,
        shopId: khata.shopId.toString(),
        shopName: shopNames.get(khata.shopId.toString()) ?? '',
      })),
      transactions: await this.toTransactions(transactions),
    };
  }

  async setCreditLimit(id: string, limit: number): Promise<AdminCustomer> {
    const account = await this.findAccount(id);
    const before = creditLimitOf(account);
    account.creditLimit = limit;
    await account.save();
    // Recorded in their limit history; automatic rules continue from this limit.
    await this.cycles.recordAdminChange(account._id, before, limit, account.score ?? SCORE_START);
    return (await this.toCustomers([account]))[0];
  }

  /** Logs the customer out everywhere; no login and no Kaapy credit until unsuspended. */
  async suspendCustomer(id: string, reason: string): Promise<AdminCustomer> {
    const account = await this.findAccount(id);
    account.suspendedAt = new Date();
    account.suspendReason = reason;
    await account.save();
    await this.sessions.revokeAll(account.id as string);
    return (await this.toCustomers([account]))[0];
  }

  async unsuspendCustomer(id: string): Promise<AdminCustomer> {
    const account = await this.findAccount(id);
    account.suspendedAt = null;
    account.suspendReason = null;
    await account.save();
    return (await this.toCustomers([account]))[0];
  }

  private async findAccount(id: string): Promise<CustomerAccountDocument> {
    const account = isValidObjectId(id) ? await this.accountModel.findById(id).exec() : null;
    if (!account) throw new NotFoundException('Customer not found');
    return account;
  }

  private async toCustomers(accounts: CustomerAccountDocument[]): Promise<AdminCustomer[]> {
    const phones = accounts.map((account) => account.phone).filter((phone): phone is string => Boolean(phone));
    const [khataRows, debtRows] = await Promise.all([
      phones.length
        ? this.customerModel
            .aggregate<{ _id: string; khatas: number; used: number }>([
              { $match: { isArchived: false, phone: { $in: phones } } },
              { $group: { _id: '$phone', khatas: { $sum: 1 }, used: { $sum: { $max: ['$balance', 0] } } } },
            ])
            .exec()
        : Promise.resolve([]),
      this.debtModel
        .aggregate<{ _id: Types.ObjectId; amount: number }>([
          { $match: { accountId: { $in: accounts.map((account) => account._id) }, status: 'open' } },
          { $group: { _id: '$accountId', amount: { $sum: '$outstanding' } } },
        ])
        .exec(),
    ]);
    const byPhone = new Map(khataRows.map((row) => [row._id, row]));
    const debtBy = new Map(debtRows.map((row) => [row._id.toString(), row.amount]));
    return accounts.map((account) => {
      const row = account.phone ? byPhone.get(account.phone) : undefined;
      return {
        createdAt: (account as unknown as { createdAt: Date }).createdAt,
        credit: creditOf(account, row?.used ?? 0),
        creditTermsAcceptedAt: account.creditTermsAcceptedAt ?? null,
        email: account.email,
        id: account.id as string,
        kaapyDebt: debtBy.get(account.id as string) ?? 0,
        khatas: row?.khatas ?? 0,
        name: account.name ?? null,
        phone: account.phone ?? null,
        suspendedAt: account.suspendedAt ?? null,
        suspendReason: account.suspendReason ?? null,
        wallet: account.walletBalance ?? 0,
        score: account.score ?? SCORE_START,
        scoreBand: bandOf(account.score ?? SCORE_START),
        overdue: Boolean(account.scoreOverdue),
      };
    });
  }

  // ---- Online payments ----------------------------------------------------------------------

  async paymentList(query: AdminPaymentQueryDto) {
    const { page, pageSize, skip } = pageOf(query, 25);
    const filter: QueryFilter<PaymentDocument> = {};
    if (query.status) filter.status = query.status;
    if (query.search) {
      const regex = searchRegex(query.search);
      const matches = await this.accountModel
        .find({ $or: [{ email: regex }, { name: regex }, { phone: regex }] })
        .select('_id')
        .limit(2000)
        .lean()
        .exec();
      filter.$or = [
        { accountId: { $in: matches.map((account) => account._id) } },
        { razorpayPaymentId: query.search },
        { razorpayOrderId: query.search },
        ...(normalizeRef(query.search) ? [{ ref: normalizeRef(query.search)! }] : []),
      ];
    }
    const [total, rows] = await Promise.all([
      this.paymentModel.countDocuments(filter).exec(),
      this.paymentModel.find(filter).sort({ createdAt: -1 }).skip(skip).limit(pageSize).exec(),
    ]);
    const accounts = await this.accountModel
      .find({ _id: { $in: rows.map((row) => row.accountId) } })
      .select('email name')
      .lean()
      .exec();
    const accountBy = new Map(accounts.map((account) => [account._id.toString(), account]));
    return {
      items: rows.map((row) => {
        const account = accountBy.get(row.accountId.toString());
        return {
          ...this.payments.toView(row),
          accountId: row.accountId.toString(),
          customerEmail: account?.email ?? '',
          customerName: account?.name ?? null,
          razorpayPaymentId: row.razorpayPaymentId ?? null,
        };
      }),
      page,
      pageSize,
      total,
    };
  }

  // ---- Transactions -------------------------------------------------------------------------

  async transactions(query: AdminTransactionQueryDto): Promise<Page<AdminTransaction> & { totals: { gave: number; got: number } }> {
    const { page, pageSize, skip } = pageOf(query, 25);
    const match: QueryFilter<TransactionDocument> = {};
    if (query.type) match.type = query.type;
    if (query.shopId) match.shopId = new Types.ObjectId(query.shopId);
    if (query.from || query.to) {
      match.createdAt = {};
      if (query.from) match.createdAt.$gte = istDayStart(query.from);
      if (query.to) match.createdAt.$lt = new Date(istDayStart(query.to).getTime() + DAY_MS);
    }
    if (query.search) {
      const regex = searchRegex(query.search);
      const khatas = await this.customerModel
        .find({ $or: [{ name: regex }, { phone: regex }] })
        .select('_id')
        .limit(2000)
        .lean()
        .exec();
      const byKhata: QueryFilter<TransactionDocument> = { customerId: { $in: khatas.map((khata) => khata._id) } };
      // A ref (any case, dashes/spaces optional): that entry, or the entries an online payment or cash-out with that ref made.
      const ref = normalizeRef(query.search);
      if (ref) {
        const [payment, cashOut] = await Promise.all([
          this.paymentModel.findOne({ ref }).select('_id').lean().exec(),
          this.cashOutModel.findOne({ ref }).select('_id').lean().exec(),
        ]);
        match.$or = [
          byKhata,
          { ref },
          ...(payment ? [{ paymentId: payment._id }] : []),
          ...(cashOut ? [{ cashOutId: cashOut._id }] : []),
        ];
      } else {
        Object.assign(match, byKhata);
      }
    }
    const totalsPipeline: PipelineStage[] = [
      { $match: match },
      {
        $group: {
          _id: null,
          count: { $sum: 1 },
          gave: { $sum: { $cond: [{ $eq: ['$type', TransactionType.GAVE] }, '$amount', 0] } },
          got: { $sum: { $cond: [{ $in: ['$type', RECEIVED_TYPES] }, '$amount', 0] } },
        },
      },
    ];
    const [rows, [totals]] = await Promise.all([
      this.transactionModel.find(match).sort({ createdAt: -1, _id: -1 }).skip(skip).limit(pageSize).exec(),
      this.transactionModel.aggregate<{ count: number; gave: number; got: number }>(totalsPipeline).exec(),
    ]);
    return {
      items: await this.toTransactions(rows),
      page,
      pageSize,
      total: totals?.count ?? 0,
      totals: { gave: totals?.gave ?? 0, got: totals?.got ?? 0 },
    };
  }

  private async toTransactions(rows: TransactionDocument[]): Promise<AdminTransaction[]> {
    if (rows.length === 0) return [];
    const [shopNames, khatas] = await Promise.all([
      this.shopNames(rows.map((row) => row.shopId)),
      this.customerModel
        .find({ _id: { $in: rows.map((row) => row.customerId) } })
        .select('name phone')
        .lean()
        .exec(),
    ]);
    const khataBy = new Map(khatas.map((khata) => [khata._id.toString(), khata]));
    return rows.map((row) => {
      const khata = khataBy.get(row.customerId.toString());
      return {
        amount: row.amount,
        balanceAfter: row.balanceAfter,
        createdAt: row.createdAt,
        customerId: row.customerId.toString(),
        customerName: khata?.name ?? '',
        customerPhone: khata?.phone ?? '',
        id: row.id as string,
        note: row.note ?? null,
        ref: row.ref ?? null,
        shopId: row.shopId.toString(),
        shopName: shopNames.get(row.shopId.toString()) ?? '',
        type: row.type,
      };
    });
  }

  private async shopNames(ids: Types.ObjectId[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const shops = await this.shopModel.find({ _id: { $in: ids } }).select('shopName').lean().exec();
    return new Map(shops.map((shop) => [shop._id.toString(), shop.shopName]));
  }
}
