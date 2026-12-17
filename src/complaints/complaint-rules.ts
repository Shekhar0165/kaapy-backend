import type { RecordSource } from '../history/record-details.service.js';
import { TransactionType } from '../transaction/schemas/transaction.schema.js';
import type { ComplaintParty, ComplaintRecipient } from './schemas/complaint.schema.js';

export type ComplaintTargets = Record<ComplaintRecipient, boolean>;

/**
 * Where a viewer may send a complaint about a record they can see.
 * Customer: Kaapy always; the shop only for a khata entry (one shop's record).
 * Shop: Kaapy only, and never about its own plain gave/got entries (it typed them).
 */
export function complaintTargets(party: ComplaintParty, record: { source: RecordSource; type?: TransactionType }): ComplaintTargets {
  if (party === 'customer') return { kaapy: true, shop: record.source === 'entry' };
  const ownEntry = record.source === 'entry' && (record.type === TransactionType.GAVE || record.type === TransactionType.GOT);
  return { kaapy: !ownEntry, shop: false };
}

/** Key of the one open complaint allowed per record, raiser and recipient. */
export function openKeyOf(recordRef: string, party: ComplaintParty, raiserId: string, sentTo: ComplaintRecipient): string {
  return `${recordRef}|${party}:${raiserId}|${sentTo}`;
}
