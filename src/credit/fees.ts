import type { ClientSession, Model, Types } from 'mongoose';
import type { WithdrawalDocument } from '../payments/schemas/withdrawal.schema.js';
import { TransactionType, type TransactionDocument } from '../transaction/schemas/transaction.schema.js';
import type { CashOutDocument } from './schemas/cash-out.schema.js';

/**
 * Kaapy's 1% interest share the shop still owes Kaapy (paise): the Kaapy part
 * of every interest entry, less what was already kept from cash-outs and
 * withdrawals (a failed withdrawal kept nothing).
 */
export async function shopFeesOwed(
  models: { transactions: Model<TransactionDocument>; cashOuts: Model<CashOutDocument>; withdrawals: Model<WithdrawalDocument> },
  shopId: Types.ObjectId,
  session?: ClientSession,
): Promise<number> {
  const sum = async (model: Model<never>, match: Record<string, unknown>, field: string) => {
    const [row] = await model
      .aggregate<{ total: number }>([{ $match: match }, { $group: { _id: null, total: { $sum: field } } }])
      .session(session ?? null)
      .exec();
    return row?.total ?? 0;
  };
  const [earned, cashOutKept, withdrawalKept] = await Promise.all([
    sum(models.transactions as never, { shopId, type: TransactionType.INTEREST }, '$kaapyShare'),
    sum(models.cashOuts as never, { shopId }, '$feesDeducted'),
    sum(models.withdrawals as never, { shopId, status: { $ne: 'failed' } }, '$feesDeducted'),
  ]);
  return Math.max(0, earned - cashOutKept - withdrawalKept);
}
