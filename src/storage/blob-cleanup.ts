import type { BlobStore, ListedBlob, SweepableBlobStore } from './blob-store.ts';
import type { DatabaseClient, DatabaseTransaction } from './database.ts';

// A file goes to the blob store before the commit that names it. A row that
// names a file which is not there yet is worse: a crash between the two
// leaves a live record with no bytes. So a refused write, a lost race or a
// crash can leave a file that no row names, and no erasure would find it.
// Two paths remove such a file: the write itself, at once, and the sweep,
// for what a crash left.
//
// Every path holds an advisory lock on the address of the file. A writer
// holds it shared from before its put to the end of its transaction, and a
// removal needs it alone. So a removal never takes the bytes from under a
// write of the same content, and each check of the names sees every write
// that ended. A removal waits for no lock, so it is in no lock cycle. The
// lock names the tenant: a write of the same bytes by another one must not
// slow a removal here, nor change its answer.
const BLOB_LOCK_NAMESPACE = 0x424c4f42;
const BLOB_LOCK_KEY = "hashtext('blob:' || COALESCE(current_setting('app.tenant_id', true), '') || ':' || address)";
const LOCK_ATTEMPTS = 10;
const LOCK_PAUSE_MS = 50;
const REMOVAL_CHUNK = 50;
const PUT_CHUNK = 8;

// Every write holds the lock, so no age is needed for one of this build. The
// hour is for a process of an earlier build and for a put that lands late.
export const ORPHAN_SAFE_AGE_MS = 3_600_000;

type Transact = <T>(callback: (transaction: DatabaseTransaction) => Promise<T>) => Promise<T>;
export type CleanupDatabase = {
  transaction<T>(callback: (transaction: DatabaseTransaction) => Promise<T>): Promise<T>;
  // A database that admits one transaction for its write gives another one
  // here for the removal after it (writeWithProjectionDelta).
  readonly cleanupTransaction?: Transact;
};

// Stores the files of a write inside its transaction, before the ledger lock.
// Each put ends before an error leaves, so the removal comes after all.
// `sentBefore` is a read that the caller sent and did not wait for: the first
// put waits for it too, and its error stores nothing.
export async function storeBlobs(
  transaction: DatabaseTransaction, blobStore: BlobStore, files: ReadonlyMap<string, Uint8Array>, sentBefore?: Promise<unknown>,
): Promise<void> {
  await Promise.all([sentBefore, files.size === 0 ? undefined : transaction.query(
    `SELECT pg_advisory_xact_lock_shared($1::int, ${BLOB_LOCK_KEY}) FROM jsonb_array_elements_text($2::jsonb) AS address`,
    [BLOB_LOCK_NAMESPACE, JSON.stringify([...files.keys()].sort())],
  )]);
  const all = [...files.values()];
  for (let start = 0; start < all.length; start += PUT_CHUNK) {
    const puts = await Promise.allSettled(all.slice(start, start + PUT_CHUNK).map(async (bytes) => blobStore.put(bytes)));
    const failed = puts.find((put) => put.status === 'rejected');
    if (failed !== undefined) throw failed.reason;
  }
}

// The addresses that a row of the session tenant still names. The row of an
// erased artifact stays with its hash, and names nothing. A deleted artifact
// that a restore can bring back does. An unbound session sees no row, so it
// is refused: every file would look unnamed.
async function namedBlobs(database: DatabaseClient, hashes: readonly string[]): Promise<ReadonlySet<string>> {
  const bound = await database.query<{ tenant: string | null }>("SELECT NULLIF(current_setting('app.tenant_id', true), '') AS tenant");
  if ((bound.rows[0]?.tenant ?? null) === null) throw new Error('The file check has no session tenant.');
  const notErased = (artifact: string): string => `NOT EXISTS (SELECT 1 FROM canon.deletion_record erased
      WHERE erased.artifact_id = ${artifact} AND erased.erased_seq IS NOT NULL)`;
  const rows = await database.query<{ hash: string }>(
    `SELECT artifact.blob_sha256 AS hash FROM canon.artifact artifact
      WHERE artifact.blob_sha256 = ANY($1::text[]) AND ${notErased('artifact.artifact_id')}
     UNION
     SELECT part.content_sha256 FROM canon.skill_part part
       JOIN canon.skill_version version ON version.skill_version_id = part.skill_version_id
      WHERE part.content_sha256 = ANY($1::text[]) AND ${notErased('version.artifact_id')}
     UNION
     SELECT named.hash FROM derived.export_job job CROSS JOIN LATERAL unnest(job.named_hashes) AS named(hash)
      WHERE named.hash = ANY($1::text[])`,
    [[...hashes]],
  );
  return new Set(rows.rows.map((row) => row.hash));
}

// The files among these addresses that no row names and that the store still
// has: an erasure ended for the text, and the store did not remove the file.
export async function leftBlobs(input: {
  readonly database: DatabaseClient; readonly blobStore: SweepableBlobStore; readonly hashes: Iterable<string>;
}): Promise<ReadonlySet<string>> {
  const all = [...new Set(input.hashes)];
  const named = all.length === 0 ? new Set<string>() : await namedBlobs(input.database, all);
  const unnamed = all.filter((hash) => !named.has(hash));
  const left = new Set<string>();
  for (let start = 0; start < unnamed.length; start += REMOVAL_CHUNK) {
    await Promise.all(unnamed.slice(start, start + REMOVAL_CHUNK).map(async (hash) => {
      if (await input.blobStore.holds(hash)) left.add(hash);
    }));
  }
  return left;
}

// Removes each file that no row names, and answers the addresses it removed.
// A file that a running write holds stays: that write names it, or removes it.
export async function removeUnnamedBlobs(input: {
  readonly database: CleanupDatabase; readonly blobStore: BlobStore; readonly hashes: Iterable<string>;
}): Promise<readonly string[]> {
  const { database } = input;
  const transact: Transact = database.cleanupTransaction ?? (async (callback) => database.transaction(callback));
  const hashes = [...new Set(input.hashes)];
  const removed: string[] = [];
  for (let start = 0; start < hashes.length; start += REMOVAL_CHUNK) {
    await transact(async (transaction) => {
      const held: string[] = [];
      let wanted = hashes.slice(start, start + REMOVAL_CHUNK);
      // A refused write ends its connection, and the server gives the lock
      // back a moment later.
      for (let attempt = 1; wanted.length > 0; attempt += 1) {
        const locks = await transaction.query<{ address: string; free: boolean }>(
          `SELECT address, pg_try_advisory_xact_lock($1::int, ${BLOB_LOCK_KEY}) AS free FROM jsonb_array_elements_text($2::jsonb) AS address`,
          [BLOB_LOCK_NAMESPACE, JSON.stringify(wanted)],
        );
        held.push(...locks.rows.filter((row) => row.free).map((row) => row.address));
        wanted = locks.rows.filter((row) => !row.free).map((row) => row.address);
        if (wanted.length === 0 || attempt === LOCK_ATTEMPTS) break;
        await new Promise((resume) => { setTimeout(resume, LOCK_PAUSE_MS); });
      }
      if (held.length === 0) return;
      const named = await namedBlobs(transaction, held);
      const erased = await Promise.allSettled(held.filter((hash) => !named.has(hash))
        .map(async (hash) => { if (await input.blobStore.erase(hash)) removed.push(hash); }));
      const failed = erased.find((one) => one.status === 'rejected');
      if (failed !== undefined) throw failed.reason;
    });
  }
  return removed;
}

// The same for a write that ended. Its answer stands whatever happens here:
// what this cannot remove is for the sweep. The line names no content.
export async function removeUnnamedBlobsQuietly(input: Parameters<typeof removeUnnamedBlobs>[0]): Promise<readonly string[]> {
  try {
    return await removeUnnamedBlobs(input);
  } catch (error) {
    const { name, code } = error as { name?: unknown; code?: unknown };
    process.stderr.write(`Mana file removal left to the sweep: ${String(name)}${typeof code === 'string' ? ` ${code}` : ''}\n`);
    return [];
  }
}

export type BlobSweep = {
  // The files read, those old enough that no row names, and those removed.
  readonly files: number;
  readonly unnamed: number;
  readonly removed: number;
};

export const NO_SWEEP: BlobSweep = { files: 0, unnamed: 0, removed: 0 };

export function addSweeps(left: BlobSweep, right: BlobSweep): BlobSweep {
  return { files: left.files + right.files, unnamed: left.unnamed + right.unnamed, removed: left.removed + right.removed };
}

// The part of the address space for one hourly run: 24 runs read every file.
export function hourlySlice(now: string): { readonly from: string; readonly until: string | null } {
  const hour = Math.floor(Date.parse(now) / 3_600_000) % 24;
  const bound = (index: number): string => Math.floor((index * 256) / 24).toString(16).padStart(2, '0');
  return { from: hour === 0 ? '' : bound(hour), until: hour === 23 ? null : bound(hour + 1) };
}

// A database that was restored from an older copy names none of the files
// that came after that copy, and each of them would look like a leftover. So
// each run leaves a mark beside the files: the newest event it saw, with its
// hash. The next run removes only when the ledger still holds that event, and
// only files older than the mark: a row that names one would be there.
type LedgerMark = { readonly seq: string; readonly hash: string; readonly at: string };

// A run that finds more leftovers than this stops too. A crash leaves a few.
export const SWEEP_STOP_FILES = 10;
export const SWEEP_STOP_SHARE = 0.05;

// The sweep refuses until a person looked. Nothing was removed.
export class FileSweepStopped extends Error {
  override readonly name = 'FileSweepStopped';
}

const ACCEPT = 'Nothing was removed. Read "The file sweep stops by itself" in docs/OPERATIONS.md before you accept it.';

// The mark of the newest event of the session tenant. Null: it has no event.
export async function ledgerMark(database: DatabaseClient, now: string): Promise<string | null> {
  const [head] = (await database.query<{ seq: string; hash: string }>(
    'SELECT seq::text AS seq, hash FROM canon.event ORDER BY canon.event.seq DESC LIMIT 1')).rows;
  return head === undefined ? null : JSON.stringify({ ...head, at: now } satisfies LedgerMark);
}

// Whether the ledger still holds the event of a mark. The ledger is a chain,
// so it then holds each earlier event too. `older`: a restore took events away.
export async function checkLedgerMark(database: DatabaseClient, text: string | null): Promise<
  { readonly state: 'none' | 'unreadable' | 'older' } | { readonly state: 'held'; readonly at: string }> {
  if (text === null) return { state: 'none' };
  const mark = parseMark(text);
  if (mark === null) return { state: 'unreadable' };
  const seen = await database.query<{ hash: string }>('SELECT hash FROM canon.event WHERE seq = $1::bigint', [mark.seq]);
  return seen.rows[0]?.hash === mark.hash ? { state: 'held', at: mark.at } : { state: 'older' };
}

// Refuses a database that is older than the files of the session tenant, and
// answers the time of the mark. Null: no run left one.
export async function assertDatabaseOfFiles(database: DatabaseClient, blobStore: SweepableBlobStore): Promise<string | null> {
  const check = await checkLedgerMark(database, await blobStore.readMark());
  if (check.state === 'unreadable') throw new FileSweepStopped(`The mark of the file sweep does not read. ${ACCEPT}`);
  if (check.state === 'older') {
    throw new FileSweepStopped(`The database does not hold the event that the last file sweep saw: it is older than the files. ${ACCEPT}`);
  }
  return check.state === 'held' ? check.at : null;
}

function parseMark(text: string): LedgerMark | null {
  const read = (): Partial<Record<keyof LedgerMark, unknown>> | null => {
    try { return JSON.parse(text); } catch { return null; }
  };
  const { seq, hash, at } = read() ?? {};
  if (typeof seq !== 'string' || !/^[1-9][0-9]{0,18}$/u.test(seq) || typeof hash !== 'string' || !/^[0-9a-f]{64}$/u.test(hash)
    || typeof at !== 'string' || !Number.isFinite(Date.parse(at))) {
    return null;
  }
  return { seq, hash, at };
}

// Finds what a crash left in the store of one tenant, page by page. The
// caller proves that the store holds the files of this tenant only.
export async function sweepUnnamedBlobs(input: {
  readonly database: DatabaseClient & CleanupDatabase;
  readonly blobStore: SweepableBlobStore;
  readonly now: string;
  readonly dryRun: boolean;
  // A person looked at the counts and takes this database as the right one,
  // after a restore or for a first removal of many files.
  readonly accepted?: boolean;
  // First and end address: an address or its first characters.
  readonly from?: string;
  readonly until?: string | null;
  readonly deadline?: () => boolean;
  readonly maximumRemovals?: number;
  readonly pageSize?: number;
}): Promise<BlobSweep> {
  // A database that never held this tenant names none of its files.
  const next = await ledgerMark(input.database, input.now);
  if (next === null) return NO_SWEEP;
  const accepted = input.accepted === true;
  const markedAt = accepted ? null : await assertDatabaseOfFiles(input.database, input.blobStore);
  const before = Date.parse(input.now) - ORPHAN_SAFE_AGE_MS;
  // Without a mark nothing goes: this run leaves the first one.
  const provenBefore = accepted || (markedAt === null && input.dryRun) ? before
    : markedAt === null ? -Infinity : Math.min(before, Date.parse(markedAt) - ORPHAN_SAFE_AGE_MS);
  const until = input.until ?? null;
  let files = 0;
  let old = 0;
  const removable: string[] = [];
  const unfinished: NonNullable<ListedBlob['discard']>[] = [];
  let after: string | null = input.from ?? '';
  while (after !== null && input.deadline?.() !== true) {
    const page = await input.blobStore.page(after, input.pageSize ?? 1_000);
    const listed = until === null ? page.files : page.files.filter((file) => file.name < until);
    files += listed.length;
    const aged = listed.filter((file) => file.modifiedAt < before);
    for (const file of aged) if (file.discard !== undefined) unfinished.push(file.discard);
    const stored = aged.filter((file) => file.discard === undefined);
    const named = stored.length === 0 ? new Set<string>() : await namedBlobs(input.database, stored.map((file) => file.name));
    const unnamed = stored.filter((file) => !named.has(file.name));
    old += unnamed.length;
    removable.push(...unnamed.filter((file) => file.modifiedAt < provenBefore).map((file) => file.name));
    after = listed.length < page.files.length ? null : page.next;
  }
  let removed = 0;
  if (!input.dryRun) {
    if (!accepted && removable.length > SWEEP_STOP_FILES) {
      // The files of an erased record are to go, however many they are.
      const erased = await input.database.query<{ count: number }>(
        `SELECT count(DISTINCT artifact.blob_sha256)::int AS count FROM canon.artifact artifact
           JOIN canon.deletion_record record ON record.artifact_id = artifact.artifact_id
          WHERE artifact.blob_sha256 = ANY($1::text[]) AND record.erased_seq IS NOT NULL`, [removable]);
      const unknown = removable.length - (erased.rows[0]?.count ?? 0);
      if (unknown > SWEEP_STOP_FILES && unknown > files * SWEEP_STOP_SHARE) {
        throw new FileSweepStopped(`${unknown} of ${files} files have no record: more than a crash leaves. ${ACCEPT}`);
      }
    }
    removed = (await removeUnnamedBlobs({
      database: input.database, blobStore: input.blobStore, hashes: removable.slice(0, input.maximumRemovals ?? Infinity),
    })).length;
    for (const discard of unfinished) if (await discard()) removed += 1;
    await input.blobStore.writeMark(next);
  }
  return { files, unnamed: old + unfinished.length, removed };
}
