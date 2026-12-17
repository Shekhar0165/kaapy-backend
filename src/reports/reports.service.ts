import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types, type QueryFilter } from 'mongoose';
import { ensureDueWithinBalance, SHOP_DUE, summarizeCustomerBalances } from '../customer/customer-summary.js';
import { Customer, CustomerDocument } from '../customer/schemas/customer.schema.js';
import {
  HIDDEN_FROM_SHOP,
  Transaction,
  TransactionDocument,
  TransactionType,
} from '../transaction/schemas/transaction.schema.js';
import { BalanceReportDto } from './dto/balance-report.dto.js';
import { istPeriodStart, type ReportPeriod } from './ist-period.js';

const TOP_DEBTORS = 5;
/** What the Balance report counts as received. */
const SHOP_RECEIVED_TYPES = [TransactionType.GOT, TransactionType.WALLET_PAID];
const RECENT_ENTRIES = 10;

@Injectable()
export class ReportsService {
  constructor(
    @InjectModel(Transaction.name) private readonly transactionModel: Model<TransactionDocument>,
    @InjectModel(Customer.name) private readonly customerModel: Model<CustomerDocument>,
  ) {}

  /** Every query below is filtered by this shop's id. Not cached. */
  async balance(shopId: string, period: ReportPeriod, now: Date = new Date()): Promise<BalanceReportDto> {
    const shop = new Types.ObjectId(shopId);
    const periodStart = istPeriodStart(period, now);
    await ensureDueWithinBalance(this.customerModel, shop);

    const [summary, flows, topDebtors, recent] = await Promise.all([
      // Same function as the customers list summary.
      summarizeCustomerBalances(this.customerModel, shop),
      this.flows(shop, periodStart, now),
      this.topDebtors(shop),
      this.recent(shop),
    ]);

    return {
      period,
      periodStart,
      periodEnd: now,
      generatedAt: now,
      ...summary,
      ...flows,
      topDebtors,
      recent,
    };
  }

  /**
   * Given/received in the period. Archived customers' past entries still count.
   * Uses the (shopId, createdAt) index.
   */
  private async flows(shop: Types.ObjectId, start: Date | null, end: Date) {
    const match: QueryFilter<TransactionDocument> = {
      shopId: shop,
      createdAt: start ? { $gte: start, $lte: end } : { $lte: end },
    };
    const rows = await this.transactionModel
      .aggregate<{ _id: TransactionType; total: number; count: number }>([
        { $match: match },
        { $group: { _id: '$type', total: { $sum: '$amount' }, count: { $sum: 1 } } },
      ])
      .exec();
    const of = (type: TransactionType) => rows.find((row) => row._id === type);
    // Received: cash the shop took, plus what customers' Kaapy wallets paid it (online payments are not shown to shops).
    const received = SHOP_RECEIVED_TYPES.map(of);
    return {
      given: of(TransactionType.GAVE)?.total ?? 0,
      givenCount: of(TransactionType.GAVE)?.count ?? 0,
      received: received.reduce((sum, row) => sum + (row?.total ?? 0), 0),
      receivedCount: received.reduce((sum, row) => sum + (row?.count ?? 0), 0),
    };
  }

  /** Who owes the shop itself the most (Kaapy-paid parts left out), desc, ties by name. */
  private async topDebtors(shop: Types.ObjectId) {
    const docs = await this.customerModel
      .aggregate<{ _id: Types.ObjectId; name: string; dueToShop: number }>([
        { $match: { shopId: shop, isArchived: false, $or: [{ balance: { $gt: 0 } }, { walletUnsettled: { $gt: 0 } }] } },
        { $project: { name: 1, dueToShop: SHOP_DUE } },
        { $match: { dueToShop: { $gt: 0 } } },
        { $sort: { dueToShop: -1, name: 1 } },
        { $limit: TOP_DEBTORS },
      ])
      .exec();
    return docs.map((doc) => ({ balance: doc.dueToShop, customerId: doc._id.toString(), name: doc.name }));
  }

  /** The shop's last entries, any period. Uses (shopId, createdAt desc, _id desc). */
  private async recent(shop: Types.ObjectId) {
    const entries = await this.transactionModel
      .find({ shopId: shop, type: HIDDEN_FROM_SHOP })
      .sort({ createdAt: -1, _id: -1 })
      .limit(RECENT_ENTRIES)
      .select('customerId type amount createdAt ref')
      .lean()
      .exec();

    // Names, archived customers included (their entries still show).
    const ids = [...new Set(entries.map((entry) => entry.customerId.toString()))];
    const customers = await this.customerModel
      .find({ shopId: shop, _id: { $in: ids.map((id) => new Types.ObjectId(id)) } })
      .select('name')
      .lean()
      .exec();
    const names = new Map(customers.map((customer) => [customer._id.toString(), customer.name]));

    return entries.map((entry) => ({
      amount: entry.amount,
      createdAt: entry.createdAt,
      customerId: entry.customerId.toString(),
      customerName: names.get(entry.customerId.toString()) ?? '',
      id: entry._id.toString(),
      ref: entry.ref ?? null,
      type: entry.type,
    }));
  }
}
