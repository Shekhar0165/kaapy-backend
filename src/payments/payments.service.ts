import { keepShopDueAfterOnlinePayment } from '../customer/customer-summary.js';
import { HttpStatus, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { type Connection, isValidObjectId, Model, Types } from 'mongoose';
import { KaapyDebt, KaapyDebtDocument } from '../credit/schemas/kaapy-debt.schema.js';
import {
  CustomerAccount,
  CustomerAccountDocument,
} from '../customer-app/schemas/customer-account.schema.js';
import { Customer, CustomerDocument } from '../customer/schemas/customer.schema.js';
import { Shop, ShopDocument } from '../shop/schemas/shop.schema.js';
import { Transaction, TransactionDocument, TransactionType } from '../transaction/schemas/transaction.schema.js';
import {
  MAX_PAYMENT_PAISE,
  MIN_PAYMENT_PAISE,
  type PaymentOrderView,
  type PaymentSummaryView,
  type PaymentView,
} from './dto/payments.dto.js';
import { codedError } from './errors.js';
import { CreditCycleService } from '../score/credit-cycle.service.js';
import { RazorpayClient } from './razorpay.client.js';
import { Payment, PaymentAllocation, PaymentDocument } from './schemas/payment.schema.js';

/** Shop dues are paid oldest first: the khata whose last entry is oldest. */
const DUE_ORDER = { lastEntryAt: 1, _id: 1 } as const;

/**
 * Customers paying Kaapy online (Razorpay). A paid payment is split once, in
 * one MongoDB transaction: open Kaapy debts first, then shop dues oldest
 * first (each gets a paid_online entry and the money goes into the shop's
 * Kaapy balance), and what is left goes into the customer's Kaapy wallet.
 */
@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    @InjectModel(Payment.name) private readonly paymentModel: Model<PaymentDocument>,
    @InjectModel(CustomerAccount.name) private readonly accountModel: Model<CustomerAccountDocument>,
    @InjectModel(Customer.name) private readonly customerModel: Model<CustomerDocument>,
    @InjectModel(Shop.name) private readonly shopModel: Model<ShopDocument>,
    @InjectModel(Transaction.name) private readonly transactionModel: Model<TransactionDocument>,
    @InjectModel(KaapyDebt.name) private readonly debtModel: Model<KaapyDebtDocument>,
    @InjectConnection() private readonly connection: Connection,
    private readonly razorpay: RazorpayClient,
    private readonly cycles: CreditCycleService,
  ) {}

  async summary(accountId: string): Promise<PaymentSummaryView> {
    const account = await this.findAccount(accountId);
    const [debts, khatas] = await Promise.all([
      this.debtModel.find({ accountId: account._id, status: 'open' }).select('outstanding').lean().exec(),
      account.phone
        ? this.customerModel.find({ balance: { $gt: 0 }, isArchived: false, phone: account.phone }).sort(DUE_ORDER).lean().exec()
        : Promise.resolve([]),
    ]);
    const shopNames = await this.shopNames(khatas.map((khata) => khata.shopId));
    const kaapyDebt = debts.reduce((sum, debt) => sum + debt.outstanding, 0);
    const shops = khatas.map((khata) => ({
      balance: khata.balance,
      khataId: khata._id.toString(),
      shopId: khata.shopId.toString(),
      shopName: shopNames.get(khata.shopId.toString()) ?? '',
    }));
    return {
      due: { kaapyDebt, shops, total: kaapyDebt + shops.reduce((sum, shop) => sum + shop.balance, 0) },
      enabled: this.razorpay.isConfigured,
      maxAmount: MAX_PAYMENT_PAISE,
      minAmount: MIN_PAYMENT_PAISE,
      wallet: account.walletBalance ?? 0,
    };
  }

  async createOrder(accountId: string, amount: number): Promise<PaymentOrderView> {
    this.razorpay.assertConfigured();
    const account = await this.findAccount(accountId);
    if (account.suspendedAt) {
      throw codedError(HttpStatus.FORBIDDEN, 'account_suspended', 'This account has been suspended by Kaapy. Please contact Kaapy support.');
    }
    const paymentId = new Types.ObjectId();
    const order = await this.razorpay.createOrder(amount, paymentId.toString(), { accountId: account.id as string });
    await this.paymentModel.create({ _id: paymentId, accountId: account._id, amount, razorpayOrderId: order.id });
    return {
      amount,
      currency: 'INR',
      description: 'Pay your khata dues on Kaapy',
      keyId: this.razorpay.publicKeyId,
      name: 'Kaapy',
      orderId: order.id,
      paymentId: paymentId.toString(),
      prefill: { contact: account.phone ?? null, email: account.email },
    };
  }

  /** The app's checkout result: trusted only if Razorpay's signature checks out. */
  async verify(accountId: string, orderId: string, razorpayPaymentId: string, signature: string): Promise<PaymentView> {
    const payment = await this.paymentModel
      .findOne({ accountId: this.objectId(accountId), razorpayOrderId: orderId })
      .exec();
    if (!payment) throw new NotFoundException('Payment not found');
    if (!this.razorpay.isValidCheckoutSignature(orderId, razorpayPaymentId, signature)) {
      throw codedError(HttpStatus.BAD_REQUEST, 'invalid_signature', 'This payment could not be verified');
    }
    return this.toView(await this.apply(payment._id, razorpayPaymentId));
  }

  /**
   * Razorpay webhook (payment.captured / order.paid / payment.failed): applies
   * a payment even when the app never came back from the checkout.
   */
  async handleWebhook(rawBody: Buffer | undefined, signature: string | undefined): Promise<{ ok: true }> {
    if (!rawBody || !this.razorpay.isValidWebhook(rawBody, signature)) {
      throw codedError(HttpStatus.BAD_REQUEST, 'invalid_signature', 'Invalid webhook signature');
    }
    const event = JSON.parse(rawBody.toString('utf8')) as {
      event?: string;
      payload?: { payment?: { entity?: { id?: string; order_id?: string; amount?: number } } };
    };
    const entity = event.payload?.payment?.entity;
    if (!entity?.order_id || !entity.id) return { ok: true };
    const payment = await this.paymentModel.findOne({ razorpayOrderId: entity.order_id }).exec();
    if (!payment) return { ok: true }; // not one of ours
    if (event.event === 'payment.captured' || event.event === 'order.paid') {
      if (entity.amount !== undefined && entity.amount !== payment.amount) {
        this.logger.error(`Webhook amount ${entity.amount} differs from order ${payment.id} (${payment.amount})`);
        return { ok: true };
      }
      await this.apply(payment._id, entity.id);
    } else if (event.event === 'payment.failed') {
      await this.paymentModel.updateOne({ _id: payment._id, status: 'created' }, { $set: { status: 'failed' } }).exec();
    }
    return { ok: true };
  }

  async history(accountId: string): Promise<PaymentView[]> {
    const payments = await this.paymentModel
      .find({ accountId: this.objectId(accountId) })
      .sort({ createdAt: -1 })
      .limit(50)
      .exec();
    return payments.map((payment) => this.toView(payment));
  }

  /**
   * Marks the payment paid and splits it, exactly once: the status change
   * (created/failed → paid) is the first write of the transaction, so a second
   * verify or webhook finds nothing to change and just reads the result.
   */
  async apply(paymentId: Types.ObjectId, razorpayPaymentId: string): Promise<PaymentDocument> {
    let paidKhatasOf: string | null = null;
    await this.connection.transaction(async (session) => {
      const now = new Date();
      const payment = await this.paymentModel
        .findOneAndUpdate(
          { _id: paymentId, status: { $in: ['created', 'failed'] } },
          { $set: { paidAt: now, razorpayPaymentId, status: 'paid' } },
          { returnDocument: 'after', session },
        )
        .exec();
      if (!payment) return; // already applied
      const account = await this.accountModel.findById(payment.accountId).session(session).exec();
      if (!account) throw new NotFoundException('Customer not found');
      let remaining = payment.amount;
      const allocation: PaymentAllocation = { kaapyDebt: 0, shops: [], wallet: 0 };
      const reference = `razorpay:${razorpayPaymentId}`;

      // 1. What they owe Kaapy (after a shop cashed out); paid off, their credit unblocks.
      const debts = await this.debtModel
        .find({ accountId: account._id, status: 'open' })
        .sort({ createdAt: 1 })
        .session(session)
        .exec();
      for (const debt of debts) {
        if (remaining === 0) break;
        const pay = Math.min(remaining, debt.outstanding);
        debt.outstanding -= pay;
        debt.events.push({ amount: pay, at: now, outstandingAfter: debt.outstanding, reference, type: 'repayment' });
        if (debt.outstanding === 0) {
          debt.status = 'closed';
          debt.closedAt = now;
        }
        await debt.save({ session });
        remaining -= pay;
        allocation.kaapyDebt += pay;
      }
      if (debts.length > 0 && !(await this.debtModel.exists({ accountId: account._id, status: 'open' }).session(session).exec())) {
        account.creditBlockedAt = null;
      }

      // 2. Shop dues, oldest first. The money goes into each shop's Kaapy balance.
      if (account.phone && remaining > 0) {
        const khatas = await this.customerModel
          .find({ balance: { $gt: 0 }, isArchived: false, phone: account.phone })
          .sort(DUE_ORDER)
          .session(session)
          .exec();
        const shopNames = await this.shopNames(khatas.map((khata) => khata.shopId), session);
        for (const khata of khatas) {
          if (remaining === 0) break;
          const pay = Math.min(remaining, khata.balance);
          // What Kaapy already paid the shop for this khata is Kaapy's to collect: only the rest goes to the shop.
          const toKaapy = Math.min(pay, khata.kaapyFunded ?? 0);
          const updated = await this.customerModel
            .findOneAndUpdate(
              { _id: khata._id, balance: { $gte: pay } },
              { $inc: { balance: -pay, kaapyFunded: -toKaapy }, $set: { lastEntryAt: now } },
              { returnDocument: 'after', session },
            )
            .exec();
          if (!updated) continue;
          // Counts towards their repayment cycle (paid online through Kaapy).
          await this.cycles.recordRepaid(account.phone, 'online', pay, session);
          paidKhatasOf = account.phone;
          // The shop sees no change: what is still in its Kaapy wallet stays due until it withdraws.
          await this.customerModel
            .updateOne({ _id: khata._id }, keepShopDueAfterOnlinePayment(pay - toKaapy), { session, updatePipeline: true })
            .exec();
          // Kept for the customer's record and admin; shops never see paid_online entries.
          await this.transactionModel.create(
            [
              {
                amount: pay,
                balanceAfter: updated.balance,
                clientRequestId: `online:${payment.id as string}:${khata.id as string}`,
                createdAt: now,
                customerId: khata._id,
                notification: { status: 'skipped' },
                paymentId: payment._id,
                shopId: khata.shopId,
                type: TransactionType.PAID_ONLINE,
              },
            ],
            { session },
          );
          if (pay > toKaapy) {
            await this.shopModel.updateOne({ _id: khata.shopId }, { $inc: { payoutBalance: pay - toKaapy } }, { session }).exec();
          }
          allocation.shops.push({
            amount: pay,
            khataId: khata._id,
            shopId: khata.shopId,
            shopName: shopNames.get(khata.shopId.toString()) ?? '',
          });
          remaining -= pay;
        }
      }

      // 3. The rest: their Kaapy wallet, which pays for their next udhaar at any shop.
      allocation.wallet = remaining;
      account.walletBalance = (account.walletBalance ?? 0) + remaining;
      await account.save({ session });
      payment.allocation = allocation;
      await payment.save({ session });
    });
    // Paid everything back at every shop: the repayment cycle ends (score and limit can go up).
    if (paidKhatasOf) await this.cycles.settle(paidKhatasOf);
    const saved = await this.paymentModel.findById(paymentId).exec();
    return saved!;
  }

  toView(payment: PaymentDocument): PaymentView {
    return {
      allocation: payment.allocation
        ? {
            kaapyDebt: payment.allocation.kaapyDebt,
            shops: payment.allocation.shops.map((share) => ({
              amount: share.amount,
              khataId: share.khataId.toString(),
              shopName: share.shopName,
            })),
            wallet: payment.allocation.wallet,
          }
        : null,
      amount: payment.amount,
      createdAt: payment.createdAt,
      id: payment.id as string,
      ref: payment.ref ?? null,
      orderId: payment.razorpayOrderId,
      paidAt: payment.paidAt ?? null,
      status: payment.status,
    };
  }

  private async findAccount(accountId: string): Promise<CustomerAccountDocument> {
    const account = await this.accountModel.findById(this.objectId(accountId)).exec();
    if (!account) throw new NotFoundException('Customer not found');
    return account;
  }

  private objectId(id: string): Types.ObjectId {
    if (!isValidObjectId(id)) throw new NotFoundException('Not found');
    return new Types.ObjectId(id);
  }

  private async shopNames(ids: Types.ObjectId[], session?: import('mongoose').ClientSession): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const shops = await this.shopModel
      .find({ _id: { $in: ids } })
      .select('shopName')
      .session(session ?? null)
      .lean()
      .exec();
    return new Map(shops.map((shop) => [shop._id.toString(), shop.shopName]));
  }
}
