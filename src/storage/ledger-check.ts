// Mana Memory: this module stands in for a module of the hosted service.
// It keeps the names the open modules import and gives the one-person behavior.
// Mana Memory has no ledger operator: a write runs as it is, and the local
// chain after the in-memory checkpoint is verified after it.
import type { DatabaseClient } from './database.ts';
import { verifyLedgerFromCheckpoint } from './ledger-checkpoint.ts';

export const LEDGER_HOLD_MESSAGE = 'The store accepts no writes for this organization while an operator checks the ledger.';

export async function ledgerCheckedWrite<T>(_database: unknown, write: () => Promise<T>): Promise<T> {
  return write();
}

export async function verifyLedgerAfterWrite(database: DatabaseClient): Promise<boolean> {
  return verifyLedgerFromCheckpoint(database);
}
