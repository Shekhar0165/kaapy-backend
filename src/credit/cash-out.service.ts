import {
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import type { Connection } from 'mongoose';
import { isValidObjectId, Model, Types, type ClientSession } from 'mongoose';
import { CustomerAccount, CustomerAccountDocument } from '../customer-app/schemas/customer-account.schema.js';
import { DeviceToken, DeviceTokenDocument } from '../customer-app/schemas/device-token.schema.js';
import { Customer, CustomerDocument } from '../customer/schemas/customer.schema.js';
import { CreditCycleService } from '../score/credit-cycle.service.js';
import { FirebaseService } from '../firebase/firebase.service.js';
import { KycGate } from '../kyc/kyc.gate.js';
import { Shop, ShopDocument } from '../shop/schemas/shop.schema.js';
import { Transaction, TransactionDocument, TransactionType } from '../transaction/schemas/transaction.schema.js';
import { creditOf, creditUsed } from './credit.js';
import {
  AdminCashOutDto,
  AdminKaapyDebtDto,
  CashOutDto,
  CashOutListDto,
  CashOutPreviewDto,
  CustomerCreditDto,
  KaapyDebtDto,
  PayoutDetailsDto,
} from './dto/credit.dto.js';
import { CASH_OUT_SLA_MS, CashOut, CashOutDocument } from './schemas/cash-out.schema.js';
import { Withdrawal, WithdrawalDocument } from '../payments/schemas/withdrawal.schema.js';
import { shopFeesOwed } from './fees.js';
import { KaapyDebt, KaapyDebtDocument } from './schemas/kaapy-debt.schema.js';

function codedError(status: HttpStatus, code: string, message: string) {
  return new HttpException({ code, message, statusCode: status }, status);
}

/**
 * Shops cashing out: Kaapy pays the shop what a Kaapy-credit customer owes
 * (within 24 hours, to the shop's UPI ID), the khata is settled with a
 * "Paid by Kaapy" entry, and the customer owes Kaapy instead, with their
 * credit blocked everywhere until they pay. Also the customer's own view of
 * their credit and Kaapy debts, and Kaapy's admin actions.
 */
@Injectable()
export class CashOutService {
  private readonly logger = new Logger(CashOutService.name);

  constructor(
    @InjectModel(CashOut.name) private readonly cashOutModel: Model<CashOutDocument>,
    @InjectModel(KaapyDebt.name) private readonly debtModel: Model<KaapyDebtDocument>,
    @InjectModel(Customer.name) private readonly customerModel: Model<CustomerDocument>,
    @InjectModel(CustomerAccount.name) private readonly accountModel: Model<CustomerAccountDocument>,
    @InjectModel(Withdrawal.name) private readonly withdrawalModel: Model<WithdrawalDocument>,
    @InjectModel(DeviceToken.name) private readonly deviceTokenModel: Model<DeviceTokenDocument>,
    @InjectModel(Shop.name) private readonly shopModel: Model<ShopDocument>,
    @InjectModel(Transaction.name) private readonly transactionModel: Model<TransactionDocument>,
    @InjectConnection() private readonly connection: Connection,
    private readonly firebase: FirebaseService,
    private readonly cycles: CreditCycleService,
    private readonly kycGate: KycGate,
  ) {}

  // ---- Shop: payout details -------------------------------------------------------

  async getPayout(shopId: string): Promise<PayoutDetailsDto> {
    const shop = await this.shopModel.findById(shopId).select('payoutUpiId').lean().exec();
    if (!shop) throw new UnauthorizedException('Shop not found');
    return { upiId: shop.payoutUpiId ?? null };
  }

  async setPayout(shopId: string, upiId: string): Promise<PayoutDetailsDto> {
    const shop = await this.shopModel
      .findByIdAndUpdate(shopId, { $set: { payoutUpiId: upiId } }, { returnDocument: 'after' })
      .select('payoutUpiId')
      .lean()
      .exec();
    if (!shop) throw new UnauthorizedException('Shop not found');
    return { upiId: shop.payoutUpiId ?? null };
  }

  // ---- Shop: cash-out ---------------------------------------------------------------

  /** What a cash-out of this khata would pay now (nothing changes). */
  async preview(shopId: string, customerId: string): Promise<CashOutPreviewDto> {
    const { customer } = await this.cashableKhata(shopId, customerId);
    const shop = await this.shopModel.findById(shopId).select('payoutUpiId').lean().exec();
    const fees = Math.min(await this.feesOwed(new Types.ObjectId(shopId)), customer.balance);
    return { amount: customer.balance, feesDeducted: fees, netAmount: customer.balance - fees, upiId: shop?.payoutUpiId ?? null };
  }

  async cashOut(shopId: string, customerId: string): Promise<CashOutDto> {
    const shop = await this.shopModel.findById(shopId).select('shopName payoutUpiId').lean().exec();
    if (!shop) throw new UnauthorizedException('Shop not found');
    if (!shop.payoutUpiId) {
      throw codedError(HttpStatus.BAD_REQUEST, 'payout_upi_required', 'Add your UPI ID for payouts first');
    }
    const { customer, account } = await this.cashableKhata(shopId, customerId);
    const shopObjectId = new Types.ObjectId(shopId);
    let created: CashOutDocument | undefined;

    await this.connection.transaction(async (session) => {
      const now = new Date();
      const amount = customer.balance;
      // Only if the balance is still what we read: another entry in between means try again.
      const updated = await this.customerModel
        .findOneAndUpdate(
          { _id: customer._id, balance: amount, isArchived: false, shopId: shopObjectId },
          { $inc: { balance: -amount }, $set: { lastEntryAt: now } },
          { returnDocument: 'after', session },
        )
        .exec();
      if (!updated) {
        throw codedError(HttpStatus.CONFLICT, 'balance_changed', 'The balance just changed. Please try again.');
      }
      const fees = Math.min(await this.feesOwed(shopObjectId, session), amount);
      const cashOutId = new Types.ObjectId();
      [created] = await this.cashOutModel.create(
        [
          {
            _id: cashOutId,
            accountId: account._id,
            amount,
            customerId: customer._id,
            customerName: customer.name,
            feesDeducted: fees,
            netAmount: amount - fees,
            payBy: new Date(now.getTime() + CASH_OUT_SLA_MS),
            shopId: shopObjectId,
            upiId: shop.payoutUpiId,
          },
        ],
        { session },
      );
      await this.transactionModel.create(
        [
          {
            amount,
            balanceAfter: updated.balance,
            cashOutId,
            clientRequestId: `cashout:${cashOutId.toString()}`,
            createdAt: now,
            customerId: customer._id,
            note: null,
            notification: { status: 'skipped' },
            shopId: shopObjectId,
            type: TransactionType.KAAPY_PAID,
          },
        ],
        { session },
      );
      await this.debtModel.create(
        [
          {
            accountId: account._id,
            cashOutId,
            customerId: customer._id,
            events: [{ amount, at: now, outstandingAfter: amount, type: 'opened' }],
            outstanding: amount,
            principal: amount,
            shopId: shopObjectId,
          },
        ],
        { session },
      );
      // No new udhaar anywhere until Kaapy is paid.
      await this.accountModel
        .updateOne({ _id: account._id, creditBlockedAt: null }, { $set: { creditBlockedAt: now } }, { session })
        .exec();
      // They didn't pay: their repayment cycle is cancelled and their limit goes back to the start.
      await this.cycles.onCashOut(account._id, session);
    });

    const cashOut = created!;
    await this.push(account._id, {
      body:
        `${shop.shopName} cashed out your khata, so Kaapy paid them Rs.${(cashOut.amount / 100).toFixed(2)} for you. ` +
        'You now owe Kaapy this amount (2% a month until paid), and your Kaapy credit is blocked until you pay.',
      data: { kind: 'kaapy_debt', shopId },
      title: 'You now owe Kaapy',
    }).catch(() => this.logger.warn('Cash-out push failed'));
    return this.toCashOut(cashOut);
  }

  async listCashOuts(shopId: string): Promise<CashOutListDto> {
    const shop = new Types.ObjectId(shopId);
    const [items, feesOwed] = await Promise.all([
      this.cashOutModel.find({ shopId: shop }).sort({ createdAt: -1 }).limit(100).exec(),
      this.feesOwed(shop),
    ]);
    return {
      feesOwed,
      items: items.map((item) => this.toCashOut(item)),
      pendingTotal: items.filter((item) => item.status === 'pending').reduce((sum, item) => sum + item.netAmount, 0),
    };
  }

  /**
   * Kaapy's 1% from interest on this shop's khatas that the shop still holds:
   * all Kaapy shares so far, less what earlier cash-outs already kept back.
   */
  async feesOwed(shopId: Types.ObjectId, session?: ClientSession): Promise<number> {
    return shopFeesOwed(
      { cashOuts: this.cashOutModel, transactions: this.transactionModel, withdrawals: this.withdrawalModel },
      shopId,
      session,
    );
  }

  /** A khata the shop can cash out: theirs, owed money, and its customer uses Kaapy credit. */
  private async cashableKhata(shopId: string, customerId: string) {
    if (!isValidObjectId(customerId)) throw new NotFoundException('Customer not found');
    const customer = await this.customerModel
      .findOne({ _id: new Types.ObjectId(customerId), isArchived: false, shopId: new Types.ObjectId(shopId) })
      .lean()
      .exec();
    if (!customer) throw new NotFoundException('Customer not found');
    if (customer.balance <= 0) {
      throw codedError(HttpStatus.BAD_REQUEST, 'nothing_owed', 'This customer owes you nothing');
    }
    const account = await this.accountModel
      .findOne({ phone: customer.phone })
      .select('_id creditTermsAcceptedAt')
      .lean()
      .exec();
    if (!account?.creditTermsAcceptedAt) {
      throw codedError(
        HttpStatus.BAD_REQUEST,
        'not_credit_customer',
        "Only khatas of customers who use Kaapy credit can be cashed out",
      );
    }
    return { account, customer };
  }

  // ---- Customer ---------------------------------------------------------------------

  async turnOnCredit(accountId: string): Promise<CustomerCreditDto> {
    const already = await this.accountModel.exists({ _id: accountId, creditTermsAcceptedAt: { $ne: null } }).exec();
    // Turning credit on needs a verified KYC (when KYC_REQUIRED); asking again once it's on is a no-op.
    if (!already) await this.kycGate.assertVerified('customer', accountId);
    await this.accountModel
      .updateOne({ _id: accountId, creditTermsAcceptedAt: null }, { $set: { creditTermsAcceptedAt: new Date() } })
      .exec();
    return this.customerCredit(accountId);
  }

  async customerCredit(accountId: string): Promise<CustomerCreditDto> {
    const account = await this.accountModel.findById(accountId).lean().exec();
    if (!account) throw new UnauthorizedException('Account not found');
    const used = account.phone ? await creditUsed(this.customerModel, account.phone) : 0;
    const debts = await this.debtModel.find({ accountId: account._id, status: 'open' }).sort({ createdAt: -1 }).exec();
    const shopNames = await this.shopNames(debts.map((debt) => debt.shopId));
    return {
      credit: creditOf(account, used),
      debts: debts.map((debt) => this.toDebt(debt, shopNames)),
      debtTotal: debts.reduce((sum, debt) => sum + debt.outstanding, 0),
      termsAcceptedAt: account.creditTermsAcceptedAt ?? null,
    };
  }

  // ---- Kaapy admin --------------------------------------------------------------------

  async adminCashOuts(status?: 'pending' | 'paid'): Promise<AdminCashOutDto[]> {
    // Waiting ones soonest due first; paid ones newest first.
    const sort: Record<string, 1 | -1> = status === 'paid' ? { paidAt: -1 } : { payBy: 1 };
    const items = await this.cashOutModel.find(status ? { status } : {}).sort(sort).limit(500).exec();
    return this.toAdminCashOuts(items);
  }

  private async toAdminCashOuts(items: CashOutDocument[]): Promise<AdminCashOutDto[]> {
    const shopNames = await this.shopNames(items.map((item) => item.shopId));
    return items.map((item) => ({
      ...this.toCashOut(item),
      shopId: item.shopId.toString(),
      shopName: shopNames.get(item.shopId.toString()) ?? '',
    }));
  }

  async markPaid(cashOutId: string, reference: string): Promise<AdminCashOutDto> {
    if (!isValidObjectId(cashOutId)) throw new NotFoundException('Cash-out not found');
    const updated = await this.cashOutModel
      .findOneAndUpdate(
        { _id: cashOutId, status: 'pending' },
        { $set: { paidAt: new Date(), paymentReference: reference, status: 'paid' } },
        { returnDocument: 'after' },
      )
      .exec();
    if (!updated) {
      if (await this.cashOutModel.exists({ _id: cashOutId })) {
        throw codedError(HttpStatus.CONFLICT, 'already_paid', 'This cash-out is already marked paid');
      }
      throw new NotFoundException('Cash-out not found');
    }
    return (await this.toAdminCashOuts([updated]))[0];
  }

  async adminDebts(status?: 'open' | 'closed'): Promise<AdminKaapyDebtDto[]> {
    const debts = await this.debtModel.find(status ? { status } : {}).sort({ createdAt: -1 }).limit(500).exec();
    return this.toAdminDebts(debts);
  }

  private async toAdminDebts(debts: KaapyDebtDocument[]): Promise<AdminKaapyDebtDto[]> {
    const [shopNames, accounts] = await Promise.all([
      this.shopNames(debts.map((debt) => debt.shopId)),
      this.accountModel
        .find({ _id: { $in: debts.map((debt) => debt.accountId) } })
        .select('email name')
        .lean()
        .exec(),
    ]);
    const accountBy = new Map(accounts.map((account) => [account._id.toString(), account]));
    return debts.map((debt) => {
      const account = accountBy.get(debt.accountId.toString());
      return {
        ...this.toDebt(debt, shopNames),
        accountId: debt.accountId.toString(),
        customerEmail: account?.email ?? null,
        customerName: account?.name ?? null,
      };
    });
  }

  /** The customer paid Kaapy (outside the app for now). Unblocks them once every debt is paid. */
  async recordRepayment(debtId: string, amount: number, reference: string): Promise<KaapyDebtDto> {
    if (!isValidObjectId(debtId)) throw new NotFoundException('Debt not found');
    const debt = await this.connection.transaction(async (session) => {
      const found = await this.debtModel.findOne({ _id: debtId, status: 'open' }).session(session).exec();
      if (!found) throw new NotFoundException('Open debt not found');
      if (amount > found.outstanding) {
        throw codedError(HttpStatus.BAD_REQUEST, 'too_much', `Only ${found.outstanding} paise are owed`);
      }
      const now = new Date();
      found.outstanding -= amount;
      found.events.push({ amount, at: now, outstandingAfter: found.outstanding, reference, type: 'repayment' });
      if (found.outstanding === 0) {
        found.status = 'closed';
        found.closedAt = now;
      }
      await found.save({ session });
      const stillOpen = await this.debtModel.exists({ accountId: found.accountId, status: 'open' }).session(session).exec();
      if (!stillOpen) {
        await this.accountModel.updateOne({ _id: found.accountId }, { $set: { creditBlockedAt: null } }, { session }).exec();
      }
      return found;
    });
    return this.toDebt(debt, await this.shopNames([debt.shopId]));
  }

  // ---- Helpers --------------------------------------------------------------------------

  private async shopNames(ids: Types.ObjectId[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const shops = await this.shopModel.find({ _id: { $in: ids } }).select('shopName').lean().exec();
    return new Map(shops.map((shop) => [shop._id.toString(), shop.shopName]));
  }

  private async push(accountId: Types.ObjectId, message: { title: string; body: string; data: Record<string, string> }) {
    if (!this.firebase.isConfigured) return;
    const devices = await this.deviceTokenModel.find({ accountId }).sort({ updatedAt: -1 }).limit(10).select('token').lean().exec();
    if (devices.length === 0) return;
    const result = await this.firebase.sendToTokens(
      devices.map((device) => device.token),
      message,
    );
    if (result.invalidTokens.length > 0) {
      await this.deviceTokenModel.deleteMany({ token: { $in: result.invalidTokens } }).exec();
    }
  }

  private toCashOut(item: CashOutDocument): CashOutDto {
    return {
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
      status: item.status,
      upiId: item.upiId,
    };
  }

  private toDebt(debt: KaapyDebtDocument, shopNames: Map<string, string>): KaapyDebtDto {
    return {
      createdAt: debt.createdAt,
      id: debt.id as string,
      outstanding: debt.outstanding,
      principal: debt.principal,
      shopName: shopNames.get(debt.shopId.toString()) ?? '',
      status: debt.status,
    };
  }
}
