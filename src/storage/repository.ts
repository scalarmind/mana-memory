import { markCanonicalChange, type DatabaseTransaction } from './database.ts';
import {
  CANONICAL_FORM_VERSION,
  computeEventHash,
  assertCatalogPayload,
  isCatalogEventType,
  LedgerRuleViolation,
  seal,
  storedEventDigest,
  UNREADABLE_TIME_MARK,
  verifyChainSegment,
  type ChainException,
  type ChainHead,
  type ChainRule,
  type EventDraft,
  type SealedEvent,
  type StoredEvent,
} from '../audit/event-ledger.ts';
import type { SourceRegistration } from '../source/registry.ts';
import {
  closureOver,
  EDGE_TYPES,
  PROVENANCE_NODE_KINDS,
  type EdgeType,
  type NodeKind,
  type OrientedEdge,
} from '../knowledge/provenance.ts';
import { credentialCandidateCount } from '../security/content-checks.ts';
import type { DatabaseClient } from './database.ts';

export type EventRow = {
  seq: number | bigint;
  type: string;
  payload: unknown;
  recorded_at: Date | string;
  valid_from: Date | string;
  actor_principal: string;
  actor_agent: string | null;
  policy_epoch: number | bigint;
  canonical_form_version: 1 | 2;
  prev_hash: string | null;
  hash: string;
};

function instant(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function eventFromRow(row: EventRow): SealedEvent {
  return {
    sequence: BigInt(row.seq),
    type: row.type,
    payload: row.payload,
    recordedAt: instant(row.recorded_at),
    validFrom: instant(row.valid_from),
    actorPrincipal: row.actor_principal,
    actorAgent: row.actor_agent,
    policyEpoch: BigInt(row.policy_epoch),
    previousHash: row.prev_hash,
    hash: row.hash,
  };
}

// The advisory-lock namespace of the event ledger ('LEDG'). The key is a hash
// of the session tenant, so the appends of one tenant wait for each other and
// the appends of two tenants do not. A hosted transaction runs at READ
// COMMITTED: without the lock, two appends of one tenant at once read one
// head and fork the prev_hash chain (slice X1, 2026-09-30).
const LEDGER_LOCK_NAMESPACE = 0x4c454447;

// Takes the ledger lock of the session tenant. The lock is transaction-scoped:
// it holds until the caller's transaction commits or rolls back, so call this
// only inside a transaction. A second call in one transaction holds the same
// lock again and does not wait. A writer that must read tenant state, or
// that locks or writes a row, before its first append takes this lock first.
// Thus no row lock comes before the ledger lock in a path that appends, and
// no two paths make a lock cycle on a row (slice X1, fixes). A path that
// takes another advisory lock takes that lock before this one, so no two
// paths take two locks in opposite order.
//
// The lock ends with the transaction, so an append in a transaction that holds
// it does not ask for it again. A rollback to a savepoint gives back a lock
// that was taken after the savepoint: that code calls ledgerLockUnknown.
const ledgerHolders = new WeakSet<DatabaseTransaction>();

export function ledgerLockUnknown(transaction: DatabaseTransaction): void {
  ledgerHolders.delete(transaction);
}

export async function lockTenantLedger(transaction: DatabaseTransaction): Promise<void> {
  await transaction.query(
    `SELECT pg_advisory_xact_lock($1::int, hashtext('ledger:' || COALESCE(current_setting('app.tenant_id', true), '')))`,
    [LEDGER_LOCK_NAMESPACE],
  );
  ledgerHolders.add(transaction);
}

// The statements of one transaction that were sent and whose answers are read
// later: inserts that no other step waits for. The server runs them in the
// order sent, before each statement that comes after them. `settled` comes
// before the commit; it gives the first error, in that order.
export class SentStatements {
  private readonly sent: Promise<unknown>[] = [];

  add(statement: Promise<unknown>): void {
    statement.catch(() => undefined);
    this.sent.push(statement);
  }

  async settled(): Promise<void> {
    for (const statement of this.sent) await statement;
  }

  // After one of them failed, the server refuses the next statement with
  // 25P02. The error that names the cause is the earlier one.
  async cause(error: unknown): Promise<unknown> {
    if ((error as { code?: unknown } | null)?.code !== '25P02') return error;
    return this.settled().then(() => error, (first: unknown) => first);
  }
}

// `sent` takes the insert, so the caller goes on without its answer. The
// caller then waits for all of `sent` before its transaction commits: the
// answer names the chain that the check before the commit verifies.
export async function appendEvent(transaction: DatabaseTransaction, draft: EventDraft, sent?: SentStatements): Promise<SealedEvent> {
  if (!isCatalogEventType(draft.type)) {
    throw new Error(`The event type ${draft.type} is not in the event catalog.`);
  }
  assertCatalogPayload(draft.type, draft.payload);
  // The lock comes before the head read, so the appends of one tenant are
  // serial and each one links to the event before it.
  if (!ledgerHolders.has(transaction)) await lockTenantLedger(transaction);
  // The head is the tenant's; the number comes from the one allocator every
  // tenant shares, so two tenants never write the same primary key
  // (migration 042). The read names the tenant as well as row-level security
  // does: a session that bypasses the policy (the local PGlite superuser, a
  // database admin) otherwise linked a tenant's event to another tenant's
  // head, which the strict chain rule refuses (design LC, slice LC1).
  // A database replayed only up to an earlier migration has no allocator
  // yet; it numbers from its head as before.
  const [headResult, allocated] = await Promise.all([
    transaction.query<{ seq: number | bigint; hash: string }>(
      "SELECT seq, hash FROM canon.event WHERE tenant_id = current_setting('app.tenant_id', true) ORDER BY seq DESC LIMIT 1",
    ),
    transaction.query<{ seq: number | bigint | string | null }>("SELECT nextval(to_regclass('canon.event_seq')) AS seq"),
  ]);
  const headRow = headResult.rows[0];
  const next = allocated.rows[0]?.seq ?? null;
  const event = seal(headRow === undefined ? null : {
    sequence: BigInt(headRow.seq),
    hash: headRow.hash,
  }, draft, next === null ? undefined : BigInt(next));
  const stored = transaction.query<{ tenant_id: string }>(
    `INSERT INTO canon.event(
      seq, type, payload, recorded_at, valid_from, actor_principal, actor_agent,
      policy_epoch, canonical_form_version, prev_hash, hash
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
    RETURNING tenant_id`,
    [
      event.sequence, event.type, event.payload, event.recordedAt, event.validFrom,
      event.actorPrincipal, event.actorAgent, event.policyEpoch,
      CANONICAL_FORM_VERSION, event.previousHash, event.hash,
    ],
  );
  // Its commit is a stored canonical change of the call (slice P3). The
  // tenant the stored row names is the chain that the check before the
  // commit verifies, and its type tells whether a hold refuses it (design
  // LC, slice LC5).
  const marked = stored.then((row) => { markCanonicalChange(transaction, row.rows[0]?.tenant_id, event.type); });
  if (sent === undefined) await marked;
  else sent.add(marked);
  return event;
}

// The bound tenant of the current database session; the same fail-closed
// fact feeds the tenant_id column defaults.
export async function sessionTenant(database: {
  query<T>(sql: string, values?: readonly unknown[]): Promise<{ rows: readonly T[] }>;
}): Promise<string> {
  const held = await database.query<{ tenant: string | null }>(
    "SELECT NULLIF(current_setting('app.tenant_id', true), '') AS tenant",
  );
  const tenant = held.rows[0]?.tenant ?? null;
  if (tenant === null) throw new Error('The session has no bound tenant.');
  return tenant;
}

export async function registerSourceConnection(input: {
  readonly database: { transaction<T>(callback: (transaction: DatabaseTransaction) => Promise<T>): Promise<T> };
  readonly source: SourceRegistration;
  // The identity-v1 form of the same source: a connection stored before
  // the multi-tenant key move keeps its id, so callers must use the
  // returned connection id, not the candidate's.
  readonly legacySource?: SourceRegistration;
  readonly actorPrincipal: string;
  readonly now: string;
  // Issue #738: a check of a plan's cap on a new connection. It runs under
  // the tenant ledger lock in the registration's transaction, after the
  // check for an existing connection, and refuses by throwing, so two
  // registrations cannot both see a free place.
  readonly admit?: (transaction: DatabaseTransaction) => Promise<void>;
}): Promise<{ readonly connectionId: string; readonly created: boolean }> {
  const candidates = [
    ...(input.legacySource === undefined ? [] : [input.legacySource.connectionId]),
    input.source.connectionId,
  ];
  // The legacy form of the source wins over the current one. The tenant
  // clause keeps a session that row-level security does not bind (a database
  // owner) from adopting another tenant's connection.
  const held = async (transaction: DatabaseTransaction): Promise<string | undefined> => {
    const rows = (await transaction.query<{ connection_id: string }>(
      `SELECT connection_id FROM canon.source_connection
        WHERE connection_id = ANY($1::text[]) AND tenant_id = current_setting('app.tenant_id', true)`,
      [candidates],
    )).rows.map((row) => row.connection_id);
    return candidates.find((candidate) => rows.includes(candidate));
  };
  return input.database.transaction(async (transaction) => {
    // A connection that exists is the usual case, and this read takes no
    // lock. When it is absent, the read under the ledger lock decides: the
    // first calls of a person arrive together, and each call after the first
    // waits here and then finds the row of the first one.
    let existing = await held(transaction);
    if (existing === undefined) {
      await lockTenantLedger(transaction);
      existing = await held(transaction);
    }
    if (existing !== undefined) return { connectionId: existing, created: false };
    if (input.admit !== undefined) await input.admit(transaction);
    const event = await appendEvent(transaction, {
      type: 'source_connected',
      payload: {
        connection_id: input.source.connectionId,
        source_type: input.source.sourceType,
        native_user_id: input.source.nativeUserId,
      },
      recordedAt: input.now,
      validFrom: input.now,
      actorPrincipal: input.actorPrincipal,
      actorAgent: null,
      policyEpoch: 1n,
    });
    await transaction.query(
      `INSERT INTO canon.source_connection(
        connection_id, source_type, native_user_id, approved_root, deletion_contract,
        status, created_seq
      ) VALUES ($1, $2, $3, $4, $5, 'configured', $6)`,
      [
        input.source.connectionId, input.source.sourceType, input.source.nativeUserId,
        input.source.approvedRoot, input.source.deletionContract, event.sequence,
      ],
    );
    return { connectionId: input.source.connectionId, created: true };
  });
}

export async function authorizeSourceConnection(input: {
  readonly database: { transaction<T>(callback: (transaction: DatabaseTransaction) => Promise<T>): Promise<T> };
  readonly connectionId: string;
  readonly actorPrincipal: string;
  readonly now: string;
}): Promise<void> {
  await input.database.transaction(async (transaction) => {
    const status = async (): Promise<string> => {
      const found = await transaction.query<{ status: string }>(
        'SELECT status FROM canon.source_connection WHERE connection_id = $1',
        [input.connectionId],
      );
      if (found.rows[0] === undefined) throw new Error('The source connection does not exist.');
      return found.rows[0].status;
    };
    if (await status() === 'authorized') return;
    // Two calls can read the status before one of them changes it. The read
    // under the ledger lock keeps the change, and its event, to one.
    await lockTenantLedger(transaction);
    if (await status() === 'authorized') return;
    const event = await appendEvent(transaction, {
      type: 'native_policy_changed',
      payload: { connection_id: input.connectionId, status: 'authorized' },
      recordedAt: input.now,
      validFrom: input.now,
      actorPrincipal: input.actorPrincipal,
      actorAgent: null,
      policyEpoch: 1n,
    });
    await transaction.query(
      `UPDATE canon.source_connection SET status = 'authorized'
       WHERE connection_id = $1 AND created_seq <= $2`,
      [input.connectionId, event.sequence],
    );
  });
}

// Whether the connection is there and authorized, in one read. A caller that
// gets the identifier needs neither of the two steps above.
export async function authorizedConnection(database: DatabaseClient, sources: readonly SourceRegistration[]): Promise<string | null> {
  const held = await database.query<{ connection_id: string; status: string }>(
    `SELECT connection_id, status FROM canon.source_connection
      WHERE connection_id = ANY($1::text[]) AND tenant_id = current_setting('app.tenant_id', true)`,
    [sources.map((source) => source.connectionId)],
  );
  // The first source wins, as in registerSourceConnection.
  const found = sources.map((source) => held.rows.find((row) => row.connection_id === source.connectionId)).find((row) => row !== undefined);
  return found?.status === 'authorized' ? found.connection_id : null;
}

export async function sourceConnection(
  database: DatabaseClient,
  connectionId: string,
): Promise<{ readonly connectionId: string; readonly userId: string; readonly sourceType: string; readonly approvedRoot: string; readonly status: string } | null> {
  const result = await database.query<{ connection_id: string; native_user_id: string; source_type: string; approved_root: string; status: string }>(
    `SELECT connection_id, native_user_id, source_type, approved_root, status
     FROM canon.source_connection WHERE connection_id = $1`,
    [connectionId],
  );
  const row = result.rows[0];
  return row === undefined ? null : {
    connectionId: row.connection_id,
    userId: row.native_user_id,
    sourceType: row.source_type,
    approvedRoot: row.approved_root,
    status: row.status,
  };
}

export async function readLedger(database: DatabaseClient): Promise<readonly SealedEvent[]> {
  const result = await database.query<EventRow>('SELECT * FROM canon.event ORDER BY seq');
  return result.rows.map(eventFromRow);
}

// Verifies the ledger integrity that the session can observe. Every event
// seals its own hash over its sequence, its prior hash, and its content, so
// recomputing that hash detects any tampering of a visible row. The links
// are checked where they can be: a prior hash that names a visible event
// must name an earlier one. A prior hash that names no visible event is not
// a defect — row-level security shows one tenant's slice, and the writing
// session's head can sit outside it — so it is tolerated, as it was before
// the sequence became one shared allocator (migration 042).
export async function verifyStoredLedger(database: DatabaseClient): Promise<boolean> {
  return (await walkStoredLedger(database)).ok;
}

// The same tolerant walk, with the first event that breaks it and the rule
// it breaks, so a check that fails can name where, and the last event that
// it read of one tenant, so a check can verify only the events after it
// (design LC, slice LC5). An owner's release excuses an event from the hash
// rule (slice LC6): the hash exceptions that the caller knows excuse each
// event that they name exactly, by its sequence, its hash, its stored prior
// hash and the digest of its stored content, so a released event does not
// hold its tenant again at a fallback to this walk. The tolerant walk
// already passes the link that a link exception names.
export async function walkStoredLedger(database: DatabaseClient, tenant?: string, exceptions: readonly ChainException[] = []): Promise<
  | { readonly ok: true; readonly events: number; readonly head: ChainHead | null; readonly last: ChainHead | null }
  | { readonly ok: false; readonly brokenAt: bigint; readonly rule: ChainRule }
> {
  const excused = new Map(exceptions.filter((one) => one.rule === 'hash').map((one) => [one.sequence, one]));
  const hashExcused = (event: SealedEvent, version: number): boolean => {
    const held = excused.get(event.sequence);
    return held !== undefined && held.rule === 'hash' && held.hash === event.hash && held.previous === event.previousHash
      && held.content === storedEventDigest({ ...event, canonicalFormVersion: version });
  };
  const result = await database.query<EventRow & { tenant_id?: string }>('SELECT * FROM canon.event ORDER BY seq');
  return walkLedgerRows(result.rows, tenant, hashExcused);
}

// The tolerant walk of the events after one verified event (owner,
// 2026-12-10, #907): the first row must be that event, with its hash, and
// each later row passes the rules of walkStoredLedger. A link to an event at
// or before the anchor names an earlier event, so the segment needs no older
// row. An anchor that no row holds with its hash is 'anchor'.
export async function walkStoredLedgerAfter(database: DatabaseClient, anchor: ChainHead): Promise<
  | { readonly ok: true; readonly events: number; readonly last: ChainHead }
  | { readonly ok: false; readonly brokenAt: bigint; readonly rule: ChainRule | 'anchor' }
> {
  const result = await database.query<EventRow & { tenant_id?: string }>(
    'SELECT * FROM canon.event WHERE seq >= $1 ORDER BY seq', [anchor.sequence.toString()],
  );
  const first = result.rows[0];
  if (first === undefined || BigInt(first.seq) !== anchor.sequence || first.hash !== anchor.hash) {
    return { ok: false, brokenAt: anchor.sequence, rule: 'anchor' };
  }
  const walked = walkLedgerRows(result.rows.slice(1), undefined, () => false);
  if (!walked.ok) return walked;
  return { ok: true, events: walked.events, last: walked.last ?? anchor };
}

function walkLedgerRows(
  rows: readonly (EventRow & { tenant_id?: string })[],
  tenant: string | undefined,
  hashExcused: (event: SealedEvent, version: number) => boolean,
):
  | { readonly ok: true; readonly events: number; readonly head: ChainHead | null; readonly last: ChainHead | null }
  | { readonly ok: false; readonly brokenAt: bigint; readonly rule: ChainRule } {
  const sequenceByHash = new Map<string, bigint>();
  let previousSequence: bigint | null = null;
  let head: ChainHead | null = null;
  let last: ChainHead | null = null;
  for (const row of rows) {
    let event: SealedEvent;
    try {
      event = eventFromRow(row);
    } catch {
      return { ok: false, brokenAt: BigInt(row.seq), rule: 'hash' };
    }
    // The visible order rises; a repeated or falling sequence is corruption
    // in any view.
    if (previousSequence !== null && event.sequence <= previousSequence) {
      return { ok: false, brokenAt: event.sequence, rule: 'order' };
    }
    let sealed: boolean;
    try {
      sealed = computeEventHash(event.sequence, event.previousHash, event, row.canonical_form_version) === event.hash;
    } catch {
      sealed = false;
    }
    if (!sealed && !hashExcused(event, Number(row.canonical_form_version))) return { ok: false, brokenAt: event.sequence, rule: 'hash' };
    if (event.previousHash !== null) {
      const linked = sequenceByHash.get(event.previousHash);
      if (linked !== undefined && linked >= event.sequence) return { ok: false, brokenAt: event.sequence, rule: 'link' };
    }
    sequenceByHash.set(event.hash, event.sequence);
    previousSequence = event.sequence;
    if (tenant !== undefined && row.tenant_id === tenant) head = { sequence: event.sequence, hash: event.hash };
    last = { sequence: event.sequence, hash: event.hash };
  }
  return { ok: true, events: rows.length, head, last };
}

// What the strict walk of one tenant found: a chain rule that an event
// breaks, a witnessed head whose event now holds another hash, or a
// witnessed head with no event.
export type TenantLedgerFinding = ChainRule | 'witness' | 'witness-missing';

export type TenantLedgerVerification =
  | { readonly ok: true; readonly events: number; readonly head: ChainHead | null }
  | { readonly ok: false; readonly brokenAt: bigint; readonly finding: TenantLedgerFinding };

const LEDGER_WALK_BATCH = 10_000;

export function storedEventFromRow(row: EventRow): StoredEvent {
  return { ...eventFromRow(row), canonicalFormVersion: Number(row.canonical_form_version) };
}

// A stored time as the ledger walks read it: the instant, or, for a time
// that no instant states, the value that the driver gave behind
// UNREADABLE_TIME_MARK, so the row stays an event of the chain that seals
// nothing (a hash break at its sequence) and that an owner's hash exception
// can name by its content digest.
function ledgerTime(value: unknown): string {
  try {
    return instant(value as Date | string);
  } catch {
    return `${UNREADABLE_TIME_MARK}${value instanceof Date ? `date:${String(value.getTime())}` : `${typeof value}:${String(value)}`}`;
  }
}

// The event of a row for the ledger walks and checks (slice LC6). Unlike
// storedEventFromRow, a time that no instant states does not stop the read.
export function ledgerEventFromRow(row: EventRow): StoredEvent {
  return {
    ...eventFromRow({ ...row, recorded_at: new Date(0), valid_from: new Date(0) }),
    recordedAt: ledgerTime(row.recorded_at),
    validFrom: ledgerTime(row.valid_from),
    canonicalFormVersion: Number(row.canonical_form_version),
  };
}

// The witnessed heads in rising order, one for each sequence. Two heads that
// name one sequence with two hashes contradict each other.
function orderedWitness(witness: readonly ChainHead[]): readonly ChainHead[] {
  const bySequence = new Map<bigint, ChainHead>();
  for (const head of witness) {
    if (typeof head.sequence !== 'bigint' || head.sequence <= 0n
      || typeof head.hash !== 'string' || !/^[0-9a-f]{64}$/u.test(head.hash)) {
      throw new LedgerRuleViolation('A witnessed head must name a positive sequence and the hash of its event.');
    }
    const held = bySequence.get(head.sequence);
    if (held !== undefined && held.hash !== head.hash) {
      throw new LedgerRuleViolation('Two witnessed heads name one sequence with two hashes.');
    }
    bySequence.set(head.sequence, { sequence: head.sequence, hash: head.hash });
  }
  return [...bySequence.values()].sort((left, right) => (left.sequence < right.sequence ? -1 : 1));
}

// The strict walk of the session tenant's chain (design LC, slice LC1). It
// reads the tenant's events in batches, verifies each batch from the event
// before it with the strict rule, and compares each witnessed head with the
// event at its sequence. It reports the first finding in sequence order.
// The read names the tenant, as row-level security does, so a session that
// bypasses the policy walks the same chain, and an event moved to another
// tenant leaves a break in both chains. Every operator in the read is named
// in pg_catalog, so a search_path that puts another schema first does not
// change a comparison. The caller gives the transaction: a snapshot for a
// walk on its own, or the canonical transaction of a write.
export async function verifyTenantLedger(database: DatabaseClient, input: {
  readonly exceptions: readonly ChainException[];
  readonly witness: readonly ChainHead[];
  readonly batchSize?: number;
}): Promise<TenantLedgerVerification> {
  const batchSize = input.batchSize ?? LEDGER_WALK_BATCH;
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) throw new Error('The ledger walk batch must be a positive whole number.');
  // The bound tenant, read with a qualified function: no session state may
  // point the walk at another tenant. An unbound session is refused.
  const bound = await database.query<{ tenant: string | null }>(
    "SELECT pg_catalog.current_setting('app.tenant_id', true) AS tenant",
  );
  const tenant = bound.rows[0]?.tenant ?? null;
  if (tenant === null || tenant === '') throw new Error('The session has no bound tenant.');
  const witness = orderedWitness(input.witness);
  let pending = 0;
  let anchor: ChainHead | null = null;
  let events = 0;
  for (;;) {
    const result = await database.query<EventRow>(
      `SELECT seq, type, payload, recorded_at, valid_from, actor_principal, actor_agent,
              policy_epoch, canonical_form_version, prev_hash, hash
         FROM canon.event
        WHERE tenant_id OPERATOR(pg_catalog.=) $1::pg_catalog.text
          AND seq OPERATOR(pg_catalog.>) $2::pg_catalog.int8
        ORDER BY seq
        LIMIT $3`,
      [tenant, (anchor?.sequence ?? 0n).toString(), batchSize],
    );
    // A row that does not convert to an event cannot seal its content: a
    // hash break at its sequence, as in the tolerant walk and the ledger
    // function. The rows before it are verified first.
    const batch: StoredEvent[] = [];
    let unreadable: bigint | null = null;
    for (const row of result.rows) {
      try {
        batch.push(ledgerEventFromRow(row));
      } catch {
        unreadable = BigInt(row.seq);
        break;
      }
    }
    const last = unreadable === null && result.rows.length < batchSize;
    const chain = verifyChainSegment(batch, anchor, input.exceptions);
    // The first witnessed head that this batch contradicts. A head at or
    // below the last event read must be one of the events; past the last
    // batch, no event can hold it. Past an unreadable row, the row decides.
    const hashBySequence = new Map(batch.map((event) => [event.sequence, event.hash]));
    const reach = unreadable !== null ? unreadable - 1n : last ? null : batch[batch.length - 1]?.sequence ?? null;
    let witnessed: { readonly brokenAt: bigint; readonly finding: TenantLedgerFinding } | null = null;
    while (witnessed === null && pending < witness.length) {
      const head = witness[pending] as ChainHead;
      if (reach !== null && head.sequence > reach) break;
      const held = hashBySequence.get(head.sequence);
      if (held === undefined) witnessed = { brokenAt: head.sequence, finding: 'witness-missing' };
      else if (held !== head.hash) witnessed = { brokenAt: head.sequence, finding: 'witness' };
      else pending += 1;
    }
    if (!chain.ok) {
      return witnessed !== null && witnessed.brokenAt < chain.brokenAt
        ? { ok: false, ...witnessed }
        : { ok: false, brokenAt: chain.brokenAt, finding: chain.rule };
    }
    if (witnessed !== null) return { ok: false, ...witnessed };
    if (unreadable !== null) return { ok: false, brokenAt: unreadable, finding: 'hash' };
    events += batch.length;
    anchor = chain.head;
    if (last) return { ok: true, events, head: anchor };
  }
}

export async function deleteArtifact(input: {
  readonly database: { transaction<T>(callback: (transaction: DatabaseTransaction) => Promise<T>): Promise<T> };
  readonly artifactId: string;
  readonly reason: string;
  readonly actorPrincipal: string;
  readonly now: string;
  // Move 138: when the content may be erased. Absent means never, which is
  // what every deletion before this move meant.
  readonly retainUntil?: string;
}): Promise<bigint> {
  if (input.reason.trim() === '') throw new Error('The deletion reason must not be empty.');
  if (credentialCandidateCount(input.reason) > 0) throw new Error('The deletion reason contains a credential candidate.');
  return input.database.transaction(async (transaction) => {
    // The lock comes before the state check, so a concurrent restore or
    // erasure of this artifact cannot act between the check and the append.
    await lockTenantLedger(transaction);
    const found = await transaction.query<{ deleted_seq: number | bigint | null }>(
      'SELECT deleted_seq FROM canon.artifact WHERE artifact_id = $1',
      [input.artifactId],
    );
    const row = found.rows[0];
    if (row === undefined) throw new Error('The artifact does not exist.');
    if (row.deleted_seq !== null) throw new Error('The artifact is already deleted.');
    // The reason stays out of the ledger, which keeps each payload for good:
    // the deletion record holds it, and an erasure blanks it there.
    const event = await appendEvent(transaction, {
      type: 'object_deleted',
      payload: { artifact_id: input.artifactId },
      recordedAt: input.now,
      validFrom: input.now,
      actorPrincipal: input.actorPrincipal,
      actorAgent: null,
      policyEpoch: 1n,
    });
    await transaction.query(
      `UPDATE canon.artifact
       SET deleted_seq = $2, lifecycle_state = 'ARCHIVED'
       WHERE artifact_id = $1`,
      [input.artifactId, event.sequence],
    );
    // A memory's key is held by a unique index over the active records, so a
    // deletion has to end the memory's lifecycle too, or the key stays taken
    // by a record nobody can read. The prior state travels with the deletion
    // record: a restore puts back what was there, not always 'active'.
    const priorState = (await transaction.query<{ state: string }>(
      'SELECT state FROM canon.memory_record WHERE artifact_id = $1 FOR UPDATE',
      [input.artifactId],
    )).rows[0]?.state ?? null;
    if (priorState !== null) {
      await transaction.query(
        `UPDATE canon.memory_record SET state = 'deleted' WHERE artifact_id = $1`,
        [input.artifactId],
      );
      await transaction.query(
        `INSERT INTO canon.memory_state_history(artifact_id, state, event_seq, reason)
         VALUES ($1, 'deleted', $2, $3)`,
        [input.artifactId, event.sequence, input.reason],
      );
    }
    await transaction.query(
      `INSERT INTO canon.deletion_record(
        deletion_id, artifact_id, reason, event_seq, created_at, retain_until, prior_memory_state
      ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        `del_${event.sequence.toString()}`, input.artifactId, input.reason,
        event.sequence, input.now, input.retainUntil ?? null, priorState,
      ],
    );
    // The cross-tenant schedule (migration 047). Only a deletion with a stated
    // window is scheduled; a deletion with none was never promised an erasure.
    if (input.retainUntil !== undefined) {
      await transaction.query(
        `INSERT INTO canon.erasure_schedule(artifact_id, tenant_id, retain_until)
         VALUES ($1, current_setting('app.tenant_id', true), $2)
         ON CONFLICT (artifact_id) DO UPDATE SET retain_until = EXCLUDED.retain_until`,
        [input.artifactId, input.retainUntil],
      );
    }
    return event.sequence;
  });
}

// Move 138: the inverse of deleteArtifact. It clears the tombstone and says
// so in the ledger; the deletion record stays, because the fact that this was
// deleted once and brought back is part of the history, not a mistake to
// tidy away.
//
// It refuses once the content is erased. There is nothing to restore then,
// and pretending otherwise would put an empty memory back into search.
export async function restoreArtifact(input: {
  readonly database: { transaction<T>(callback: (transaction: DatabaseTransaction) => Promise<T>): Promise<T> };
  readonly artifactId: string;
  readonly reason: string;
  readonly actorPrincipal: string;
  readonly now: string;
}): Promise<bigint> {
  if (input.reason.trim() === '') throw new Error('The restore reason must not be empty.');
  if (credentialCandidateCount(input.reason) > 0) throw new Error('The restore reason contains a credential candidate.');
  return input.database.transaction(async (transaction) => {
    // The lock comes before the state check. Without it, an erasure that
    // read the deleted state first could blank this artifact after the
    // restore commits, because its open deletion record still matches.
    await lockTenantLedger(transaction);
    const found = await transaction.query<{ deleted_seq: number | bigint | null; erased: number | null }>(
      `SELECT artifact.deleted_seq,
              (SELECT 1 FROM canon.deletion_record record
                WHERE record.artifact_id = artifact.artifact_id AND record.erased_seq IS NOT NULL
                LIMIT 1) AS erased
         FROM canon.artifact artifact WHERE artifact.artifact_id = $1`,
      [input.artifactId],
    );
    const row = found.rows[0];
    if (row === undefined) throw new Error('The artifact does not exist.');
    if (row.deleted_seq === null) throw new Error('The artifact is not deleted.');
    if (row.erased !== null) throw new Error('The artifact content is erased and cannot be restored.');
    // The reason stays out of the ledger: a memory keeps it in its state
    // history, and another artifact does not keep it.
    const event = await appendEvent(transaction, {
      type: 'object_restored',
      payload: { artifact_id: input.artifactId },
      recordedAt: input.now,
      validFrom: input.now,
      actorPrincipal: input.actorPrincipal,
      actorAgent: null,
      policyEpoch: 1n,
    });
    // A restore never clears a quarantine: only the release does. It does not
    // refuse either, because the release needs a restored artifact.
    await transaction.query(
      `UPDATE canon.artifact
       SET deleted_seq = NULL,
           lifecycle_state = CASE WHEN security_status = 'QUARANTINED' THEN 'QUARANTINED' ELSE 'PUBLISHED' END
       WHERE artifact_id = $1`,
      [input.artifactId],
    );
    // The deletion is over, and its record says so. An open record would be
    // picked up by the purge when its original window passed, and erase a
    // memory somebody deliberately brought back.
    const closed = await transaction.query<{ prior_memory_state: string | null }>(
      `UPDATE canon.deletion_record SET restored_seq = $2
        WHERE artifact_id = $1 AND erased_seq IS NULL AND restored_seq IS NULL
        RETURNING prior_memory_state`,
      [input.artifactId, event.sequence],
    );
    // Back to the state the memory was in, which is not always 'active': a
    // deleted revision of a corrected memory returns as the revision it was.
    const priorState = closed.rows[0]?.prior_memory_state ?? null;
    if (priorState !== null) {
      await transaction.query(
        `UPDATE canon.memory_record SET state = $2 WHERE artifact_id = $1 AND state = 'deleted'`,
        [input.artifactId, priorState],
      );
      await transaction.query(
        `INSERT INTO canon.memory_state_history(artifact_id, state, event_seq, reason)
         VALUES ($1, $2, $3, $4)`,
        [input.artifactId, priorState, event.sequence, input.reason],
      );
    }
    await transaction.query('DELETE FROM canon.erasure_schedule WHERE artifact_id = $1', [input.artifactId]);
    return event.sequence;
  });
}

// Move 138: erasure. It removes what the ledger points at and never the
// ledger — the event chain and the artifact row survive, so the record that
// this existed and was erased can still be read.
//
// The blob is not this function's to remove: it is content-addressed, so the
// caller proves no surviving artifact shares the address first. Here the text
// goes, in the two places the store keeps it.
export async function eraseArtifactContent(input: {
  readonly database: { transaction<T>(callback: (transaction: DatabaseTransaction) => Promise<T>): Promise<T> };
  readonly artifactId: string;
  readonly actorPrincipal: string;
  readonly now: string;
}): Promise<bigint> {
  return input.database.transaction(async (transaction) => {
    // The lock comes before the state check, so a restore that commits
    // first makes this check refuse, and no live artifact loses its content.
    await lockTenantLedger(transaction);
    const found = await transaction.query<{ deleted_seq: number | bigint | null }>(
      'SELECT deleted_seq FROM canon.artifact WHERE artifact_id = $1',
      [input.artifactId],
    );
    const row = found.rows[0];
    if (row === undefined) throw new Error('The artifact does not exist.');
    if (row.deleted_seq === null) throw new Error('The artifact is not deleted.');
    const event = await appendEvent(transaction, {
      type: 'object_erased',
      payload: { artifact_id: input.artifactId },
      recordedAt: input.now,
      validFrom: input.now,
      actorPrincipal: input.actorPrincipal,
      actorAgent: null,
      policyEpoch: 1n,
    });
    // The title goes with the body: a title is a sentence a person wrote.
    // The address and the links go too (the review of Move 192): the address
    // of a vault note is its path, and a path often holds the note's title.
    await transaction.query(
      `UPDATE canon.document_version SET title = '', body = '', source_url = '', links = '[]'::jsonb
        WHERE artifact_id = $1`,
      [input.artifactId],
    );
    // The inventory of a local source keeps the path of each file. The
    // source record keeps the revision without a path, so a sync still finds
    // that the file holds a deleted record's content (Move 214).
    await transaction.query(
      'DELETE FROM canon.local_source_inventory WHERE artifact_id = $1',
      [input.artifactId],
    );
    await transaction.query(
      `UPDATE canon.evidence_block SET text = '' WHERE document_id IN (
         SELECT document_id FROM canon.document_version WHERE artifact_id = $1)`,
      [input.artifactId],
    );
    // Source metadata is whatever the source gave us about the thing, which
    // on an interaction memory is the statement's own surroundings.
    await transaction.query(
      `UPDATE canon.artifact SET native_metadata = '{}'::jsonb WHERE artifact_id = $1`,
      [input.artifactId],
    );
    await transaction.query(
      `UPDATE canon.deletion_record SET erased_seq = $2 WHERE artifact_id = $1 AND erased_seq IS NULL`,
      [input.artifactId, event.sequence],
    );
    // A reason is a sentence a person wrote too. A correction needs a change
    // reason while it names its prior, so each reason gets one fixed word.
    await transaction.query(`UPDATE canon.deletion_record SET reason = 'erased' WHERE artifact_id = $1`, [input.artifactId]);
    await transaction.query(
      `UPDATE canon.memory_state_history SET reason = 'erased' WHERE artifact_id = $1 AND reason IS NOT NULL`,
      [input.artifactId],
    );
    await transaction.query(
      `UPDATE canon.memory_review_keep SET reason = 'erased' WHERE artifact_id = $1`,
      [input.artifactId],
    );
    // A correction also copied its change reason onto the superseded row of
    // its prior, which can outlive this erasure.
    await transaction.query(
      `UPDATE canon.memory_state_history history SET reason = 'erased'
         FROM canon.memory_record memory
        WHERE memory.artifact_id = $1 AND history.artifact_id = memory.prior_artifact_id
          AND history.state = 'superseded' AND history.event_seq > memory.created_seq
          AND history.reason = memory.change_reason`,
      [input.artifactId],
    );
    await transaction.query(
      `UPDATE canon.memory_record SET change_reason = 'erased' WHERE artifact_id = $1 AND change_reason IS NOT NULL`,
      [input.artifactId],
    );
    // Move 185: the derived copies go with the canonical bytes. Erasure blanked
    // four canonical tables and touched no derived table, so a purged record
    // kept its text in the search projection and in any model summary written
    // from it, and its vector in the embedding projection. Derived data is
    // rebuildable, so deleting these rows loses nothing that canonical data
    // cannot produce again; what it does lose is the copy of a thing a person
    // asked to have erased.
    for (const statement of [
      'DELETE FROM derived.search_document WHERE artifact_id = $1',
      'DELETE FROM derived.embedding_document WHERE artifact_id = $1',
      'DELETE FROM derived.artifact_summary WHERE artifact_id = $1',
      // An alias points at a node, so it goes first or the delete is refused.
      `DELETE FROM derived.context_alias alias
       USING derived.context_node node
       WHERE alias.generation_id = node.generation_id AND alias.node_id = node.node_id
         AND node.artifact_id = $1`,
      'DELETE FROM derived.context_node WHERE artifact_id = $1',
      // The link index (Move 217) holds the raw targets of the text, a path
      // or a name that the person wrote, and a vault note's own name. The
      // artifact id is the key of canon.artifact, so these deletes reach the
      // rows of this artifact only. The event above holds the tenant ledger
      // lock, and every write of the link index must take that lock first,
      // so no link write that read the note before this erasure can commit
      // its rows after it.
      'DELETE FROM derived.document_link WHERE artifact_id = $1',
      'DELETE FROM derived.document_link_state WHERE artifact_id = $1',
    ]) {
      await transaction.query(statement, [input.artifactId]);
    }
    // A family summary is written from its members, so one rooted at this
    // artifact or naming it as a contributor goes with it rather than being
    // left to describe what is gone.
    await transaction.query(
      `DELETE FROM derived.family_summary
       WHERE root_artifact_id = $1 OR contributor_artifact_ids @> to_jsonb($1::text)`,
      [input.artifactId],
    );
    // Nothing left to schedule.
    await transaction.query('DELETE FROM canon.erasure_schedule WHERE artifact_id = $1', [input.artifactId]);
    return event.sequence;
  });
}

/**
 * The artifact and its provenance descendants, sorted. A closure past the
 * node limit refuses, so a caller never quarantines part of it.
 */
export async function quarantineClosureArtifactIds(
  transaction: DatabaseTransaction,
  artifactId: string,
  maximumNodes = 10_000,
): Promise<readonly string[]> {
  const rows = await transaction.query<{
    from_kind: string;
    from_id: string;
    to_kind: string;
    to_id: string;
    edge_type: string;
  }>('SELECT from_kind, from_id, to_kind, to_id, edge_type FROM canon.provenance_edge');
  const nodeKinds = new Set<string>(PROVENANCE_NODE_KINDS);
  const edgeTypes = new Set<string>(EDGE_TYPES);
  const edges: OrientedEdge[] = rows.rows.map((row) => {
    if (!nodeKinds.has(row.from_kind) || !nodeKinds.has(row.to_kind) || !edgeTypes.has(row.edge_type)) {
      throw new Error('The provenance graph has an unknown value. Quarantine did not start.');
    }
    return {
      from: { kind: row.from_kind as NodeKind, id: row.from_id },
      to: { kind: row.to_kind as NodeKind, id: row.to_id },
      edgeType: row.edge_type as EdgeType,
    };
  });
  const closure = closureOver(edges, { kind: 'artifact', id: artifactId }, 'descendants', maximumNodes);
  if (closure.truncated) {
    throw new Error('The provenance closure exceeds the quarantine limit. No artifact changed.');
  }
  return [...new Set([
    artifactId,
    ...closure.nodes.filter((node) => node.kind === 'artifact').map((node) => node.id),
  ])].sort();
}

/**
 * Marks the artifacts quarantined under the sequence of the event that names
 * them. A deleted one is marked too and stays deleted, so its restore brings
 * it back in quarantine (issue #497).
 */
export async function markArtifactsQuarantined(
  transaction: DatabaseTransaction,
  artifactIds: readonly string[],
  eventSequence: bigint,
): Promise<void> {
  for (const artifactId of artifactIds) {
    await transaction.query(
      `UPDATE canon.artifact
       SET lifecycle_state = CASE WHEN deleted_seq IS NULL THEN 'QUARANTINED' ELSE lifecycle_state END,
           security_status = 'QUARANTINED'
       WHERE artifact_id = $1 AND created_seq <= $2`,
      [artifactId, eventSequence],
    );
  }
}

export async function quarantineArtifactClosure(input: {
  readonly database: { transaction<T>(callback: (transaction: DatabaseTransaction) => Promise<T>): Promise<T> };
  readonly artifactId: string;
  readonly reason: string;
  readonly actorPrincipal: string;
  readonly now: string;
  readonly maximumNodes?: number;
}): Promise<readonly string[]> {
  if (input.reason.trim() === '') throw new Error('The quarantine reason must not be empty.');
  return input.database.transaction(async (transaction) => {
    // The lock comes before the closure read, so a capture that is under way
    // cannot add a descendant that the event does not name.
    await lockTenantLedger(transaction);
    // A deleted record too, so nobody restores it only to contain it (#1361).
    const root = await transaction.query<{ artifact_id: string }>(
      'SELECT artifact_id FROM canon.artifact WHERE artifact_id = $1',
      [input.artifactId],
    );
    if (root.rows.length === 0) throw new Error('The artifact is not available.');
    const artifactIds = await quarantineClosureArtifactIds(
      transaction, input.artifactId, input.maximumNodes,
    );
    const event = await appendEvent(transaction, {
      type: 'resource_quarantined',
      // The reason stays out of the ledger; Mana does not keep it.
      payload: {
        artifact_id: input.artifactId,
        affected_artifact_ids: artifactIds,
      },
      recordedAt: input.now,
      validFrom: input.now,
      actorPrincipal: input.actorPrincipal,
      actorAgent: null,
      policyEpoch: 1n,
    });
    await markArtifactsQuarantined(transaction, artifactIds, event.sequence);
    return artifactIds;
  });
}
