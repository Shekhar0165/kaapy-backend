import { HttpStatus, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { InjectConnection, InjectModel } from '@nestjs/mongoose';
import { type Connection, isValidObjectId, Model, Types } from 'mongoose';
import { settleShopUnsettled } from '../customer/customer-summary.js';
import { Customer, CustomerDocument } from '../customer/schemas/customer.schema.js';
import { Shop, ShopBankDetails, ShopDocument } from '../shop/schemas/shop.schema.js';
import { KycGate } from '../kyc/kyc.gate.js';
import { BankCrypto } from './bank-crypto.js';
import type { BankDetailsView, SaveBankDetailsDto, WithdrawalView } from './dto/payments.dto.js';
import { codedError } from './errors.js';
import { IfscService, type IfscInfo } from './ifsc.service.js';
import { Withdrawal, WITHDRAWAL_SLA_MS, WithdrawalDocument, type WithdrawalStatus } from './schemas/withdrawal.schema.js';

const DUPLICATE_KEY_ERROR = 11000;

export type AdminBankView = BankDetailsView & { accountNumber: string };
export type AdminWithdrawalView = Omit<WithdrawalView, 'bank'> & {
  shopId: string;
  shopName: string;
  bank: Omit<AdminBankView, 'updatedAt'>;
};

/**
 * The shop's Kaapy balance (customers' online and wallet payments), its bank
 * account, and withdrawals: Kaapy staff send each one within 24 hours and
 * mark it paid, or failed (the amount goes back to the balance).
 */
@Injectable()
export class WithdrawalsService {
  constructor(
    @InjectModel(Shop.name) private readonly shopModel: Model<ShopDocument>,
    @InjectModel(Withdrawal.name) private readonly withdrawalModel: Model<WithdrawalDocument>,
    @InjectModel(Customer.name) private readonly customerModel: Model<CustomerDocument>,
    @InjectConnection() private readonly connection: Connection,
    private readonly crypto: BankCrypto,
    private readonly ifsc: IfscService,
    private readonly kycGate: KycGate,
  ) {}

  lookupIfsc(code: string): Promise<IfscInfo> {
    return this.ifsc.lookup(code);
  }

  // ---- Bank details -------------------------------------------------------------------------

  async bank(shopId: string): Promise<BankDetailsView | null> {
    const shop = await this.findShop(shopId);
    return shop.bankDetails ? this.toBank(shop.bankDetails) : null;
  }

  async saveBank(shopId: string, dto: SaveBankDetailsDto): Promise<BankDetailsView> {
    this.crypto.assertConfigured();
    const shop = await this.findShop(shopId);
    await this.kycGate.assertVerified('shop', shop._id);
    // The bank and branch come from the IFSC, never from the client.
    const info = await this.ifsc.lookup(dto.ifsc);
    const details: ShopBankDetails = {
      accountNumberEnc: this.crypto.encrypt(dto.accountNumber),
      accountNumberLast4: dto.accountNumber.slice(-4),
      accountType: dto.accountType,
      bankName: info.bank,
      branch: info.branch,
      city: info.city,
      holderName: dto.holderName,
      ifsc: info.ifsc,
      updatedAt: new Date(),
    };
    shop.bankDetails = details;
    await shop.save();
    return this.toBank(details);
  }

  // ---- Withdrawals (shop) -----------------------------------------------------------------------

  async summary(shopId: string) {
    const shop = await this.findShop(shopId);
    const [items, pending] = await Promise.all([
      this.withdrawalModel.find({ shopId: shop._id }).sort({ createdAt: -1 }).limit(100).exec(),
      this.withdrawalModel
        .aggregate<{ total: number }>([
          { $match: { shopId: shop._id, status: 'pending' } },
          { $group: { _id: null, total: { $sum: '$netAmount' } } },
        ])
        .exec(),
    ]);
    const balance = shop.payoutBalance ?? 0;
    // No fee on withdrawals: Kaapy's 1% of interest is kept when it is charged.
    // Below zero, the shop owes Kaapy for cash it collected after withdrawing.
    return {
      available: Math.max(0, balance),
      balance,
      feesOwed: 0,
      items: items.map((item) => this.toView(item)),
      pendingTotal: pending[0]?.total ?? 0,
    };
  }

  async withdraw(shopId: string, amount: number, clientRequestId: string): Promise<{ withdrawal: WithdrawalView; created: boolean }> {
    const shop = await this.findShop(shopId);
    const replay = await this.withdrawalModel.findOne({ clientRequestId, shopId: shop._id }).exec();
    if (replay) return { created: false, withdrawal: this.toView(replay) };
    await this.kycGate.assertVerified('shop', shop._id);
    if (!shop.bankDetails) {
      throw codedError(HttpStatus.BAD_REQUEST, 'bank_details_required', 'Add your bank account before withdrawing');
    }
    let created: WithdrawalDocument | undefined;
    try {
      await this.connection.transaction(async (session) => {
        const taken = await this.shopModel
          .updateOne({ _id: shop._id, payoutBalance: { $gte: amount } }, { $inc: { payoutBalance: -amount } }, { session })
          .exec();
        if (taken.modifiedCount !== 1) {
          throw codedError(HttpStatus.BAD_REQUEST, 'insufficient_balance', 'You can withdraw at most your Kaapy balance', {
            balance: shop.payoutBalance ?? 0,
          });
        }
        const fees = 0;
        const now = new Date();
        // The shop now has this money: udhaar paid into its Kaapy wallet stops showing as due, oldest first.
        const settled = await settleShopUnsettled(this.customerModel, shop._id, amount, session);
        [created] = await this.withdrawalModel.create(
          [
            {
              amount,
              bank: shop.bankDetails!,
              clientRequestId,
              createdAt: now,
              feesDeducted: fees,
              netAmount: amount - fees,
              payBy: new Date(now.getTime() + WITHDRAWAL_SLA_MS),
              settled,
              shopId: shop._id,
            },
          ],
          { session },
        );
      });
    } catch (error) {
      // A double tap raced itself: the other copy saved it.
      if ((error as { code?: number }).code === DUPLICATE_KEY_ERROR) {
        const original = await this.withdrawalModel.findOne({ clientRequestId, shopId: shop._id }).exec();
        if (original) return { created: false, withdrawal: this.toView(original) };
      }
      throw error;
    }
    return { created: true, withdrawal: this.toView(created!) };
  }

  // ---- Admin ----------------------------------------------------------------------------------

  async adminList(status?: WithdrawalStatus): Promise<AdminWithdrawalView[]> {
    const sort: Record<string, 1 | -1> = status === 'pending' ? { payBy: 1 } : { createdAt: -1 };
    const items = await this.withdrawalModel.find(status ? { status } : {}).sort(sort).limit(500).exec();
    return this.toAdmin(items);
  }

  async adminForShop(shopId: Types.ObjectId): Promise<WithdrawalView[]> {
    const items = await this.withdrawalModel.find({ shopId }).sort({ createdAt: -1 }).limit(100).exec();
    return items.map((item) => this.toView(item));
  }

  /** Full bank details (with the whole account number) for the admin panel. */
  adminBank(details: ShopBankDetails | undefined | null): AdminBankView | null {
    if (!details) return null;
    return { ...this.toBank(details), accountNumber: this.crypto.decrypt(details.accountNumberEnc) };
  }

  async markPaid(id: string, reference: string): Promise<AdminWithdrawalView> {
    const updated = await this.withdrawalModel
      .findOneAndUpdate(
        { _id: this.objectId(id), status: 'pending' },
        { $set: { paidAt: new Date(), paymentReference: reference, status: 'paid' } },
        { returnDocument: 'after' },
      )
      .exec();
    if (!updated) throw await this.notPending(id);
    return (await this.toAdmin([updated]))[0];
  }

  /** The bank refused it (or it couldn't be sent): the whole amount goes back to the shop's balance. */
  async markFailed(id: string, reason: string): Promise<AdminWithdrawalView> {
    let updated: WithdrawalDocument | null = null;
    await this.connection.transaction(async (session) => {
      updated = await this.withdrawalModel
        .findOneAndUpdate(
          { _id: this.objectId(id), status: 'pending' },
          { $set: { failureReason: reason, status: 'failed' } },
          { returnDocument: 'after', session },
        )
        .exec();
      if (!updated) return;
      await this.shopModel.updateOne({ _id: updated.shopId }, { $inc: { payoutBalance: updated.amount } }, { session }).exec();
      // Not received after all: that udhaar shows as due again (never more than Kaapy still has paid on it).
      for (const part of (updated as WithdrawalDocument).settled ?? []) {
        await this.customerModel
          .updateOne(
            { _id: part.customerId },
            [
              {
                $set: {
                  shopUnsettled: {
                    $min: [{ $ifNull: ['$kaapyFunded', 0] }, { $add: [{ $ifNull: ['$shopUnsettled', 0] }, part.amount] }],
                  },
                  walletUnsettled: { $add: [{ $ifNull: ['$walletUnsettled', 0] }, part.wallet ?? 0] },
                },
              },
            ],
            { session, updatePipeline: true },
          )
          .exec();
      }
    });
    if (!updated) throw await this.notPending(id);
    return (await this.toAdmin([updated]))[0];
  }

  // ---- Helpers --------------------------------------------------------------------------------

  private async notPending(id: string) {
    return (await this.withdrawalModel.exists({ _id: this.objectId(id) }).exec())
      ? codedError(HttpStatus.CONFLICT, 'not_pending', 'This withdrawal is already paid or failed')
      : new NotFoundException('Withdrawal not found');
  }

  private async findShop(shopId: string): Promise<ShopDocument> {
    const shop = isValidObjectId(shopId) ? await this.shopModel.findById(shopId).exec() : null;
    if (!shop) throw new UnauthorizedException('Shop not found');
    return shop;
  }

  private objectId(id: string): Types.ObjectId {
    if (!isValidObjectId(id)) throw new NotFoundException('Withdrawal not found');
    return new Types.ObjectId(id);
  }

  private toBank(details: ShopBankDetails): BankDetailsView {
    return {
      accountNumberLast4: details.accountNumberLast4,
      accountType: details.accountType,
      bankName: details.bankName,
      branch: details.branch,
      city: details.city,
      holderName: details.holderName,
      ifsc: details.ifsc,
      updatedAt: details.updatedAt,
    };
  }

  private toView(item: WithdrawalDocument): WithdrawalView {
    return {
      amount: item.amount,
      bank: {
        accountNumberLast4: item.bank.accountNumberLast4,
        bankName: item.bank.bankName,
        holderName: item.bank.holderName,
        ifsc: item.bank.ifsc,
      },
      createdAt: item.createdAt,
      failureReason: item.failureReason ?? null,
      feesDeducted: item.feesDeducted,
      id: item.id as string,
      netAmount: item.netAmount,
      paidAt: item.paidAt ?? null,
      payBy: item.payBy,
      paymentReference: item.paymentReference ?? null,
      ref: item.ref ?? null,
      status: item.status,
    };
  }

  private async toAdmin(items: WithdrawalDocument[]): Promise<AdminWithdrawalView[]> {
    const shops = await this.shopModel
      .find({ _id: { $in: items.map((item) => item.shopId) } })
      .select('shopName')
      .lean()
      .exec();
    const names = new Map(shops.map((shop) => [shop._id.toString(), shop.shopName]));
    return items.map((item) => {
      const { updatedAt: _updatedAt, ...bank } = this.adminBank(item.bank)!;
      return {
        ...this.toView(item),
        bank,
        shopId: item.shopId.toString(),
        shopName: names.get(item.shopId.toString()) ?? '',
      };
    });
  }
}
