import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { isValidObjectId, Model, type QueryFilter, Types } from 'mongoose';
import { normalizeRef } from '../common/ref.js';
import { complaintTargets } from '../complaints/complaint-rules.js';
import { Complaint, ComplaintDocument, OPEN_STATUSES } from '../complaints/schemas/complaint.schema.js';
import { CashOut, CashOutDocument } from '../credit/schemas/cash-out.schema.js';
import { CustomerAccount, CustomerAccountDocument } from '../customer-app/schemas/customer-account.schema.js';
import { Customer, CustomerDocument } from '../customer/schemas/customer.schema.js';
import { Payment, PaymentDocument } from '../payments/schemas/payment.schema.js';
import { Withdrawal, WithdrawalDocument } from '../payments/schemas/withdrawal.schema.js';
import { settingsOf, Shop, ShopDocument } from '../shop/schemas/shop.schema.js';
import { Transaction, TransactionDocument, TransactionType } from '../transaction/schemas/transaction.schema.js';

export type RecordSource = 'entry' | 'payment' | 'withdrawal' | 'cash_out';

/** Who is asking: a shop sees its own records, a customer theirs, Kaapy staff everything. */
export type RecordViewer = { kind: 'shop'; shopId: string } | { kind: 'customer'; accountId: string } | { kind: 'admin' };

export type RelatedRecord = { ref: string | null; source: RecordSource; type?: TransactionType; amount: number };

/** One record's details. Amounts in paise; fields that don't apply are left out. */
export type RecordDetails = {
  ref: string;
  source: RecordSource;
  /** Entries: the entry type. */
  type?: TransactionType;
  amount: number;
  /** Entries, withdrawals, cash-outs: when it was saved; payments: when paid (else created). */
  at: Date;
  /** Payments, withdrawals, cash-outs. */
  status?: string;
  /** Entries (customers: only when the shop shares notes). */
  note?: string | null;
  shop?: { id: string; name: string };
  /** Shop and admin: the khata (id, name the shop saved). Customer: their khata id and their own name. */
  customer?: { id: string; name: string };
  /** Entries: the khata balance right after it (positive: the customer owes the shop). */
  balanceAfter?: number;
  /** Entries: Kaapy money that moved with it (only what happened). */
  moneyMoved?: { kaapyPaidShop?: number; walletPaid?: number; cashBackFromShopWallet?: number; toCustomerWallet?: number };
  /** Records saved together with this one or created by it (the wallet part of a "gave", a payment's khata entries…). */
  related?: RelatedRecord[];
  /** Entries, shop and admin only: how the customer was told. */
  notification?: { status: string };
  /** Interest entries. */
  interestPeriod?: string;
  shopShare?: number;
  kaapyShare?: number;
  /** Payments: how it was split. */
  allocation?: { kaapyDebt: number; shops: { khataId: string; shopId: string; shopName: string; amount: number }[]; wallet: number } | null;
  /** Withdrawals. */
  bank?: { bankName: string; accountNumberLast4: string };
  failureReason?: string | null;
  /** Payments, withdrawals, cash-outs. */
  paidAt?: Date | null;
  /** Withdrawals, cash-outs. */
  netAmount?: number;
  feesDeducted?: number;
  payBy?: Date;
  paymentReference?: string | null;
  /** Admin only: ids to link to. */
  shopId?: string;
  customerId?: string;
  accountId?: string;
  razorpayOrderId?: string;
  razorpayPaymentId?: string | null;
  /** Shop and customer: this viewer's complaints about the record (shop: also those customers sent to it), newest first. */
  complaints?: RecordComplaint[];
  /** Shop and customer: where the viewer can send a new complaint (false while one is still open there). */
  canComplain?: { shop: boolean; kaapy: boolean };
};

export type RecordComplaint = { ref: string; sentTo: 'shop' | 'kaapy'; status: string; raisedBy: 'customer' | 'shop' };

type Found =
  | { source: 'entry'; doc: Transaction & { _id: Types.ObjectId } }
  | { source: 'payment'; doc: Payment & { _id: Types.ObjectId } }
  | { source: 'withdrawal'; doc: Withdrawal & { _id: Types.ObjectId } }
  | { source: 'cash_out'; doc: CashOut & { _id: Types.ObjectId } };

/** The stem the server derives linked entries' clientRequestIds from (see TransactionService.create). */
const LINK_PREFIXES = ['wallet:', 'to-wallet:'];

function stemOf(clientRequestId: string): string {
  for (const prefix of LINK_PREFIXES) if (clientRequestId.startsWith(prefix)) return clientRequestId.slice(prefix.length);
  return clientRequestId;
}

/**
 * Details of one record by its ref (KP-XXXX-XXXX / WD-XXXX-XXXX), for the
 * History detail screens and the admin panel. Anything the viewer may not
 * see is a 404, exactly like a ref that doesn't exist.
 */
@Injectable()
export class RecordDetailsService {
  constructor(
    @InjectModel(Transaction.name) private readonly transactionModel: Model<TransactionDocument>,
    @InjectModel(Customer.name) private readonly customerModel: Model<CustomerDocument>,
    @InjectModel(Shop.name) private readonly shopModel: Model<ShopDocument>,
    @InjectModel(Withdrawal.name) private readonly withdrawalModel: Model<WithdrawalDocument>,
    @InjectModel(CashOut.name) private readonly cashOutModel: Model<CashOutDocument>,
    @InjectModel(Payment.name) private readonly paymentModel: Model<PaymentDocument>,
    @InjectModel(CustomerAccount.name) private readonly accountModel: Model<CustomerAccountDocument>,
    @InjectModel(Complaint.name) private readonly complaintModel: Model<ComplaintDocument>,
  ) {}

  /** The record with this ref (any spelling normalizeRef accepts), in whichever collection holds it. */
  async find(rawRef: string): Promise<Found | null> {
    const ref = normalizeRef(rawRef);
    if (!ref || ref.startsWith('CP-')) return null;
    if (ref.startsWith('WD-')) {
      const withdrawal = await this.withdrawalModel.findOne({ ref }).lean().exec();
      return withdrawal ? { doc: withdrawal, source: 'withdrawal' } : null;
    }
    const [entry, payment, cashOut] = await Promise.all([
      this.transactionModel.findOne({ ref }).lean().exec(),
      this.paymentModel.findOne({ ref }).lean().exec(),
      this.cashOutModel.findOne({ ref }).lean().exec(),
    ]);
    if (entry) return { doc: entry, source: 'entry' };
    if (payment) return { doc: payment, source: 'payment' };
    if (cashOut) return { doc: cashOut, source: 'cash_out' };
    return null;
  }

  /**
   * The record as this viewer sees it; for a shop or a customer also their
   * complaints about it and where they can still complain.
   */
  async details(rawRef: string, viewer: RecordViewer): Promise<RecordDetails> {
    const details = await this.lookup(rawRef, viewer);
    if (viewer.kind === 'admin') return details;
    const filter: QueryFilter<ComplaintDocument> =
      viewer.kind === 'customer'
        ? { accountId: new Types.ObjectId(viewer.accountId), raisedBy: 'customer', recordRef: details.ref }
        : {
            $or: [{ raisedBy: 'shop' }, { raisedBy: 'customer', sentTo: 'shop' }],
            recordRef: details.ref,
            shopId: new Types.ObjectId(viewer.shopId),
          };
    const complaints = await this.complaintModel
      .find(filter)
      .select('ref sentTo status raisedBy')
      .sort({ createdAt: -1, _id: -1 })
      .lean()
      .exec();
    const party = viewer.kind;
    const targets = complaintTargets(party, details);
    const openTo = (sentTo: 'shop' | 'kaapy') =>
      complaints.some((item) => item.raisedBy === party && item.sentTo === sentTo && OPEN_STATUSES.includes(item.status));
    details.complaints = complaints.map((item) => ({ raisedBy: item.raisedBy, ref: item.ref ?? '', sentTo: item.sentTo, status: item.status }));
    details.canComplain = { kaapy: targets.kaapy && !openTo('kaapy'), shop: targets.shop && !openTo('shop') };
    return details;
  }

  /** The record as this viewer sees it (404 when they can't), without complaint info. */
  async lookup(rawRef: string, viewer: RecordViewer): Promise<RecordDetails> {
    const notFound = () => new NotFoundException('Record not found');
    const found = await this.find(rawRef);
    if (!found) throw notFound();

    switch (viewer.kind) {
      case 'shop': {
        if (!isValidObjectId(viewer.shopId)) throw notFound();
        const shopId = new Types.ObjectId(viewer.shopId);
        // A customer's online payment is never shown to the shop (as in its History and ledger).
        if (found.source === 'payment') throw notFound();
        if (!found.doc.shopId.equals(shopId)) throw notFound();
        if (found.source === 'entry' && found.doc.type === TransactionType.PAID_ONLINE) throw notFound();
        break;
      }
      case 'customer': {
        const account = isValidObjectId(viewer.accountId)
          ? await this.accountModel.findById(viewer.accountId).select('phone name').lean().exec()
          : null;
        if (!account) throw notFound();
        if (found.source === 'payment') {
          if (!found.doc.accountId.equals(account._id)) throw notFound();
          return this.payment(found.doc, viewer, account.name ?? null);
        }
        if (found.source !== 'entry' || !account.phone) throw notFound();
        // Only entries on a khata saved under their own phone number.
        const khata = await this.customerModel.findOne({ _id: found.doc.customerId, phone: account.phone }).select('_id').lean().exec();
        if (!khata) throw notFound();
        return this.entry(found.doc, viewer, account.name ?? null);
      }
      case 'admin':
        break;
    }
    switch (found.source) {
      case 'entry':
        return this.entry(found.doc, viewer);
      case 'payment':
        return this.payment(found.doc, viewer);
      case 'withdrawal':
        return this.withdrawal(found.doc, viewer);
      case 'cash_out':
        return this.cashOut(found.doc, viewer);
    }
  }

  private async entry(doc: Transaction & { _id: Types.ObjectId }, viewer: RecordViewer, accountName?: string | null): Promise<RecordDetails> {
    const isCustomer = viewer.kind === 'customer';
    const [shop, khata, linked] = await Promise.all([
      this.shopModel.findById(doc.shopId).select('shopName settings').lean().exec(),
      this.customerModel.findById(doc.customerId).select('name phone').lean().exec(),
      this.transactionModel
        .find({
          _id: { $ne: doc._id },
          clientRequestId: { $in: [stemOf(doc.clientRequestId), ...LINK_PREFIXES.map((prefix) => prefix + stemOf(doc.clientRequestId))] },
          shopId: doc.shopId,
        })
        .select('ref type amount createdAt')
        .sort({ createdAt: 1, _id: 1 })
        .lean()
        .exec(),
    ]);
    const related: RelatedRecord[] = linked.map((item) => ({ amount: item.amount, ref: item.ref ?? null, source: 'entry', type: item.type }));
    // The record that created this entry: a cash-out (shop, admin) or an online payment (customer, admin).
    if (doc.cashOutId && !isCustomer) {
      const cashOut = await this.cashOutModel.findById(doc.cashOutId).select('ref amount').lean().exec();
      if (cashOut) related.push({ amount: cashOut.amount, ref: cashOut.ref ?? null, source: 'cash_out' });
    }
    if (doc.paymentId && viewer.kind !== 'shop') {
      const payment = await this.paymentModel.findById(doc.paymentId).select('ref amount').lean().exec();
      if (payment) related.push({ amount: payment.amount, ref: payment.ref ?? null, source: 'payment' });
    }

    const walletPaid =
      doc.type === TransactionType.WALLET_PAID
        ? doc.amount
        : linked.filter((item) => item.type === TransactionType.WALLET_PAID).reduce((sum, item) => sum + item.amount, 0);
    const toCustomerWallet =
      doc.type === TransactionType.TO_WALLET
        ? doc.amount
        : (doc.toWallet ?? linked.filter((item) => item.type === TransactionType.TO_WALLET).reduce((sum, item) => sum + item.amount, 0));
    const moneyMoved: NonNullable<RecordDetails['moneyMoved']> = {};
    if (doc.toShopWallet) moneyMoved.kaapyPaidShop = doc.toShopWallet;
    if (walletPaid > 0) moneyMoved.walletPaid = walletPaid;
    if (doc.fromShopWallet) moneyMoved.cashBackFromShopWallet = doc.fromShopWallet;
    if (toCustomerWallet > 0) moneyMoved.toCustomerWallet = toCustomerWallet;

    const showNote = !isCustomer || settingsOf(shop).includeNote;
    const details: RecordDetails = {
      amount: doc.amount,
      at: doc.createdAt,
      balanceAfter: doc.balanceAfter,
      customer: {
        id: doc.customerId.toString(),
        name: isCustomer ? (accountName ?? khata?.name ?? '') : (khata?.name ?? ''),
      },
      note: showNote ? (doc.note ?? null) : null,
      ref: doc.ref ?? '',
      shop: { id: doc.shopId.toString(), name: shop?.shopName ?? '' },
      source: 'entry',
      type: doc.type,
      ...(Object.keys(moneyMoved).length > 0 ? { moneyMoved } : {}),
      ...(related.length > 0 ? { related } : {}),
    };
    if (doc.type === TransactionType.INTEREST) {
      details.interestPeriod = doc.interestPeriod;
      if (!isCustomer) {
        details.shopShare = doc.shopShare;
        details.kaapyShare = doc.kaapyShare;
      }
    }
    if (!isCustomer) details.notification = { status: doc.notification?.status ?? 'unknown' };
    if (viewer.kind === 'admin') {
      details.shopId = doc.shopId.toString();
      details.customerId = doc.customerId.toString();
      const account = khata?.phone ? await this.accountModel.findOne({ phone: khata.phone }).select('_id').lean().exec() : null;
      if (account) details.accountId = account._id.toString();
    }
    return details;
  }

  private async payment(doc: Payment & { _id: Types.ObjectId }, viewer: RecordViewer, accountName?: string | null): Promise<RecordDetails> {
    const [entries, account] = await Promise.all([
      this.transactionModel.find({ paymentId: doc._id }).select('ref type amount').sort({ createdAt: 1, _id: 1 }).lean().exec(),
      accountName === undefined ? this.accountModel.findById(doc.accountId).select('name').lean().exec() : Promise.resolve(null),
    ]);
    const details: RecordDetails = {
      allocation: doc.allocation
        ? {
            kaapyDebt: doc.allocation.kaapyDebt,
            shops: doc.allocation.shops.map((share) => ({
              amount: share.amount,
              khataId: share.khataId.toString(),
              shopId: share.shopId.toString(),
              shopName: share.shopName,
            })),
            wallet: doc.allocation.wallet,
          }
        : null,
      amount: doc.amount,
      at: doc.paidAt ?? doc.createdAt,
      customer: { id: doc.accountId.toString(), name: (accountName === undefined ? account?.name : accountName) ?? '' },
      paidAt: doc.paidAt ?? null,
      ref: doc.ref ?? '',
      source: 'payment',
      status: doc.status,
      ...(entries.length > 0
        ? { related: entries.map((item) => ({ amount: item.amount, ref: item.ref ?? null, source: 'entry' as const, type: item.type })) }
        : {}),
    };
    if (viewer.kind === 'admin') {
      details.accountId = doc.accountId.toString();
      details.razorpayOrderId = doc.razorpayOrderId;
      details.razorpayPaymentId = doc.razorpayPaymentId ?? null;
    }
    return details;
  }

  private async withdrawal(doc: Withdrawal & { _id: Types.ObjectId }, viewer: RecordViewer): Promise<RecordDetails> {
    const shop = await this.shopModel.findById(doc.shopId).select('shopName').lean().exec();
    return {
      amount: doc.amount,
      at: doc.createdAt,
      bank: { accountNumberLast4: doc.bank.accountNumberLast4, bankName: doc.bank.bankName },
      failureReason: doc.failureReason ?? null,
      feesDeducted: doc.feesDeducted,
      netAmount: doc.netAmount,
      paidAt: doc.paidAt ?? null,
      payBy: doc.payBy,
      paymentReference: doc.paymentReference ?? null,
      ref: doc.ref ?? '',
      shop: { id: doc.shopId.toString(), name: shop?.shopName ?? '' },
      source: 'withdrawal',
      status: doc.status,
      ...(viewer.kind === 'admin' ? { shopId: doc.shopId.toString() } : {}),
    };
  }

  private async cashOut(doc: CashOut & { _id: Types.ObjectId }, viewer: RecordViewer): Promise<RecordDetails> {
    const [shop, entries] = await Promise.all([
      this.shopModel.findById(doc.shopId).select('shopName').lean().exec(),
      this.transactionModel.find({ cashOutId: doc._id }).select('ref type amount').lean().exec(),
    ]);
    return {
      amount: doc.amount,
      at: doc.createdAt,
      customer: { id: doc.customerId.toString(), name: doc.customerName },
      feesDeducted: doc.feesDeducted,
      netAmount: doc.netAmount,
      paidAt: doc.paidAt ?? null,
      payBy: doc.payBy,
      paymentReference: doc.paymentReference ?? null,
      ref: doc.ref ?? '',
      shop: { id: doc.shopId.toString(), name: shop?.shopName ?? '' },
      source: 'cash_out',
      status: doc.status,
      ...(entries.length > 0
        ? { related: entries.map((item) => ({ amount: item.amount, ref: item.ref ?? null, source: 'entry' as const, type: item.type })) }
        : {}),
      ...(viewer.kind === 'admin'
        ? { accountId: doc.accountId.toString(), customerId: doc.customerId.toString(), shopId: doc.shopId.toString() }
        : {}),
    };
  }
}
