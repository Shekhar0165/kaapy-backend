import type { ClientSession, Model, Types } from 'mongoose';
import type { CustomerAccountDocument, ScoreOverdueState } from '../customer-app/schemas/customer-account.schema.js';
import type { ScoreEvent, ScoreEventDocument, ScoreEventType } from './schemas/score.schema.js';
import { clampScore, SCORE_START } from './score.rules.js';

export type ScoreEventDetails = Partial<Pick<ScoreEvent, 'period' | 'due' | 'paid' | 'lateMonths'>>;

/**
 * Moves a customer's score (kept within 0 to 100) and records why, once per
 * key. `overdue` (given the points actually applied) replaces the overdue
 * state; undefined leaves it. Returns the score after, or null if this key
 * was already applied. Shared by the monthly review and repayment cycles.
 */
export async function applyScoreEvent(
  models: { account: Model<CustomerAccountDocument>; event: Model<ScoreEventDocument> },
  input: {
    accountId: Types.ObjectId;
    key: string;
    type: ScoreEventType;
    delta: number;
    details?: ScoreEventDetails;
    overdue?: (applied: number) => ScoreOverdueState | null;
  },
  session: ClientSession,
): Promise<number | null> {
  const { accountId, key, type, delta, details = {}, overdue } = input;
  if (await models.event.exists({ accountId, key }).session(session).exec()) return null;
  const account = await models.account.findById(accountId).select('score').session(session).lean().exec();
  if (!account) return null;
  const before = account.score ?? SCORE_START;
  const after = clampScore(before + delta);
  const applied = after - before;
  const set: Record<string, unknown> = { score: after };
  if (overdue) set.scoreOverdue = overdue(applied);
  // The version check makes a concurrent change to the score retry instead of overwriting it.
  const moved = await models.account
    .updateOne({ _id: accountId, score: account.score ?? { $exists: false } }, { $set: set }, { session })
    .exec();
  if (moved.modifiedCount !== 1 && moved.matchedCount !== 1) throw new Error('Score changed concurrently; retry');
  await models.event.create(
    [{ accountId, delta: applied, key, scoreAfter: after, type, due: null, paid: null, period: null, lateMonths: null, ...details }],
    { session },
  );
  return after;
}
