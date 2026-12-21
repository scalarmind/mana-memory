// The local ledger checkpoint (owner, 2026-12-10, #907): a handle that owns
// its PGlite store alone keeps the last event that its walk verified, and a
// later walk verifies only the events after it. The first walk of each
// handle, and a walk whose checkpoint event is gone or holds another hash,
// is the whole walk. One PGlite instance runs one transaction at a time and
// the sequence rises, so no event can commit below the checkpoint later.
// A failed walk drops the checkpoint. The checkpoint lives in memory only,
// so each new process walks the whole ledger first.
import type { ChainHead } from '../audit/event-ledger.ts';
import { ownsStoreAlone, type DatabaseClient } from './database.ts';
import { verifyStoredLedger, walkStoredLedger, walkStoredLedgerAfter } from './repository.ts';

const checkpoints = new WeakMap<object, ChainHead>();

export async function verifyLedgerFromCheckpoint(database: DatabaseClient): Promise<boolean> {
  if (!ownsStoreAlone(database)) return verifyStoredLedger(database);
  const anchor = checkpoints.get(database);
  if (anchor !== undefined) {
    const walked = await walkStoredLedgerAfter(database, anchor);
    if (walked.ok) {
      checkpoints.set(database, walked.last);
      return true;
    }
    checkpoints.delete(database);
    if (walked.rule !== 'anchor') return false;
  }
  const whole = await walkStoredLedger(database);
  if (!whole.ok) return false;
  if (whole.last !== null) checkpoints.set(database, whole.last);
  return true;
}
