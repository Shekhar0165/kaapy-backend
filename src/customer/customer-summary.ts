import { type ClientSession, Model, Types } from 'mongoose';
import type { CustomerDocument } from './schemas/customer.schema.js';

export interface CustomerBalanceSummary {
  /**
   * What customers still owe the shop itself (paise): positive balances minus
   * what Kaapy already paid into the shop's wallet for them (that part is owed
   * to Kaapy now, not to the shop).
   */
  totalDue: number;
  /** Sum of |negative balances| (paise): paid in advance. Never netted against totalDue. */
  totalAdvance: number;
  customersWithDue: number;
  totalCustomers: number;
}

/**
 * A khata's due as its shop sees it: the balance, minus what Kaapy paid the
 * shop for it and the shop already withdrew (never below 0), plus udhaar the
 * customer's Kaapy wallet paid that the shop hasn't withdrawn yet. All udhaar
 * paid into the shop's Kaapy wallet (by Kaapy credit or the customer's wallet)
 * stays due until it is withdrawn.
 */
export const SHOP_DUE = {
  $add: [
    {
      $max: [
        0,
        {
          $add: [
            { $subtract: ['$balance', { $ifNull: ['$kaapyFunded', 0] }] },
            { $ifNull: ['$shopUnsettled', 0] },
          ],
        },
      ],
    },
    { $ifNull: ['$walletUnsettled', 0] },
  ],
};

/** The same, for one khata already loaded. */
export function shopDueOf(doc: {
  balance: number;
  kaapyFunded?: number;
  shopUnsettled?: number;
  walletUnsettled?: number;
}): number {
  return Math.max(0, doc.balance - (doc.kaapyFunded ?? 0) + (doc.shopUnsettled ?? 0)) + (doc.walletUnsettled ?? 0);
}

/** One khata's part of a withdrawal: Kaapy-credit udhaar (amount) and wallet-paid udhaar (wallet) it settled. */
export interface SettledPart {
  customerId: Types.ObjectId;
  amount: number;
  wallet?: number;
}

/** What Kaapy paid the shop for this khata that the shop has already withdrawn (paise). */
export function receivedFromKaapyOf(doc: { kaapyFunded?: number; shopUnsettled?: number }): number {
  return Math.max(0, (doc.kaapyFunded ?? 0) - (doc.shopUnsettled ?? 0));
}

/**
 * A withdrawal settles the shop's not-yet-withdrawn udhaar paid into its Kaapy
 * wallet (Kaapy credit first, then the customer's wallet, per khata), oldest
 * khata first. Returns what it settled where, so a failed withdrawal can undo it.
 */
export async function settleShopUnsettled(
  customerModel: Model<CustomerDocument>,
  shopId: Types.ObjectId,
  amount: number,
  session: ClientSession,
): Promise<SettledPart[]> {
  const settled: SettledPart[] = [];
  let left = amount;
  const khatas = await customerModel
    .find({ shopId, $or: [{ shopUnsettled: { $gt: 0 } }, { walletUnsettled: { $gt: 0 } }] })
    .sort({ lastEntryAt: 1, _id: 1 })
    .select('shopUnsettled walletUnsettled')
    .session(session)
    .lean()
    .exec();
  for (const khata of khatas) {
    if (left <= 0) break;
    const take = Math.min(left, khata.shopUnsettled ?? 0);
    const wallet = Math.min(left - take, khata.walletUnsettled ?? 0);
    await customerModel
      .updateOne({ _id: khata._id }, { $inc: { shopUnsettled: -take, walletUnsettled: -wallet } }, { session })
      .exec();
    settled.push({ amount: take, customerId: khata._id, ...(wallet > 0 ? { wallet } : {}) });
    left -= take + wallet;
  }
  return settled;
}

/**
 * After a customer's online payment lowered this khata's balance (and its
 * kaapyFunded by what went to Kaapy): the shop sees no change. Its due stays
 * the same until it withdraws, so the Kaapy-credit part it hasn't withdrawn
 * moves to walletUnsettled (customer no longer owes it, the money is still in
 * the shop's Kaapy wallet), and so does `toShop`, what the payment put into
 * the shop's Kaapy wallet.
 */
export function keepShopDueAfterOnlinePayment(toShop: number) {
  const unsettled = { $ifNull: ['$shopUnsettled', 0] };
  const capped = { $min: [unsettled, { $ifNull: ['$kaapyFunded', 0] }] };
  return [
    {
      $set: {
        shopUnsettled: capped,
        walletUnsettled: { $add: [{ $ifNull: ['$walletUnsettled', 0] }, toShop, { $subtract: [unsettled, capped] }] },
      },
    },
  ];
}

/**
 * The one definition of a shop's balance totals, shared by the customers list
 * summary and the Balance report so the two screens can never disagree.
 * Archived customers are not counted. Uses the (shopId, isArchived, ...) index.
 */
export async function summarizeCustomerBalances(
  customerModel: Model<CustomerDocument>,
  shopId: Types.ObjectId,
): Promise<CustomerBalanceSummary> {
  const [row] = await customerModel
    .aggregate<CustomerBalanceSummary>([
      { $match: { shopId, isArchived: false } },
      { $addFields: { dueToShop: SHOP_DUE } },
      {
        $group: {
          _id: null,
          totalDue: { $sum: '$dueToShop' },
          totalAdvance: {
            $sum: { $cond: [{ $lt: ['$balance', 0] }, { $multiply: ['$balance', -1] }, 0] },
          },
          customersWithDue: { $sum: { $cond: [{ $gt: ['$dueToShop', 0] }, 1, 0] } },
          totalCustomers: { $sum: 1 },
        },
      },
      { $project: { _id: 0, totalDue: 1, totalAdvance: 1, customersWithDue: 1, totalCustomers: 1 } },
    ])
    .exec();
  return row ?? { totalDue: 0, totalAdvance: 0, customersWithDue: 0, totalCustomers: 0 };
}

/**
 * How much of the udhaar counted as "due until withdrawn" (shopUnsettled +
 * walletUnsettled, all khatas) is more than the shop can actually withdraw.
 */
async function unsettledExcess(customerModel: Model<CustomerDocument>, shopId: Types.ObjectId, session?: ClientSession) {
  const shop = await customerModel.db
    .collection<{ payoutBalance?: number }>('shops')
    .findOne({ _id: shopId }, { projection: { payoutBalance: 1 }, ...(session ? { session } : {}) });
  const withdrawable = Math.max(0, shop?.payoutBalance ?? 0);
  const aggregate = customerModel.aggregate<{ total: number }>([
    { $match: { shopId, $or: [{ shopUnsettled: { $gt: 0 } }, { walletUnsettled: { $gt: 0 } }] } },
    {
      $group: {
        _id: null,
        total: { $sum: { $add: [{ $ifNull: ['$shopUnsettled', 0] }, { $ifNull: ['$walletUnsettled', 0] }] } },
      },
    },
  ]);
  if (session) aggregate.session(session);
  const [row] = await aggregate.exec();
  return (row?.total ?? 0) - withdrawable;
}

/**
 * Keeps "due until withdrawn" honest: udhaar paid into the shop's Kaapy wallet
 * counts as due only while that money is still there to withdraw. When the
 * shop's Kaapy money went down another way (cash taken for udhaar Kaapy had
 * already paid, extra cash put into a customer's Kaapy wallet, so it may even
 * owe Kaapy), the part that is gone stops counting as due, oldest khata first,
 * exactly as if it had been withdrawn. Run inside the transaction that lowered
 * the shop's Kaapy money.
 */
export async function trimUnsettledToBalance(
  customerModel: Model<CustomerDocument>,
  shopId: Types.ObjectId,
  session: ClientSession,
): Promise<void> {
  const excess = await unsettledExcess(customerModel, shopId, session);
  if (excess > 0) await settleShopUnsettled(customerModel, shopId, excess, session);
}

/**
 * The same for a shop whose numbers drifted before this check existed: run
 * before its totals are read. Costs two reads; writes only when something is off.
 */
export async function ensureDueWithinBalance(customerModel: Model<CustomerDocument>, shopId: Types.ObjectId): Promise<void> {
  if ((await unsettledExcess(customerModel, shopId)) <= 0) return;
  await customerModel.db.transaction((session) => trimUnsettledToBalance(customerModel, shopId, session));
}
