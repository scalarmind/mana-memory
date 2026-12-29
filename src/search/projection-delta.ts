// The update of some artifacts in the active search and context generations
// (slices W4a and W4b, 2026-10-04, design W.1 and W.4). A write no longer
// rebuilds the whole tenant. After its canonical transaction commits, one
// short transaction takes the tenant ledger lock, reads the events after the
// search generation's applied sequence, finds the artifacts whose projected
// rows those events can change, and replaces only those rows, in the search
// generation and in the context generation that names it. Both generations
// keep their ids. The full rebuild stays for every case the update cannot
// classify, and it runs after the update's transaction ends, never inside
// it: inside, it would wait on another connection for the ledger lock and
// the context table lock that this transaction holds. A writer that narrows
// or restores access runs the same update inside its canonical transaction,
// before the commit (slice W5a, writeWithProjectionDelta).
// The derived link index follows the same rows (Move 217, slice LK4): the
// update deletes the link rows of each named artifact that has no document
// left, in its transaction, and the write indexes the named artifacts that
// have one after that transaction ends, never inside it.
import { applyContextDelta } from '../context/delta.ts';
import { rebuildContextProjection } from '../context/projection.ts';
import { writeOperatorLine } from '../mcp/log.ts';
import type { CleanupDatabase } from '../storage/blob-cleanup.ts';
import type { DatabaseClient, DatabaseTransaction } from '../storage/database.ts';
import { ledgerLockUnknown, lockTenantLedger, sessionTenant } from '../storage/repository.ts';
import { CLOSURE_LIMITS, laterClosure, type ClosureLimits } from './projection-closure.ts';
import { rebuildSearchProjection, replaceSearchRows } from './projection.ts';
import { addLinks, dropLinks, requestLinkLimit } from '../knowledge/link-index.ts';

// The families of a component above this many artifacts are not written in
// place: the update writes the other rows, and the write rebuilds the context
// generation in full after the commit (design W.4 step 4). Each member's
// family lists up to 100 members, so the bound also caps the family aliases
// that the update writes inside its locks at about 100,000. At 1,004 members
// the update took 2.9 s on PGlite and the context rebuild of the same store
// 2.9 to 3.4 s; at 4,999 members the update took 14.4 to 15.2 s (slice W4b).
export const DELTA_FAMILY_LIMIT = 1_000;

// The bounds of the closure (src/search/projection-closure.ts) and of a
// family component.
export type DeltaLimits = ClosureLimits & { readonly family: number };

export const DELTA_LIMITS: DeltaLimits = Object.freeze({ ...CLOSURE_LIMITS, family: DELTA_FAMILY_LIMIT });

// A tenant whose fallback rebuild failed is not rebuilt again in a request
// for this long. Its writes report `degraded` at once; the operator rebuild
// (scripts/rebuild-all-tenants.ts) repairs it.
export const FALLBACK_BACKOFF_MS = 5 * 60_000;

// The longest statement of the update of a write and of a rebuild that a
// write runs: the fallback and the context rebuild after an update. The function stops a request at 30 s and
// runs no catch, so a statement cut there kept running on the server with
// the table lock of the context build, and no backoff was recorded. With
// this bound the server cancels such a statement itself, the transaction
// ends and frees its locks, and the error reaches the catch below while the
// request runs. At 20,000 elements on PGlite, once the alias check of the
// context validation stopped its nested loop, the longest statement of a
// full rebuild took 1.2 to 1.5 s, with or without planner statistics (slice
// W4a). The update holds the tenant ledger lock and the context table lock,
// so it takes the same bound (slice W4b). The operator rebuild and the
// start-up repair have no bound.
export const REQUEST_STATEMENT_TIMEOUT_MS = 10_000;

export type FallbackReason =
  // No active search generation.
  | 'no_generation'
  // An event of the full class, an unknown type, or a payload that does not
  // name its rows.
  | 'full_event'
  | 'event_bound'
  | 'closure_bound'
  // The restricted validation found a violation; nothing was kept.
  | 'invalid'
  // A statement failed; nothing was kept.
  | 'failed';

// The pure decision of the backoff: a tenant whose last fallback failed less
// than five minutes before `now` is held back. Times are milliseconds.
export function fallbackHeldBack(input: { readonly lastFailureAt: number | undefined; readonly now: number }): boolean {
  return input.lastFailureAt !== undefined && input.now - input.lastFailureAt < FALLBACK_BACKOFF_MS;
}

// The state of the context generation after the update's transaction.
// `held`: the active, validated context generation that names the search
// generation holds its rows, updated in the same transaction when an event
// touched them. `not_held`: no such generation existed when the update read
// it, because a context step failed after a search activation, so the update
// changed only the search rows. `family_bound`: a family component passed
// its bound, so the update wrote every context row of the named artifacts
// except their family links. That generation stays active and valid, and it
// lists fewer family members until the context rebuild, never more. In the
// two last cases the caller rebuilds the context after the commit.
export type ContextState = 'held' | 'not_held' | 'family_bound';

export type RefreshOutcome =
  // No event came after the applied sequence.
  | {
    readonly outcome: 'current'; readonly tenantId: string; readonly generationId: string; readonly appliedSeq: bigint;
    readonly context: Exclude<ContextState, 'family_bound'>;
  }
  | {
    readonly outcome: 'applied';
    readonly tenantId: string;
    readonly generationId: string;
    readonly appliedSeq: bigint;
    readonly events: number;
    // The artifacts whose rows the update replaced (the closure), and their
    // ids, which the link step after the transaction reads.
    readonly artifacts: number;
    readonly artifactIds: readonly string[];
    // The artifacts of the family components that the context update read.
    readonly component: number;
    readonly context: ContextState;
  }
  // Nothing was written. The caller runs the full rebuild after the return.
  | { readonly outcome: 'fallback'; readonly tenantId: string | null; readonly reason: FallbackReason };

class DeltaNotValid extends Error {
  readonly tenantId: string;

  constructor(message: string, tenantId: string) {
    super(message);
    this.tenantId = tenantId;
  }
}

type TransactionalDatabase = {
  transaction<T>(callback: (transaction: DatabaseTransaction) => Promise<T>): Promise<T>;
};

// The update itself, in the transaction it is given (design W.1 steps 1 to
// 13). It returns a fallback with nothing written when the update cannot be
// made; a failed validation throws, so the caller's transaction rolls back
// whole.
async function applyRefresh(transaction: DatabaseTransaction, limits: DeltaLimits): Promise<RefreshOutcome> {
  await lockTenantLedger(transaction);
  // Design W.1 step 2. This mode conflicts with the EXCLUSIVE lock of a
  // context rebuild and with no other update, so a context rebuild either
  // commits before this transaction reads the active context generation, or
  // reads the documents after it commits. No derived row is written before
  // this lock (design W.6): a transaction that held derived rows and then
  // waited here could meet a context rebuild whose prune waits for them.
  await transaction.exec('LOCK TABLE derived.context_generation IN ROW EXCLUSIVE MODE');
  // Every statement after the two locks has the request bound: a statement
  // that runs too long ends the transaction, which frees both locks, and the
  // applied sequence does not move. SET LOCAL ends with the transaction.
  await transaction.exec(`SET LOCAL statement_timeout = ${REQUEST_STATEMENT_TIMEOUT_MS}`);
  // The ledger lock excludes the activation of a full rebuild, the only
  // writer that changes which search generation is active, and the table
  // lock excludes a context rebuild, so this read needs no row lock.
  const held = (await transaction.query<{
    tenant_id: string | null; generation_id: string | null; built_from_seq: number | bigint | string | null;
    context_generation_id: string | null;
  }>(
    `SELECT current_setting('app.tenant_id', true) AS tenant_id, search.generation_id, search.built_from_seq,
        (SELECT context.generation_id FROM derived.context_generation context
          WHERE context.active AND context.validated
            AND context.search_generation_id = search.generation_id
            AND context.tenant_id = current_setting('app.tenant_id', true)) AS context_generation_id
       FROM (SELECT 1) AS one
       LEFT JOIN derived.projection_generation search
         ON search.active AND search.validated
        AND search.tenant_id = current_setting('app.tenant_id', true)`,
  )).rows[0];
  const tenantId = held?.tenant_id ?? null;
  if (tenantId === null || tenantId === '') throw new Error('The session has no bound tenant.');
  const generationId = held?.generation_id ?? null;
  if (generationId === null) return { outcome: 'fallback', tenantId, reason: 'no_generation' };
  // A fallback whose search activation committed and whose context step
  // failed leaves a valid search generation that no context generation
  // names. The update still applies to it, and the caller rebuilds the
  // context after it; a full rebuild here would repeat the search build,
  // and a backoff from that context failure would hold back every write.
  const contextGenerationId = held?.context_generation_id ?? null;
  const heldContext = contextGenerationId === null ? 'not_held' as const : 'held' as const;
  const appliedFrom = BigInt(held?.built_from_seq ?? 0);
  const later = await laterClosure(transaction, appliedFrom, limits);
  if (later.kind === 'full') return { outcome: 'fallback', tenantId, reason: later.reason };
  if (later.lastSeq === null) return { outcome: 'current', tenantId, generationId, appliedSeq: appliedFrom, context: heldContext };
  const appliedSeq = later.lastSeq;
  const ids = later.artifactIds;
  if (ids.length > 0) {
    const { validation } = await replaceSearchRows(transaction, generationId, ids);
    if (!validation.valid) {
      throw new DeltaNotValid(`The search projection update is not valid (${validation.violations.join(', ')}).`, tenantId);
    }
    // The link rows leave with the search rows, in this transaction: one
    // set-based delete of the named artifacts with no document left, which
    // cannot fail on content (Move 217). Adding rows runs after the commit.
    await dropLinks(transaction, ids);
  }
  // Design W.1 step 10: the context rows that read the search rows above,
  // in the context generation that names this search generation.
  let context: ContextState = heldContext;
  let component = 0;
  if (contextGenerationId !== null && (ids.length > 0 || later.collectionIds.length > 0)) {
    const updated = await applyContextDelta(transaction, {
      contextGenerationId, searchGenerationId: generationId, artifactIds: ids, collectionIds: later.collectionIds,
      familyLimit: limits.family,
    });
    component = updated.component;
    if (updated.artifactNodes !== updated.projectedArtifacts) {
      throw new DeltaNotValid('The context projection update is not valid (artifact_count_mismatch).', tenantId);
    }
    if (updated.outcome === 'family_bound') context = 'family_bound';
  }
  // The column now means the last event whose effect the generation holds.
  await transaction.query(
    'UPDATE derived.projection_generation SET built_from_seq = $2 WHERE generation_id = $1',
    [generationId, appliedSeq],
  );
  // A pack read before the update holds the earlier state, also a dismissed
  // memory, whose state event changes no projected row.
  await transaction.query(
    "DELETE FROM derived.standing_context_pack WHERE tenant_id = current_setting('app.tenant_id', true)",
  );
  return {
    outcome: 'applied', tenantId, generationId, appliedSeq, events: later.events, artifacts: ids.length, artifactIds: ids,
    component, context,
  };
}

// The update in one transaction of its own. Any failure rolls the whole
// transaction back, so nothing partial stays and the applied sequence does
// not move: the next update reads the same events again. The outcome is then
// a fallback, which the caller runs after this returns.
export async function refreshProjection(input: {
  readonly database: TransactionalDatabase;
  readonly limits?: DeltaLimits;
}): Promise<RefreshOutcome> {
  const limits = input.limits ?? DELTA_LIMITS;
  try {
    return await input.database.transaction(async (transaction) => applyRefresh(transaction, limits));
  } catch (error) {
    return { outcome: 'fallback', tenantId: null, reason: error instanceof DeltaNotValid ? 'invalid' : 'failed' };
  }
}

const DELTA_SAVEPOINT = 'projection_delta';

// The update inside a writer's canonical transaction, as its last step
// before the commit (slice W5a, design W.6). A reader that reads the active
// generations after the commit then never reads a scope wider than the
// canonical rows, which a post-commit update leaves for the time between the
// commit and the update. The lock order stays: the writer took the ledger
// lock at its append and then its canonical rows; the update takes the ledger
// lock again (it holds it already), then the context generation table lock,
// then derived rows. A fallback writes nothing: the canonical write commits,
// and the caller runs the full rebuild after the commit, never inside this
// transaction. A restricted validation that fails rolls back to the
// savepoint, which removes the update's rows and keeps the canonical write;
// that is a fallback too, so a defect of the update never blocks a narrowing.
// A statement that fails, a timeout included, ends the whole transaction:
// the write is refused and changes nothing.
export async function applyProjectionDelta(
  transaction: DatabaseTransaction,
  limits: DeltaLimits = DELTA_LIMITS,
): Promise<RefreshOutcome> {
  await transaction.exec(`SAVEPOINT ${DELTA_SAVEPOINT}`);
  let outcome: RefreshOutcome;
  try {
    outcome = await applyRefresh(transaction, limits);
  } catch (error) {
    if (!(error instanceof DeltaNotValid)) throw error;
    await transaction.exec(`ROLLBACK TO SAVEPOINT ${DELTA_SAVEPOINT}`);
    ledgerLockUnknown(transaction);
    return { outcome: 'fallback', tenantId: error.tenantId, reason: 'invalid' };
  }
  await transaction.exec(`RELEASE SAVEPOINT ${DELTA_SAVEPOINT}`);
  return outcome;
}

// Why the full rebuild runs: a fallback of the update, or a difference that
// the drift check found between the stored rows and the canonical rows
// (slice W8).
export type RebuildReason = FallbackReason | 'drift';

export type ProjectionUpdate =
  | { readonly state: 'ok'; readonly mode: 'delta' | 'rebuild'; readonly generationId: string }
  | {
    readonly state: 'degraded';
    // `held_back`: the backoff skipped the fallback or the context rebuild;
    // `context`: the search update committed and the context rebuild after
    // it failed; `time_limit`: the scheduled run had no time left to start
    // the rebuild, which records no backoff (slice W8).
    readonly reason: RebuildReason | 'held_back' | 'context' | 'time_limit';
    readonly error: Error;
  };

// The last failed fallback of each tenant in this process, in milliseconds
// of the write time. A success removes the tenant.
const FALLBACK_FAILURES = new Map<string, number>();

// The last failed context rebuild after an update, for each tenant in this
// process, with the same backoff. A failed context rebuild leaves the earlier
// context generation as it is, so the next writes do not run it again.
const CONTEXT_FAILURES = new Map<string, number>();

// The tenant of a failed update that did not read it: one statement in a
// transaction of its own, which only this rare path pays.
async function tenantOf(database: TransactionalDatabase): Promise<string> {
  try {
    return await database.transaction(async (transaction) => sessionTenant(transaction));
  } catch {
    return 'unknown';
  }
}

// The point in time by which every statement of a scheduled check and of
// its repair must end, on the caller's clock (slice W8). The function
// timeout of a scheduled run is 30 s; a statement that runs past it ends
// with the invocation, and the catch that records the backoff never runs.
export type TimeLimit = { readonly endsAt: number; readonly clock: () => number };

export class TimeLimitReached extends Error {
  constructor() {
    super('The time limit of the scheduled run has passed.');
    this.name = 'TimeLimitReached';
  }
}

// The statement bound for the time that is left: the request bound, or
// less when the limit ends sooner. Nothing is left: refused.
export function statementBoundWithin(limit: TimeLimit | undefined): number {
  if (limit === undefined) return REQUEST_STATEMENT_TIMEOUT_MS;
  const left = Math.floor(limit.endsAt - limit.clock());
  if (!(left > 0)) throw new TimeLimitReached();
  return Math.min(REQUEST_STATEMENT_TIMEOUT_MS, left);
}

// A transaction whose statements end by the end of `limit`. Before each
// statement the bound drops to the time that is left, and no statement
// starts after the end. `bound` is the statement timeout that the
// transaction holds already. For a transaction that sets no statement
// timeout of its own: the drop is tracked here.
export function withinTimeLimit(
  transaction: DatabaseTransaction, limit: TimeLimit | undefined, bound: number,
): DatabaseTransaction {
  if (limit === undefined) return transaction;
  let held = bound;
  const narrow = async (): Promise<void> => {
    const next = statementBoundWithin(limit);
    if (next < held) {
      await transaction.exec(`SET LOCAL statement_timeout = ${next}`);
      held = next;
    }
  };
  return {
    query: async <R>(sql: string, params?: unknown[]) => {
      await narrow();
      return transaction.query<R>(sql, params);
    },
    exec: async (sql: string) => {
      await narrow();
      return transaction.exec(sql);
    },
  };
}

// The same database, with each transaction bounded by
// REQUEST_STATEMENT_TIMEOUT_MS, and with a time limit by the time that is
// left before its end. SET LOCAL ends with the transaction, so a pooled
// connection keeps no bound after it.
function boundedStatements(database: TransactionalDatabase, limit?: TimeLimit): TransactionalDatabase {
  return {
    transaction: <T>(callback: (transaction: DatabaseTransaction) => Promise<T>): Promise<T> => {
      statementBoundWithin(limit);
      return database.transaction(async (transaction) => {
        const bound = statementBoundWithin(limit);
        await transaction.exec(`SET LOCAL statement_timeout = ${bound}`);
        return callback(withinTimeLimit(transaction, limit, bound));
      });
    },
  };
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

type SettleInput = {
  readonly database: TransactionalDatabase;
  readonly actorPrincipal: string;
  readonly now: string;
  // The failure maps and the bounds; a test passes its own.
  readonly fallbackFailures?: Map<string, number>;
  readonly contextFailures?: Map<string, number>;
  readonly limits?: DeltaLimits;
  // The end of a scheduled run (slice W8): each statement of the rebuilds
  // of this step ends by it. A request passes none.
  readonly timeLimit?: TimeLimit;
};

// What runs after the transaction of an update has ended. The context
// generation is rebuilt in full only when the update did not hold one, or a
// family component passed its bound (slice W4b), unless this tenant's last
// such rebuild failed less than five minutes before `now`. When the update
// falls back, the full rebuild runs here, unless this tenant's last fallback
// failed less than five minutes before `now`. A failed fallback writes one
// operator line that names the tenant. The failure map is the process's
// own, so each process holds a tenant back once it saw a failure itself.
// The rebuilds of this step run with the statement bound above.
// After an update that named artifacts, the link index parses those of them
// that have a document and no rows of the current parser, whatever the
// context step gave: the search rows are committed, and the link rows
// follow them (Move 217, slice LK4). That step takes at most 2 s, holds the
// statement bound, and never fails the write; the sources that it leaves
// show their links as text until the next rebuild. A fallback gets its link
// rows from the rebuild's own link step.
async function settleProjection(refreshed: RefreshOutcome, input: SettleInput): Promise<ProjectionUpdate> {
  const bounded = boundedStatements(input.database, input.timeLimit);
  if (refreshed.outcome !== 'fallback') {
    const settled = await settleContext(refreshed, input, bounded);
    if (refreshed.outcome === 'applied') {
      await addLinks(bounded, refreshed.artifactIds, requestLinkLimit(input.timeLimit, Date.now));
    }
    return settled;
  }
  const tenant = refreshed.tenantId ?? await tenantOf(input.database);
  // A failed or invalid update is a defect or an outage, not a case the
  // update declines; the line keeps it visible when the fallback succeeds.
  if (refreshed.reason === 'failed' || refreshed.reason === 'invalid') {
    writeOperatorLine('projection update failed', { tenant, reason: refreshed.reason });
  }
  return rebuildUnderBackoff({ ...input, tenant, reason: refreshed.reason });
}

// The context step of an update that did not fall back. `current` comes
// after a concurrent update applied this write's events. That update changed
// the context rows in its own transaction, or it did not hold a context
// generation, which this update then sees too: the context rebuild here
// keeps read-your-write for a context listing.
async function settleContext(
  refreshed: Exclude<RefreshOutcome, { readonly outcome: 'fallback' }>,
  input: SettleInput,
  bounded: TransactionalDatabase,
): Promise<ProjectionUpdate> {
  if (refreshed.context !== 'held') {
    const contextFailures = input.contextFailures ?? CONTEXT_FAILURES;
    const at = Date.parse(input.now);
    if (fallbackHeldBack({ lastFailureAt: contextFailures.get(refreshed.tenantId), now: at })) {
      return {
        state: 'degraded', reason: 'held_back',
        error: new Error('The context projection rebuild of this tenant failed less than five minutes ago.'),
      };
    }
    try {
      await rebuildContextProjection({ database: bounded, now: input.now });
      contextFailures.delete(refreshed.tenantId);
    } catch (error) {
      contextFailures.set(refreshed.tenantId, at);
      writeOperatorLine('context rebuild failed', { tenant: refreshed.tenantId, reason: refreshed.context });
      return { state: 'degraded', reason: 'context', error: asError(error) };
    }
  }
  return { state: 'ok', mode: 'delta', generationId: refreshed.generationId };
}

// The full rebuild of one tenant with the backoff of design W.1, outside
// every transaction: the fallback of an update, and the repair that the
// drift check runs (slice W8). A tenant whose last rebuild in this process
// failed less than five minutes before `now` is not rebuilt; a failed
// rebuild writes one operator line that names the tenant. Each statement
// has the request bound and, with a time limit, ends by its end: a rebuild
// that runs past the end fails here, inside the function's time, so the
// backoff and the line are recorded. A rebuild that the limit leaves no
// time to start is not tried and records no backoff.
export async function rebuildUnderBackoff(input: {
  readonly database: TransactionalDatabase;
  readonly tenant: string;
  readonly reason: RebuildReason;
  readonly actorPrincipal: string;
  readonly now: string;
  readonly fallbackFailures?: Map<string, number>;
  readonly timeLimit?: TimeLimit;
}): Promise<ProjectionUpdate> {
  const failures = input.fallbackFailures ?? FALLBACK_FAILURES;
  const at = Date.parse(input.now);
  if (fallbackHeldBack({ lastFailureAt: failures.get(input.tenant), now: at })) {
    return {
      state: 'degraded', reason: 'held_back',
      error: new Error('The search projection rebuild of this tenant failed less than five minutes ago.'),
    };
  }
  try {
    statementBoundWithin(input.timeLimit);
  } catch (error) {
    return { state: 'degraded', reason: 'time_limit', error: asError(error) };
  }
  try {
    const rebuilt = await rebuildSearchProjection({
      database: boundedStatements(input.database, input.timeLimit), actorPrincipal: input.actorPrincipal, now: input.now,
      // The link step of a rebuild in a request or a scheduled run takes at
      // most 2 s (Move 217); the sources left show text until a later rebuild.
      linkLimit: () => requestLinkLimit(input.timeLimit, Date.now),
    });
    failures.delete(input.tenant);
    return { state: 'ok', mode: 'rebuild', generationId: rebuilt.generationId };
  } catch (error) {
    failures.set(input.tenant, at);
    writeOperatorLine('projection fallback failed', { tenant: input.tenant, reason: input.reason });
    return { state: 'degraded', reason: input.reason, error: asError(error) };
  }
}

// A write's projection step, after its canonical transaction commits: the
// update in a transaction of its own, then the settle step above.
export async function updateProjection(input: SettleInput): Promise<ProjectionUpdate> {
  const refreshed = await refreshProjection({
    database: input.database, ...(input.limits === undefined ? {} : { limits: input.limits }),
  });
  return settleProjection(refreshed, input);
}

export type DeltaDatabase = DatabaseClient & CleanupDatabase;

// The fallbacks of an update in a canonical transaction that leave the
// earlier rows until the rebuild after the commit (design W.6, case 1).
const AFTER_COMMIT_REASONS: ReadonlySet<FallbackReason> = new Set(['full_event', 'event_bound', 'closure_bound']);

// A narrowing or restoring writer with the update in its canonical
// transaction (slice W5a). `write` receives a database whose transaction
// runs applyProjectionDelta as its last step, so the canonical change
// commits with its rows already updated. The write opens one transaction:
// a second one is refused before it opens, because a failed update there
// would leave the first change committed and the second not, and a retry of
// the whole call would meet the first change done. After `write` returns,
// the settle step runs outside every transaction: the full rebuild when the
// update fell back, or the context rebuild when the update did not hold the
// context generation. A fallback that leaves the earlier rows until that
// rebuild writes one operator line that names the case. The update is null
// when the write opened no transaction.
export async function writeWithProjectionDelta<T>(input: SettleInput & {
  readonly database: DeltaDatabase;
  readonly write: (database: DeltaDatabase) => Promise<T>;
}): Promise<{ readonly value: T; readonly update: ProjectionUpdate | null }> {
  let opened = false;
  let outcome: RefreshOutcome | undefined;
  const { database } = input;
  const value = await input.write({
    query: async <R>(sql: string, params?: unknown[]) => database.query<R>(sql, params),
    exec: async (sql: string) => database.exec(sql),
    transaction: async <R>(callback: (transaction: DatabaseTransaction) => Promise<R>): Promise<R> => {
      if (opened) throw new Error('A write with the projection update in its transaction opens one transaction.');
      opened = true;
      return database.transaction(async (transaction) => {
        const result = await callback(transaction);
        outcome = await applyProjectionDelta(transaction, input.limits);
        return result;
      });
    },
    // It changes no record, so it needs no update and is not the one above.
    cleanupTransaction: async (callback) => database.transaction(callback),
  });
  if (outcome === undefined) return { value, update: null };
  if (outcome.outcome === 'fallback' && AFTER_COMMIT_REASONS.has(outcome.reason)) {
    writeOperatorLine('projection update after commit', {
      tenant: outcome.tenantId ?? await tenantOf(database), reason: outcome.reason,
    });
  }
  return { value, update: await settleProjection(outcome, input) };
}

// For a writer that reports a failed projection step as an error, as it did
// when it called the full rebuild itself.
export function requireProjectionUpdated(update: ProjectionUpdate | null): void {
  if (update?.state === 'degraded') throw update.error;
}

// The active search generation after a projection step, for a writer that
// returns it and reports a failed step as an error: the syncs and the
// imports (slice W5c). Null when the write ran no step.
export function updatedGeneration(update: ProjectionUpdate | null): string | null {
  requireProjectionUpdated(update);
  return update?.state === 'ok' ? update.generationId : null;
}
