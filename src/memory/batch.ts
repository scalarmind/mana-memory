// What a batch write decides before it writes anything (Move 133).
//
// One MCP call carries many memories because the alternative is one call each,
// and some clients ask a person to approve every one: a 1,252-record load
// became 1,252 taps and stalled at 39.
//
// Pure: entries in, an admission decision out. No database, no clock, no
// authorization. Authorization stays where it is, on each write, under the
// caller's own grant; nothing here widens what a person may store.

import { isStoreFull, isStoreTimeout, storeErrorCode, TRANSIENT_STORE_CODE } from '../storage/database.ts';

export type BatchEntry = {
  readonly interactionId: string;
  readonly memoryKey?: string | undefined;
  readonly text: string;
};

export type BatchRefusal = {
  // Where it sat in the call, so a caller can fix that one and send it again.
  readonly index: number;
  readonly interactionId: string;
  readonly reason: string;
};

export type BatchAdmission = {
  readonly admitted: readonly number[];
  readonly refused: readonly BatchRefusal[];
};

export const BATCH_REFUSALS = Object.freeze({
  empty: 'The batch carries no entries.',
  tooMany: 'The batch carries more entries than one call may write.',
  tooLarge: 'The batch carries more text than one call may write.',
  repeatedInteraction: 'Another entry in this batch has the same interaction identifier.',
  repeatedKey: 'Another entry in this batch writes the same memory key.',
});

// Two entries of one call that share an interaction id are the trap worth
// naming. The lookup that finds a prior statement reads committed rows, so the
// second entry would not see the first as a duplicate: the first would commit
// and the second would silently record it as a revision, and the caller would
// be told two memories were written when one was overwritten by the other.
// The same holds for a memory key, which names one record for the tenant.
//
// Both are refused here, before anything is written, rather than discovered
// afterwards.
export function admitBatch(entries: readonly BatchEntry[]): BatchAdmission {
  const refused: BatchRefusal[] = [];
  const admitted: number[] = [];
  const interactions = new Set<string>();
  const keys = new Set<string>();
  for (const [index, entry] of entries.entries()) {
    const refuse = (reason: string): void => {
      refused.push({ index, interactionId: entry.interactionId, reason });
    };
    if (interactions.has(entry.interactionId)) {
      refuse(BATCH_REFUSALS.repeatedInteraction);
      continue;
    }
    const key = entry.memoryKey ?? '';
    if (key !== '' && keys.has(key)) {
      refuse(BATCH_REFUSALS.repeatedKey);
      continue;
    }
    interactions.add(entry.interactionId);
    if (key !== '') keys.add(key);
    admitted.push(index);
  }
  return { admitted, refused };
}

// The whole call is refused, and nothing written, when it is empty or past its
// bounds. These are not per-entry problems: no part of such a call is worth
// starting, and a caller who split it differently would succeed.
export function batchRefusal(entries: readonly { readonly text: string }[], bounds: {
  readonly batchMemoryEntries: number;
  readonly batchMemoryBytes: number;
}): string | null {
  if (entries.length === 0) return BATCH_REFUSALS.empty;
  if (entries.length > bounds.batchMemoryEntries) return BATCH_REFUSALS.tooMany;
  const bytes = entries.reduce((total, entry) => total + Buffer.byteLength(entry.text, 'utf8'), 0);
  if (bytes > bounds.batchMemoryBytes) return BATCH_REFUSALS.tooLarge;
  return null;
}

// One short phrase naming why one entry was not written, for the result. It
// carries our own words, never the entry's text and never a person's, and it is
// cut to a length a hundred of them can share inside the response cap. An error
// with the code of the store has a text that is not ours, so its code chooses the
// words.
export const BATCH_REASON_MAXIMUM = 160;

export function batchReason(error: unknown): string {
  const code = storeErrorCode(error);
  if (code !== null) {
    if (isStoreFull(code)) return 'The disk of the store is full. A retry does not help before the person who runs this Mana frees some space.';
    if (isStoreTimeout(error)) return 'The store did not answer in time. Try again.';
    if (code === '23505') return 'Another call wrote at the same moment. A retry can help.';
    if (TRANSIENT_STORE_CODE.test(code)) return 'The store was busy or could not be reached. A retry can help.';
    return 'Mana met an unexpected error. A retry is not likely to help.';
  }
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/\s+/gu, ' ').trim().slice(0, BATCH_REASON_MAXIMUM);
}

// The same for the line of the operator, which names the code.
export function batchCause(error: unknown): string {
  const code = storeErrorCode(error);
  return code === null ? batchReason(error) : `code=${code}`;
}
