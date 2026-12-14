import type { Model, Types } from 'mongoose';
import type { TransactionDocument } from '../transaction/schemas/transaction.schema.js';

/** What a khata owed at a moment: the balance after its last entry before then. */
export async function khataBalanceAt(
  transactionModel: Model<TransactionDocument>,
  khata: { _id: Types.ObjectId; balance: number; createdAt?: Date },
  at: Date,
): Promise<number> {
  const before = await transactionModel
    .findOne({ createdAt: { $lt: at }, customerId: khata._id })
    .sort({ createdAt: -1, _id: -1 })
    .select('balanceAfter')
    .lean()
    .exec();
  if (before) return before.balanceAfter;
  // No entries before then. A khata with no entries at all but an older
  // balance (brought over from before entries existed) owed that balance.
  const anyEntry = await transactionModel.exists({ customerId: khata._id }).exec();
  return !anyEntry && khata.createdAt && khata.createdAt < at ? khata.balance : 0;
}
