import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { link, open, readFile, stat, statfs, unlink, type FileHandle } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { CANONICAL_MIGRATIONS, type Migration } from './migrations.ts';
import { rebuildContextProjection } from '../context/projection.ts';
import { beforeUpgrade } from './before-upgrade.ts';
import { storeOpenElsewhereMessage } from './store-lock-message.ts';
import { createHeldFile, listenForLock, livenessPath, probeHeldFile, probeLiveness, type Liveness } from './lock-liveness.ts';
import { currentBoot, flockToken, fromAnotherBoot, lockToken, parseLockToken } from './state-lock-token.ts';

export type QueryResult<T> = { readonly rows: T[] };

export type DatabaseClient = {
  query<T>(sql: string, params?: unknown[]): Promise<QueryResult<T>>;
  exec(sql: string): Promise<unknown>;
};

export type DatabaseTransaction = DatabaseClient;

export type TransactionOptions = {
  // One snapshot for every statement of the transaction, and no write: a
  // write inside it fails with SQLSTATE 25006 (slice P1, design P).
  readonly snapshot?: true;
  // A statement timeout for this transaction alone, in milliseconds. It ends
  // at COMMIT and at ROLLBACK, as the bound tenant does (slice P2, design P).
  readonly statementTimeoutMs?: number;
};

// The local statement timeout that a transaction names, or undefined. Both
// handles read it here, so a value that is not a positive whole number of
// milliseconds is refused before any statement runs.
export function localStatementTimeout(options: TransactionOptions | undefined): number | undefined {
  const value = options?.statementTimeoutMs;
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error('The statement timeout must be a positive whole number of milliseconds.');
  }
  return value;
}

// The SQLSTATEs of a server bound that ended a statement or a session
// (slice P3, design P): statement_timeout and a cancel (57014),
// idle_in_transaction_session_timeout (25P03), transaction_timeout (25P04).
const STORE_TIMEOUT_SQLSTATES: ReadonlySet<string> = new Set(['57014', '25P03', '25P04']);

export function isStoreTimeout(error: unknown): boolean {
  const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === 'string' && STORE_TIMEOUT_SQLSTATES.has(code);
}

// The code of an error that the database, the network or the disk raised: a
// SQLSTATE such as 53300, or a Node code such as ECONNRESET. The text of such an
// error is not ours and can name a path, a table or a value.
export function storeErrorCode(error: unknown): string | null {
  const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === 'string' && /^(?:[0-9A-Z]{5}|E[A-Z0-9_]{2,39})$/u.test(code) ? code : null;
}

export const isStoreFull = (code: string | null): boolean => code === '53100' || code === 'ENOSPC' || code === 'EDQUOT';

// A connection, rollback, resource or shutdown SQLSTATE (classes 08, 40, 53 and
// 57P01 to 57P03) or a dropped connection: a retry can help.
export const TRANSIENT_STORE_CODE = /^(?:08[0-9A-Z]{3}|40[0-9A-Z]{3}|53[0-9A-Z]{3}|57P0[1-3]|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN)$/u;

// A store timeout that ended a call after a transaction of that call
// appended a ledger event and committed. Canonical data of the call is
// stored, so the caller must not send the call again as if nothing were
// stored. The SQLSTATE stays on the error, so isStoreTimeout still holds.
export class StoreTimeoutAfterCommit extends Error {
  readonly code: string;

  constructor(code: string) {
    super('A store timeout ended the call after a canonical change of the call committed.');
    this.name = 'StoreTimeoutAfterCommit';
    this.code = code;
  }
}

// The transactions that appended a ledger event (appendEvent), and the
// record of one call: whether one of them committed in it. Every mutation
// of canonical data appends an event, so a committed one is a stored
// canonical change. A transaction that took the ledger lock and appended
// nothing is not one.
const changingTransactions = new WeakSet<object>();
const commitRecords = new AsyncLocalStorage<{ canonicalCommitted: boolean }>();

// What each changing transaction appended: the tenant whose chain it
// appended to, as the stored row states it (null when it appended to two, or
// when a row named none), and the event types it appended.
export type AppendedEvents = { readonly tenant: string | null; readonly types: ReadonlySet<string> };

const appended = new WeakMap<object, { tenant: string | null | undefined; readonly types: Set<string> }>();

export function markCanonicalChange(transaction: object, tenant?: string, type?: string): void {
  changingTransactions.add(transaction);
  const held = appended.get(transaction) ?? { tenant: undefined, types: new Set<string>() };
  // A row that names no tenant leaves the transaction with none.
  held.tenant = tenant === undefined ? null : held.tenant === undefined || held.tenant === tenant ? tenant : null;
  if (type !== undefined) held.types.add(type);
  appended.set(transaction, held);
}

// A check of the ledger inside each transaction that appended an event
// (design LC, slice LC5). It runs after the last statement of the caller and
// before COMMIT, while the transaction still holds the tenant ledger lock of
// its first append; a check that throws rolls the transaction back. The
// tenant is the one the appended rows name, or null, which a check must
// refuse. afterCommit runs once the COMMIT succeeded. A scope sets the check
// for the transactions that run inside it; a transaction outside every scope
// runs the default check of the process, when the process installed one.
// beforeBegin, when set, runs before BEGIN of a transaction outside every
// scope (prepareCommitCheck).
export type CommitCheck = {
  readonly beforeBegin?: () => Promise<void>;
  readonly beforeCommit: (transaction: DatabaseTransaction, events: AppendedEvents) => Promise<void>;
  readonly afterCommit: (transaction: object) => void;
};

const NO_CHECK = 'none';
const commitChecks = new AsyncLocalStorage<CommitCheck | typeof NO_CHECK>();
let defaultCommitCheck: CommitCheck | null = null;

export async function withCommitCheck<T>(check: CommitCheck, action: () => Promise<T>): Promise<T> {
  return commitChecks.run(check, action);
}

// Runs an action outside every commit check, the default one included: the
// hold that a failed check places must not be checked again.
export async function withoutCommitCheck<T>(action: () => Promise<T>): Promise<T> {
  return commitChecks.run(NO_CHECK, action);
}

// The check of every changing transaction that runs outside a scope (the
// hosted entry installs the refusal of a held tenant's writes); null removes it.
export function useDefaultCommitCheck(check: CommitCheck | null): void {
  defaultCommitCheck = check;
}

// The refusal of a read-only process (company edition with a missing, bad
// or lapsed licence). It runs in every changing transaction, inside a scope
// too, before the ledger check; null removes it.
let writeRefusal: ((types: ReadonlySet<string>) => void) | null = null;

export function useWriteRefusal(refusal: ((types: ReadonlySet<string>) => void) | null): void {
  writeRefusal = refusal;
}

function activeCommitCheck(): CommitCheck | null {
  const scoped = commitChecks.getStore();
  if (scoped === NO_CHECK) return null;
  return scoped ?? defaultCommitCheck;
}

// Each engine calls this before it opens a transaction, never inside one: a
// slow read of the default check then never holds the ledger lock. A scope
// and withoutCommitCheck run no step; only the default check of the process does.
export async function prepareCommitCheck(): Promise<void> {
  if (commitChecks.getStore() !== undefined) return;
  await defaultCommitCheck?.beforeBegin?.();
}

// Each engine calls this after the caller's last statement and before COMMIT.
export async function runCommitCheck(transaction: DatabaseTransaction): Promise<void> {
  if (!changingTransactions.has(transaction)) return;
  const held = appended.get(transaction);
  writeRefusal?.(held?.types ?? new Set());
  const check = activeCommitCheck();
  if (check === null) return;
  await check.beforeCommit(transaction, { tenant: held?.tenant ?? null, types: held?.types ?? new Set() });
}

// Each engine calls this after a COMMIT succeeded.
export function noteTransactionCommitted(transaction: object): void {
  if (!changingTransactions.has(transaction)) return;
  activeCommitCheck()?.afterCommit(transaction);
  const record = commitRecords.getStore();
  if (record !== undefined) record.canonicalCommitted = true;
}

// Runs one call and records its canonical commits. A store timeout after
// such a commit is rethrown as StoreTimeoutAfterCommit; every other outcome
// passes through unchanged.
export async function withCommitRecord<T>(action: () => Promise<T>): Promise<T> {
  const record = { canonicalCommitted: false };
  try {
    return await commitRecords.run(record, action);
  } catch (error) {
    if (record.canonicalCommitted && isStoreTimeout(error) && !(error instanceof StoreTimeoutAfterCommit)) {
      throw new StoreTimeoutAfterCommit((error as { code: string }).code);
    }
    throw error;
  }
}

// The mode of a snapshot transaction. The server handle puts it in its
// BEGIN, because Postgres refuses an isolation level after any query; the
// PGlite handle sets it as the first statement of its transaction.
export const SNAPSHOT_TRANSACTION_MODE = 'ISOLATION LEVEL REPEATABLE READ READ ONLY';

export type DatabaseHandle = DatabaseClient & {
  transaction<T>(
    callback: (transaction: DatabaseTransaction) => Promise<T>,
    options?: TransactionOptions,
  ): Promise<T>;
  close(): Promise<void>;
};

export type DatabaseRuntime = {
  readonly path: string;
  readonly tenant: string;
  readonly database: DatabaseHandle;
  readonly run: <T>(action: () => Promise<T>) => Promise<T>;
  readonly close: () => Promise<void>;
};

type HeldDatabaseRuntime = DatabaseRuntime & { readonly lease: DatabaseHandle };
const runtimeStorage = new AsyncLocalStorage<HeldDatabaseRuntime>();

export const LOCAL_TENANT_ID = 'tenant:local';

export function isServerDatabaseTarget(target: string): boolean {
  return /^postgres(?:ql)?:\/\//iu.test(target);
}

// Each runtime loads only its engine: the PGlite module stays out of a
// server-only bundle, and the pg module stays off the local path.
async function pgliteModule(): Promise<{
  PGlite: typeof import('@electric-sql/pglite').PGlite;
  vector: typeof import('@electric-sql/pglite-pgvector').vector;
}> {
  const [{ PGlite }, { vector }] = await Promise.all([
    import('@electric-sql/pglite'),
    import('@electric-sql/pglite-pgvector'),
  ]);
  return { PGlite, vector };
}

type PGliteDatabase = InstanceType<Awaited<ReturnType<typeof pgliteModule>>['PGlite']>;

export function unknownMigrationIds(
  appliedIds: readonly string[],
  migrations: readonly Migration[],
): readonly string[] {
  const known = new Set(migrations.map((migration) => migration.id));
  return appliedIds.filter((id) => !known.has(id));
}

export async function applyMigrations(
  database: DatabaseHandle,
  migrations: readonly Migration[] = CANONICAL_MIGRATIONS,
): Promise<readonly string[]> {
  await database.exec(`
    CREATE SCHEMA IF NOT EXISTS canon;
    CREATE TABLE IF NOT EXISTS canon.schema_migration (
      id text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    );
  `);
  const appliedRows = await database.query<{ id: string }>('SELECT id FROM canon.schema_migration');
  const unknown = unknownMigrationIds(appliedRows.rows.map((row) => row.id), migrations);
  if (unknown.length > 0) {
    throw new Error(
      `The store contains a migration that this build does not know: ${unknown[0]}. Use a build that contains this migration.`,
    );
  }
  const present = new Set(appliedRows.rows.map((row) => row.id));
  const applied: string[] = [];
  for (const migration of migrations) {
    // A migration in the first read is applied; any other is read again
    // just before it runs, as another process may have applied it since.
    if (present.has(migration.id)) continue;
    const found = await database.query<{ id: string }>(
      'SELECT id FROM canon.schema_migration WHERE id = $1',
      [migration.id],
    );
    if (found.rows.length > 0) {
      continue;
    }
    await database.transaction(async (transaction) => {
      await transaction.exec(migration.up);
      if (migration.afterUp !== undefined) await migration.afterUp(transaction);
      await transaction.query(
        'INSERT INTO canon.schema_migration(id) VALUES ($1)',
        [migration.id],
      );
    });
    applied.push(migration.id);
  }
  return applied;
}

export async function repairContextProjection(database: DatabaseHandle): Promise<void> {
  // One round trip, not two: this runs on the cold path of every container
  // and returns without work in the ordinary case, so the question is asked
  // once (Move 94a).
  const held = await database.query<{ generation_id: string; repaired: boolean }>(
    `SELECT search.generation_id,
        EXISTS (
          SELECT 1 FROM derived.context_generation context
           WHERE context.active AND context.validated
             AND context.search_generation_id = search.generation_id
             AND context.tenant_id = current_setting('app.tenant_id', true)
        ) AS repaired
      FROM derived.projection_generation search
      WHERE search.active AND search.validated
        AND search.tenant_id = current_setting('app.tenant_id', true)`,
  );
  const searchGenerationId = held.rows[0]?.generation_id;
  if (searchGenerationId === undefined || held.rows[0]?.repaired === true) return;
  try {
    await rebuildContextProjection({ database, now: new Date().toISOString(), reuseActive: true });
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes('context_generation_active')) throw error;
    const concurrent = await database.query<{ generation_id: string }>(
      `SELECT generation_id FROM derived.context_generation
       WHERE active AND validated AND search_generation_id = $1`, [searchGenerationId],
    );
    if (concurrent.rows.length === 0) throw error;
  }
}

type StateLock = { readonly path: string; readonly token: string; readonly live: Liveness | null };

// A lock file with no readable token is held, not stale: a holder that has
// just linked it has not finished, or it crashed. Only age ends such a lock.
const STALE_LOCK_MS = 10_000;
// How often and how long a start waits for another one that removes a free
// lock, or for a folder cache that still lists a lock that is gone.
const CLAIM_ATTEMPTS = 50;
const CLAIM_WAIT_MS = 20;

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : undefined;
}

// The token goes to a unique temporary file first and link() makes the lock
// appear with the token in one step, so no reader sees an empty lock. On a Mac
// the file is held before it gets its name; the handle that holds it is kept.
async function linkStateLock(lockPath: string, token: string): Promise<void> {
  const temporary = `${lockPath}.${randomUUID()}.tmp`;
  const held = parseLockToken(token)?.flock === true;
  let handle: FileHandle | null = null;
  try {
    handle = held ? await createHeldFile(temporary) : await open(temporary, 'wx', 0o600);
    if (handle === null) throw new Error('The Mana state directory lock cannot be held.');
    await handle.writeFile(token, 'utf8');
    await handle.sync();
    await link(temporary, lockPath);
    heldTokens.set(token, held ? handle : null);
  } finally {
    if (!heldTokens.has(token) || !held) await handle?.close();
    await unlink(temporary).catch(() => undefined);
  }
}

// True when this Mac and this volume keep a kernel lock on a file.
async function canHoldFile(lockPath: string): Promise<boolean> {
  const probe = `${lockPath}.${randomUUID()}.tmp`;
  const handle = await createHeldFile(probe);
  if (handle === null) return false;
  const held = await probeHeldFile(probe) === 'alive';
  await handle.close();
  await unlink(probe).catch(() => undefined);
  return held;
}

// The store is open in another process, which holds its lock. Every entry
// point names it with one sentence instead of a generic failure.
export class StoreOpenElsewhere extends Error {
  override readonly name = 'StoreOpenElsewhere';
  readonly code = 'STORE_OPEN_ELSEWHERE';
  readonly pid: number | null;
  // `leftLock` is a lock whose holder cannot be proven to run: only a pid
  // speaks for it, and another program or another container can have that pid.
  // `closing` is a lock whose name is taken while its file reads as absent.
  constructor(pid: number | null, leftLock?: string, closing = false) {
    super(`${storeOpenElsewhereMessage(pid)}${leftLock === undefined ? closing ? ' It may have just closed: try again in a moment.' : ''
      : ` If nothing else uses this store, a stopped process left its lock: delete ${leftLock}.`}`);
    this.pid = pid;
  }
}

// The locks that this process holds now: their pid is its own. On a Mac the
// open handle is the hold, so it stays referenced here until the release.
const heldTokens = new Map<string, FileHandle | null>();

type LockHolder = { readonly pid: number | null; readonly leftLock?: string };

// The holder of a lock: null when the lock is free, else its pid, or a null
// pid when the lock names none. A lock of an earlier boot is free, and so is
// a lock of this boot whose holder no longer listens on its socket, or a lock
// of this Mac that no process holds in the kernel.
async function stateLockHolder(lockPath: string, held: string, boot: string | null): Promise<LockHolder | null> {
  const token = parseLockToken(held);
  if (token === undefined) {
    const info = await stat(lockPath).catch(() => undefined);
    return info !== undefined && Date.now() - info.mtimeMs < STALE_LOCK_MS ? { pid: null } : null;
  }
  // A Mac and a container that share the folder: neither can ask the kernel of
  // the other, and a pid of the other names nothing here. The lock stays held.
  if (token.flock === true) {
    const state = await probeHeldFile(lockPath);
    if (state === 'gone') return null;
    return state === 'alive' ? { pid: token.pid } : { pid: token.pid, leftLock: lockPath };
  }
  // One side states a boot id and the other does not: also an earlier release on a Mac.
  if ((token.boot === null) !== (boot === null)) return { pid: token.pid, leftLock: lockPath };
  if (token.boot !== null && fromAnotherBoot(token.boot, boot)) return null;
  if (token.live !== undefined && token.boot === boot) {
    const live = await probeLiveness(lockPath, token.live);
    if (live !== 'unknown') return live === 'gone' ? null : { pid: token.pid };
  }
  try {
    process.kill(token.pid, 0);
  } catch (error) {
    // ESRCH proves the owner is gone; EPERM and any other code leave it alive or unknown.
    if (errorCode(error) === 'ESRCH') return null;
  }
  // Some process has the pid. It can be the holder, also in another container
  // when the pid is this process, so the lock stays held.
  return heldTokens.has(held) ? { pid: token.pid } : { pid: token.pid, leftLock: lockPath };
}

// Takes a lock that was read as free out of the way, or returns the claim of
// the process that does so now. The claim has one name for one token, and only
// its owner removes that lock, so a slow process never removes the lock that a
// faster one has just taken. A process killed at this step leaves its claim:
// the store then stays closed, and the refusal names the file.
async function removeFreeLock(lockPath: string, held: string): Promise<string | null> {
  const claim = `${lockPath}.stale.${createHash('sha256').update(held).digest('hex').slice(0, 16)}`;
  try {
    await link(lockPath, claim);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    if (errorCode(error) === 'EEXIST') return claim;
    throw error;
  }
  try {
    if (await readFile(claim, 'utf8').catch(() => null) === held) {
      await unlink(lockPath);
      const live = parseLockToken(held)?.live;
      if (live !== undefined) await unlink(livenessPath(lockPath, live)).catch(() => undefined);
    }
  } finally {
    await unlink(claim);
  }
  return null;
}

async function acquireStateLock(path: string): Promise<StateLock> {
  const lockPath = `${path}.mana.lock`;
  const boot = await currentBoot();
  const live = boot === null ? null : await listenForLock(lockPath);
  const token = boot === null && await canHoldFile(lockPath)
    ? flockToken(process.pid, randomUUID())
    : lockToken(process.pid, boot, randomUUID(), live?.name ?? null);
  try {
    let claim: string | null = null;
    for (let attempt = 0; attempt < CLAIM_ATTEMPTS; attempt += 1) {
      try {
        await linkStateLock(lockPath, token);
        return { path: lockPath, token, live };
      } catch (error) {
        if (['EACCES', 'EROFS'].includes(errorCode(error) ?? '')) throw new Error(`This user cannot write in the store folder ${dirname(lockPath)}. Give it write access.`, { cause: error });
        if (errorCode(error) !== 'EEXIST') throw error;
      }
      let held: string;
      try {
        held = await readFile(lockPath, 'utf8');
      } catch (error) {
        // Only an absent lock is free; an unreadable lock has an owner we cannot verify.
        if (errorCode(error) !== 'ENOENT') throw new StoreOpenElsewhere(null);
        claim = null;
        await wait(CLAIM_WAIT_MS);
        continue;
      }
      const holder = await stateLockHolder(lockPath, held, boot);
      if (holder !== null) throw new StoreOpenElsewhere(holder.pid, holder.leftLock);
      claim = await removeFreeLock(lockPath, held);
      if (claim !== null) await wait(CLAIM_WAIT_MS);
    }
    throw new StoreOpenElsewhere(null, claim ?? undefined, claim === null);
  } catch (error) {
    await live?.close();
    throw error;
  }
}

async function releaseStateLock(lock: StateLock): Promise<void> {
  const held = await readFile(lock.path, 'utf8').catch(() => '');
  if (held === lock.token) await unlink(lock.path).catch(() => undefined);
  const handle = heldTokens.get(lock.token);
  heldTokens.delete(lock.token);
  await handle?.close();
  await lock.live?.close();
}

// Runs an action while no process can open a PGlite store, this one included:
// it holds the lock of the store and does not open it. The action may copy or
// move the folder of the store.
export async function withStoreLocked<T>(target: string, action: () => Promise<T>): Promise<T> {
  const lock = await acquireStateLock(resolve(target));
  try {
    return await action();
  } finally {
    await releaseStateLock(lock);
  }
}

// PGlite needs a new file of 16 MB for its log from time to time. When the disk
// has no room for it, PostgreSQL ends its process. PGlite has no process to end:
// it keeps the lock of the log, and its next statement waits for that lock
// without end, with the whole server (measured with PGlite 0.6.2, 2026-12-26).
// So a transaction that writes is refused while there is still room.
const ROOM_TO_WRITE = 64 * 1_024 * 1_024;

async function assertRoomToWrite(folder: string): Promise<void> {
  // A file system that does not say its size is not judged.
  const disk = await statfs(folder).catch(() => undefined);
  if (disk === undefined || disk.blocks === 0 || disk.bavail * disk.bsize >= ROOM_TO_WRITE) return;
  throw Object.assign(new Error('The disk of the store has less than 64 MB left. Free some space, then try again.'), { code: 'ENOSPC' });
}

// PGlite opens each transaction with a bare BEGIN and takes no options, so
// its handle sets the snapshot mode as the first statement inside. PGlite has
// one connection, so the isolation level changes nothing there; read-only
// still refuses a write. The local statement timeout is set the same way;
// PGlite runs no timer, so it records the setting and ends no statement.
function withTransactionOptions(database: PGliteDatabase, folder?: string): PGliteDatabase {
  const transaction = database.transaction.bind(database);
  // The look at the disk keeps the order in which the transactions were asked.
  let looked: Promise<void> = Promise.resolve();
  Object.defineProperty(database, 'transaction', {
    configurable: true,
    value: async <T>(
      callback: (transaction: DatabaseTransaction) => Promise<T>,
      options?: TransactionOptions,
    ): Promise<T> => {
      const timeout = localStatementTimeout(options);
      let held: object | undefined;
      if (folder !== undefined && options?.snapshot !== true) {
        const room = looked.then(() => assertRoomToWrite(folder));
        looked = room.catch(() => undefined);
        await room;
      }
      await prepareCommitCheck();
      const value = await transaction(async (inner) => {
        held = inner;
        if (options?.snapshot === true) await inner.exec(`SET TRANSACTION ${SNAPSHOT_TRANSACTION_MODE}`);
        if (timeout !== undefined) await inner.query("SELECT set_config('statement_timeout', $1, true)", [String(timeout)]);
        const result = await callback(inner);
        await runCommitCheck(inner);
        return result;
      });
      if (held !== undefined) noteTransactionCommitted(held);
      return value;
    },
  });
  return database;
}

// A migrated data directory, made once per process and tenant. Each new
// database loads a copy, so a process runs initdb and the migrations once.
// Migrations still run on each open: they verify the copy and apply none.
const memoryTemplates = new Map<string, Promise<Blob>>();

async function memoryTemplate(tenantId: string): Promise<Blob> {
  let template = memoryTemplates.get(tenantId);
  if (template === undefined) {
    template = (async () => {
      const { PGlite, vector } = await pgliteModule();
      const source = withTransactionOptions(new PGlite({ extensions: { vector } }));
      try {
        await source.waitReady;
        await source.query("SELECT set_config('app.tenant_id', $1, false)", [tenantId]);
        await applyMigrations(source);
        return await source.dumpDataDir('none');
      } finally {
        await source.close();
      }
    })();
    template.catch(() => memoryTemplates.delete(tenantId));
    memoryTemplates.set(tenantId, template);
  }
  return template;
}

// True when a migration waits for a store that an earlier version made. A store
// with no migration yet holds nothing, and one with an unknown migration is
// refused by applyMigrations.
async function isOlderStore(database: DatabaseClient): Promise<boolean> {
  const made = await database.query<{ readonly name: string | null }>("SELECT to_regclass('canon.schema_migration')::text AS name");
  if ((made.rows[0]?.name ?? null) === null) return false;
  const applied = (await database.query<{ readonly id: string }>('SELECT id FROM canon.schema_migration')).rows.map((row) => row.id);
  return applied.length > 0 && unknownMigrationIds(applied, CANONICAL_MIGRATIONS).length === 0
    && CANONICAL_MIGRATIONS.some((migration) => !applied.includes(migration.id));
}

async function openDatabaseDirect(target: string, tenantId: string): Promise<DatabaseHandle> {
  if (isServerDatabaseTarget(target)) {
    const { openServerDatabase } = await import('./server-database.ts');
    return openServerDatabase(target, tenantId);
  }
  const { PGlite, vector } = await pgliteModule();
  const lock = await acquireStateLock(target);
  let loadDataDir: Blob | undefined;
  try {
    loadDataDir = await stat(resolve(target, 'PG_VERSION')).then(() => undefined, async () => memoryTemplate(tenantId));
  } catch (error) {
    await releaseStateLock(lock);
    throw error;
  }
  const open = async (): Promise<PGliteDatabase> => {
    const opened = soleOwner(withTransactionOptions(new PGlite(target, {
      extensions: { vector }, ...(loadDataDir === undefined ? {} : { loadDataDir }),
    }), target));
    await opened.waitReady;
    // The session tenant feeds the fail-closed tenant_id column default.
    await opened.query("SELECT set_config('app.tenant_id', $1, false)", [tenantId]);
    return opened;
  };
  let database: PGliteDatabase;
  try {
    database = await open();
    if (loadDataDir === undefined) {
      const older = await isOlderStore(database).catch(async (error: unknown) => { await database.close(); throw error; });
      if (older) {
        // The files of a database are whole only when it is closed.
        await database.close();
        await beforeUpgrade(target);
        database = await open();
      }
    }
  } catch (error) {
    await releaseStateLock(lock);
    throw error;
  }
  const close = database.close.bind(database);
  let closed = false;
  Object.defineProperty(database, 'close', { configurable: true, value: async (): Promise<void> => {
    if (closed) return;
    closed = true;
    try { await close(); } finally { await releaseStateLock(lock); }
  } });
  try {
    await applyMigrations(database);
    await repairContextProjection(database);
    return database;
  } catch (error) {
    await database.close();
    throw error;
  }
}

// The handles of a PGlite store that this process owns alone: one instance
// runs one transaction at a time, and the state lock keeps every other
// process out. The local ledger checkpoint holds only for these.
const soleOwnerHandles = new WeakSet<object>();

export function ownsStoreAlone(database: object): boolean {
  return soleOwnerHandles.has(database);
}

function soleOwner<T extends object>(database: T): T {
  soleOwnerHandles.add(database);
  return database;
}

function databaseLease(database: DatabaseHandle): DatabaseHandle {
  const lease = new Proxy(database, {
    get(target, property) {
      if (property === 'close') return async () => undefined;
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  if (soleOwnerHandles.has(database)) soleOwnerHandles.add(lease);
  return lease;
}

function databaseKey(target: string): string {
  return isServerDatabaseTarget(target) ? target : resolve(target);
}

export async function openDatabase(target: string, tenantId: string = LOCAL_TENANT_ID): Promise<DatabaseHandle> {
  const key = databaseKey(target);
  const held = runtimeStorage.getStore();
  if (held !== undefined && held.path === key) {
    if (held.tenant !== tenantId) {
      throw new Error('The held database runtime is bound to another tenant.');
    }
    return held.lease;
  }
  return openDatabaseDirect(key, tenantId);
}

// The tenant of the runtime this request already holds for one database, or
// undefined outside a runtime. A request that authenticated a tenant binds
// its runtime before any work runs, so that tenant is the authority for
// everything nested inside it; the process-wide default is only a fallback
// for a command that holds no runtime at all.
export function heldRuntimeTenant(target: string): string | undefined {
  const held = runtimeStorage.getStore();
  return held !== undefined && held.path === databaseKey(target) ? held.tenant : undefined;
}

export async function createDatabaseRuntime(target: string, tenantId: string = LOCAL_TENANT_ID): Promise<DatabaseRuntime> {
  const key = databaseKey(target);
  const database = await openDatabaseDirect(key, tenantId);
  let closed = false;
  const runtime = {} as HeldDatabaseRuntime;
  Object.assign(runtime, {
    path: key,
    tenant: tenantId,
    database,
    lease: databaseLease(database),
    run: async <T>(action: () => Promise<T>): Promise<T> => {
      if (closed) throw new Error('The database runtime is closed.');
      return runtimeStorage.run(runtime, action);
    },
    close: async (): Promise<void> => {
      if (closed) return;
      closed = true;
      await database.close();
    },
  });
  return runtime;
}

export async function openMemoryDatabase(tenantId: string = LOCAL_TENANT_ID): Promise<DatabaseHandle> {
  const { PGlite, vector } = await pgliteModule();
  const loadDataDir = await memoryTemplate(tenantId);
  const database = soleOwner(withTransactionOptions(new PGlite({ extensions: { vector }, loadDataDir })));
  await database.waitReady;
  await database.query("SELECT set_config('app.tenant_id', $1, false)", [tenantId]);
  await applyMigrations(database);
  return database;
}
