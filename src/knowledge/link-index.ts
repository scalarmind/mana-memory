// Mana Memory: this module stands in for a module of the hosted service.
// It keeps the names the open modules import and gives the one-person behavior.
// Mana Memory builds no link graph: the link steps of a rebuild do nothing.
import type { DatabaseClient, DatabaseTransaction } from '../storage/database.ts';

export type LinkBatchBounds = { readonly artifacts: number; readonly bytes: number; readonly links: number };
export const LINK_BATCH_BOUNDS: LinkBatchBounds = Object.freeze({ artifacts: 200, bytes: 2 * 1024 * 1024, links: 2_000 });
export const REQUEST_LINK_TIME_MS = 2_000;

export type LinkScope = 'all' | readonly string[];
type LinkDatabase = { transaction<T>(callback: (transaction: DatabaseTransaction) => Promise<T>): Promise<T> };
type TimeLimit = { readonly endsAt: number; readonly clock: () => number };

export type LinkIndexRun = {
  readonly state: 'done' | 'deadline' | 'failed';
  readonly sources: number;
  readonly links: number;
  readonly batches: number;
};

export function requestLinkLimit(within: TimeLimit | undefined, clock: () => number): TimeLimit {
  const now = (within?.clock ?? clock)();
  return {
    endsAt: Math.min(now + REQUEST_LINK_TIME_MS, within?.endsAt ?? Number.POSITIVE_INFINITY),
    clock: within?.clock ?? clock,
  };
}

export async function dropLinks(_transaction: DatabaseClient, _scope: LinkScope): Promise<number> {
  return 0;
}

export async function addLinks(
  _database: LinkDatabase, _scope: LinkScope, _limit?: TimeLimit, _bounds: LinkBatchBounds = LINK_BATCH_BOUNDS,
): Promise<LinkIndexRun> {
  return { state: 'done', sources: 0, links: 0, batches: 0 };
}
