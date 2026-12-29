import { lstat, readFile, readdir, realpath, stat } from 'node:fs/promises';
import { basename, dirname, relative, resolve, sep } from 'node:path';
import type { DatabaseClient, DatabaseHandle, DatabaseTransaction } from '../storage/database.ts';
import { captureArtifacts, type CaptureOutcome } from '../ingestion/capture.ts';
import {
  type DeltaDatabase, requireProjectionUpdated, updatedGeneration, updateProjection, writeWithProjectionDelta,
} from '../search/projection-delta.ts';
import { eraseHeldNotes, heldLeftToPurge, heldRevision, secretRevision } from '../security/quarantine.ts';
import type { BlobStore } from '../storage/blob-store.ts';
import { ledgerCheckedWrite, verifyLedgerAfterWrite } from '../storage/ledger-check.ts';
import { appendEvent, lockTenantLedger, sourceConnection } from '../storage/repository.ts';
import { refuseRestrictedWidening, RestrictedWideningError } from '../authorization/taxonomy.ts';
import {
  LOCAL_MAXIMUM_BYTES,
  localContentType,
  localPathSkipReason,
  normalizeLocalFile,
} from './local-normalize.ts';

// One file of a local source: its path relative to the root, its bytes, and
// its modification time. No absolute path: the command line reads the file
// from a root, and the vault routes (Move 192) receive the bytes.
export type LocalFile = {
  readonly relativePath: string;
  readonly bytes: Uint8Array;
  readonly modifiedAt: string;
};

// Move 201: why a file was not imported, from a closed set, so a count of
// skipped files is never one integer a person cannot open. Move 214 adds
// 'deleted': the file holds the content of a record that a person deleted.
// Issue #183 adds 'restricted_source': its carry would widen a restricted memory.
// Issue #1570 adds 'secret_content': its text was held for a possible secret and is gone,
// and 'held_content': the same for another reason of the check.
export const LOCAL_SKIP_REASONS = [
  'hidden_or_ignored', 'secret_name', 'link', 'unsupported_type', 'too_large', 'not_a_file', 'unreadable',
  'deleted', 'restricted_source', 'secret_content', 'held_content',
] as const;
export type LocalSkipReason = typeof LOCAL_SKIP_REASONS[number];
export type LocalSkip = { readonly path: string; readonly reason: LocalSkipReason };
// A sync result names this many skipped files; the plan names all of them.
export const LOCAL_SKIPS_NAMED = 200;

export type LocalSyncResult = {
  readonly connectionId: string;
  readonly captured: number;
  readonly unchanged: number;
  readonly quarantined: number;
  readonly missing: number;
  readonly skipped: number;
  readonly skippedByReason: Readonly<Record<LocalSkipReason, number>>;
  readonly skippedFiles: readonly LocalSkip[];
  // Files left for the next run when the run stopped at its capture bound.
  readonly remaining: number;
  readonly outcomes: readonly CaptureOutcome[];
  readonly generationId: string | null;
};

// What a sync would do, with nothing written (Move 201).
export type LocalSyncPlan = {
  readonly connectionId: string;
  readonly files: number;
  readonly toCapture: number;
  readonly unchanged: number;
  readonly missing: number;
  readonly skippedByReason: Readonly<Record<LocalSkipReason, number>>;
  readonly skipped: readonly LocalSkip[];
};

function countByReason(skips: readonly LocalSkip[]): Record<LocalSkipReason, number> {
  const counts = Object.fromEntries(LOCAL_SKIP_REASONS.map((reason) => [reason, 0])) as Record<LocalSkipReason, number>;
  for (const skip of skips) counts[skip.reason] += 1;
  return counts;
}

function within(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return path === '' || (!path.startsWith(`..${sep}`) && path !== '..' && !path.startsWith(sep));
}

async function loadRegularFile(root: string, absolutePath: string, relativePath: string): Promise<LocalFile | LocalSkipReason> {
  const named = localPathSkipReason(basename(relativePath));
  if (named !== null) return named;
  if (localContentType(relativePath) === null) return 'unsupported_type';
  const before = await lstat(absolutePath);
  if (before.isSymbolicLink()) return 'link';
  if (!before.isFile()) return 'not_a_file';
  if (before.size > LOCAL_MAXIMUM_BYTES) return 'too_large';
  const resolved = await realpath(absolutePath);
  if (!within(root, resolved)) throw new Error('A local file resolves outside the approved root.');
  const bytes = await readFile(resolved);
  const after = await lstat(resolved);
  if (!after.isFile() || after.isSymbolicLink() || before.dev !== after.dev || before.ino !== after.ino
    || before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
    throw new Error('A local file changed while Mana read it.');
  }
  return { relativePath, bytes, modifiedAt: after.mtime.toISOString() };
}

async function walk(root: string): Promise<{ readonly files: readonly LocalFile[]; readonly skipped: readonly LocalSkip[] }> {
  const details = await stat(root);
  if (details.isFile()) {
    const file = await loadRegularFile(dirname(root), root, basename(root));
    return typeof file === 'string'
      ? { files: [], skipped: [{ path: basename(root), reason: file }] }
      : { files: [file], skipped: [] };
  }
  if (!details.isDirectory()) throw new Error('The local source root must be a regular file or directory.');
  const files: LocalFile[] = [];
  const skipped: LocalSkip[] = [];
  const visit = async (directory: string): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const path = resolve(directory, entry.name);
      const relativePath = relative(root, path).split(sep).join('/');
      // A skipped directory is named once, with a trailing slash, rather than
      // walked: nothing under .obsidian/ or .git/ is ever read.
      const shown = entry.isDirectory() ? `${relativePath}/` : relativePath;
      const named = localPathSkipReason(entry.name);
      if (named !== null) { skipped.push({ path: shown, reason: named }); continue; }
      if (entry.isSymbolicLink()) { skipped.push({ path: shown, reason: 'link' }); continue; }
      if (entry.isDirectory()) { await visit(path); continue; }
      const file = await loadRegularFile(root, path, relativePath);
      if (typeof file === 'string') skipped.push({ path: relativePath, reason: file });
      else files.push(file);
    }
  };
  await visit(root);
  return { files, skipped };
}

// Move 201: the active search projection is missing a current file of this
// connection, so an earlier run stopped between its captures and its
// projection step. The next run takes that step even when no file changed.
async function projectionBehind(database: DatabaseHandle, connectionId: string): Promise<boolean> {
  const result = await database.query<{ behind: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM canon.local_source_inventory i
         JOIN canon.artifact a ON a.artifact_id = i.artifact_id
        WHERE i.connection_id = $1 AND i.synchronization_state = 'current'
          AND a.lifecycle_state = 'PUBLISHED' AND a.deleted_seq IS NULL
          AND a.security_status <> 'QUARANTINED'
          AND NOT EXISTS (
            SELECT 1 FROM derived.search_document d
              JOIN derived.projection_generation g ON g.generation_id = d.generation_id AND g.active AND g.validated
             WHERE d.artifact_id = i.artifact_id)
     ) AS behind`, [connectionId],
  );
  return result.rows[0]?.behind === true;
}

async function authorizedRoot(database: DatabaseHandle, connectionId: string): Promise<string> {
  const source = await sourceConnection(database, connectionId);
  if (source === null || source.sourceType !== 'local') throw new Error('The local source connection does not exist.');
  if (source.status !== 'authorized') throw new Error('The local source connection is not authorized.');
  const root = await realpath(source.approvedRoot);
  if (root !== source.approvedRoot) throw new Error('The local source root changed after registration.');
  return root;
}

// Move 201: what a sync would capture, leave, mark missing, and skip, with
// every skipped path named. Reads the directory and the inventory; writes
// nothing.
export async function planLocalSync(input: {
  readonly database: DatabaseHandle;
  readonly connectionId: string;
}): Promise<LocalSyncPlan> {
  const root = await authorizedRoot(input.database, input.connectionId);
  const scanned = await walk(root);
  const inventory = await localInventory(input.database, input.connectionId);
  const seen = new Set<string>();
  const skipped = [...scanned.skipped];
  let toCapture = 0;
  let unchanged = 0;
  for (const file of scanned.files) {
    let normalized: ReturnType<typeof normalizeLocalFile>;
    try {
      normalized = normalizeLocalFile({
        connectionId: input.connectionId, relativePath: file.relativePath, bytes: file.bytes, modifiedAt: file.modifiedAt,
      });
    } catch {
      skipped.push({ path: file.relativePath, reason: 'unreadable' });
      continue;
    }
    seen.add(normalized.stableNativeId);
    const previous = inventory.get(normalized.stableNativeId);
    if (previous?.contentSha256 === normalized.contentSha256 && previous.state === 'current') {
      unchanged += 1;
      continue;
    }
    // Move 214: as in the sync, the content of a deleted record is skipped.
    const earlier = await revisionRecord(input.database, input.connectionId, normalized.artifact.nativeId);
    if (earlier?.deleted === true) skipped.push({ path: file.relativePath, reason: earlier.gone });
    else toCapture += 1;
  }
  let missing = 0;
  for (const [nativeId, previous] of inventory) if (!seen.has(nativeId) && previous.state !== 'missing') missing += 1;
  return {
    connectionId: input.connectionId, files: scanned.files.length, toCapture, unchanged, missing,
    skippedByReason: countByReason(skipped), skipped,
  };
}

export type LocalInventory = ReadonlyMap<string, {
  readonly contentSha256: string; readonly artifactId: string; readonly state: string;
}>;

// The inventory of one connection by stable native id; with native ids, only
// the rows of those files (a vault notes call reads its own batch).
export async function localInventory(
  database: DatabaseHandle, connectionId: string, nativeIds?: readonly string[],
): Promise<LocalInventory> {
  const rows = await database.query<{
    native_id: string; content_sha256: string; artifact_id: string; synchronization_state: string;
  }>(`SELECT native_id, content_sha256, artifact_id, synchronization_state
      FROM canon.local_source_inventory WHERE connection_id = $1
       ${nativeIds === undefined ? '' : 'AND native_id = ANY($2::text[])'}`,
  nativeIds === undefined ? [connectionId] : [connectionId, [...nativeIds]]);
  return new Map(rows.rows.map((row) => [row.native_id, {
    contentSha256: row.content_sha256, artifactId: row.artifact_id, state: row.synchronization_state,
  }]));
}

// Move 214 for the vault plan (Move 192): the revision native ids of this
// connection whose record a person deleted, so a plan never asks for them.
// Issue #1570: and those that the check found a possible secret in. One that the
// check held for another reason is in neither, also when its text is gone.
export async function refusedLocalRevisions(database: DatabaseHandle, connectionId: string): Promise<{
  readonly deleted: ReadonlySet<string>; readonly secret: ReadonlySet<string>;
}> {
  const rows = (await database.query<{ source_native_id: string; secret: boolean }>(
    `SELECT r.source_native_id, ${secretRevision('r')} AS secret
       FROM canon.source_record r JOIN canon.artifact a ON a.artifact_id = r.artifact_id
      WHERE r.connection_id = $1 AND ((a.deleted_seq IS NOT NULL AND NOT ${heldRevision('r')}) OR ${secretRevision('r')})`, [connectionId],
  )).rows;
  const ids = (secret: boolean): ReadonlySet<string> => new Set(rows.filter((row) => row.secret === secret).map((row) => row.source_native_id));
  return { deleted: ids(false), secret: ids(true) };
}

// Move 214: the record that one revision of a file resolved to in an earlier
// run, found by the revision's native id (its path and its content hash).
async function revisionRecord(database: Pick<DatabaseClient, 'query'>, connectionId: string, revisionNativeId: string): Promise<{
  readonly artifactId: string; readonly eventSequence: number | bigint; readonly deleted: boolean; readonly secret: boolean;
  // Why its text is not here, when the record is deleted.
  readonly gone: LocalSkipReason;
} | null> {
  const result = await database.query<{ artifact_id: string; discovered_seq: number | bigint; deleted: boolean; secret: boolean; held: boolean }>(
    `SELECT r.artifact_id, r.discovered_seq, a.deleted_seq IS NOT NULL AS deleted, ${secretRevision('r')} AS secret, ${heldRevision('r')} AS held
       FROM canon.source_record r JOIN canon.artifact a ON a.artifact_id = r.artifact_id
      WHERE r.connection_id = $1 AND r.source_native_id = $2`, [connectionId, revisionNativeId],
  );
  const row = result.rows[0];
  return row === undefined ? null
    : {
      artifactId: row.artifact_id, eventSequence: row.discovered_seq, deleted: row.deleted, secret: row.secret,
      gone: row.secret ? 'secret_content' : row.held ? 'held_content' : 'deleted',
    };
}

// What the inventory holds for one file now. The caller holds the ledger lock,
// so no other run changes it before the commit.
async function heldFile(transaction: DatabaseTransaction, connectionId: string, nativeId: string): Promise<{
  readonly artifactId: string; readonly state: string;
} | undefined> {
  const row = (await transaction.query<{ artifact_id: string; synchronization_state: string }>(
    `SELECT artifact_id, synchronization_state FROM canon.local_source_inventory
      WHERE connection_id = $1 AND native_id = $2`, [connectionId, nativeId],
  )).rows[0];
  return row === undefined ? undefined : { artifactId: row.artifact_id, state: row.synchronization_state };
}

async function recordInventory(transaction: DatabaseTransaction, input: {
  readonly connectionId: string; readonly nativeId: string; readonly file: LocalFile;
  readonly contentSha256: string; readonly artifactId: string; readonly now: string;
  readonly eventSequence: number | bigint;
}): Promise<void> {
  await transaction.query(
    `INSERT INTO canon.local_source_inventory(
      connection_id, native_id, relative_path, synchronization_state, size_bytes,
      modified_at, content_sha256, artifact_id, observed_at, event_seq
    ) VALUES ($1, $2, $3, 'current', $4, $5, $6, $7, $8, $9)
    ON CONFLICT (connection_id, native_id) DO UPDATE SET
      relative_path = EXCLUDED.relative_path,
      synchronization_state = EXCLUDED.synchronization_state,
      size_bytes = EXCLUDED.size_bytes,
      modified_at = EXCLUDED.modified_at,
      content_sha256 = EXCLUDED.content_sha256,
      artifact_id = EXCLUDED.artifact_id,
      observed_at = EXCLUDED.observed_at,
      event_seq = EXCLUDED.event_seq`,
    [input.connectionId, input.nativeId, input.file.relativePath, input.file.bytes.byteLength,
      input.file.modifiedAt, input.contentSha256, input.artifactId, input.now, input.eventSequence],
  );
}

// Move 214: a file that comes back to its root, or goes back to an earlier
// content, resolves to the artifact that the content already has. That
// artifact is ARCHIVED, so it is published again under resource_restored.
// Only a clean and not deleted revision is published again: a deletion
// (Move 138) has its own restore, and a quarantine has its own release.
async function republishIfArchived(transaction: DatabaseTransaction, input: {
  readonly connectionId: string; readonly revisionNativeId: string; readonly artifactId: string;
  readonly actorPrincipal: string; readonly actorAgent: string | null; readonly now: string;
}): Promise<void> {
  const republished = await transaction.query<{ artifact_id: string }>(
    `UPDATE canon.artifact a SET lifecycle_state = 'PUBLISHED'
      WHERE a.artifact_id = $1 AND a.lifecycle_state = 'ARCHIVED'
        AND a.deleted_seq IS NULL AND a.security_status = 'CLEAN'
        AND EXISTS (
          SELECT 1 FROM canon.source_record r
           WHERE r.connection_id = $2 AND r.source_native_id = $3
             AND r.artifact_id = a.artifact_id AND r.security_status = 'CLEAN')
      RETURNING a.artifact_id`, [input.artifactId, input.connectionId, input.revisionNativeId],
  );
  if (republished.rows.length === 0) return;
  await appendEvent(transaction, {
    type: 'resource_restored',
    payload: {
      artifact_id: input.artifactId, connection_id: input.connectionId, source_native_id: input.revisionNativeId,
      reason: 'A local file has this content again.',
    },
    recordedAt: input.now, validFrom: input.now, actorPrincipal: input.actorPrincipal,
    actorAgent: input.actorAgent, policyEpoch: 1n,
  });
}

async function archiveIfUnreferenced(transaction: DatabaseTransaction, input: {
  readonly artifactId: string; readonly actorPrincipal: string; readonly actorAgent: string | null;
  readonly now: string; readonly reason: string;
}): Promise<void> {
  const references = await transaction.query<{ count: number | bigint }>(
    `SELECT count(*) AS count FROM canon.local_source_inventory
     WHERE artifact_id = $1 AND synchronization_state = 'current'`, [input.artifactId],
  );
  if (Number(references.rows[0]?.count ?? 0) > 0) return;
  const held = await transaction.query<{ lifecycle_state: string }>(
    'SELECT lifecycle_state FROM canon.artifact WHERE artifact_id = $1 AND deleted_seq IS NULL', [input.artifactId],
  );
  if (held.rows[0]?.lifecycle_state !== 'PUBLISHED') return;
  const event = await appendEvent(transaction, {
    type: 'object_archived', payload: { artifact_id: input.artifactId, reason: input.reason },
    recordedAt: input.now, validFrom: input.now, actorPrincipal: input.actorPrincipal,
    actorAgent: input.actorAgent, policyEpoch: 1n,
  });
  await transaction.query(
    `UPDATE canon.artifact SET lifecycle_state = 'ARCHIVED'
     WHERE artifact_id = $1 AND created_seq <= $2`, [input.artifactId, event.sequence],
  );
}

// The next revision takes exactly the collections of the revision it
// replaces. A new artifact has no collection. An earlier revision that comes
// back (Move 214) can still hold a collection that an admin removed from the
// note later, and it loses that collection here.
async function carryCollectionMemberships(transaction: DatabaseTransaction, input: {
  readonly previousArtifactId: string; readonly nextArtifactId: string;
  readonly actorPrincipal: string; readonly actorAgent: string | null; readonly now: string;
}): Promise<void> {
  const held = async (artifactId: string): Promise<readonly string[]> => (await transaction.query<{ collection_id: string }>(
    `SELECT collection_id FROM canon.collection_membership
     WHERE artifact_id = $1 AND removed_seq IS NULL ORDER BY collection_id`, [artifactId],
  )).rows.map((row) => row.collection_id);
  const carried = await held(input.previousArtifactId);
  const current = await held(input.nextArtifactId);
  for (const collectionId of current.filter((id) => !carried.includes(id))) {
    const event = await appendEvent(transaction, {
      type: 'collection_membership_removed',
      payload: {
        collection_id: collectionId, artifact_id: input.nextArtifactId,
        carried_from_artifact_id: input.previousArtifactId,
      },
      recordedAt: input.now, validFrom: input.now, actorPrincipal: input.actorPrincipal,
      actorAgent: input.actorAgent, policyEpoch: 1n,
    });
    await transaction.query(
      `UPDATE canon.collection_membership SET removed_seq = $3
       WHERE collection_id = $1 AND artifact_id = $2 AND removed_seq IS NULL`,
      [collectionId, input.nextArtifactId, event.sequence],
    );
  }
  for (const collectionId of carried.filter((id) => !current.includes(id))) {
    const event = await appendEvent(transaction, {
      type: 'collection_membership_added',
      payload: {
        collection_id: collectionId, artifact_id: input.nextArtifactId,
        carried_from_artifact_id: input.previousArtifactId,
      },
      recordedAt: input.now, validFrom: input.now, actorPrincipal: input.actorPrincipal,
      actorAgent: input.actorAgent, policyEpoch: 1n,
    });
    await transaction.query(
      `INSERT INTO canon.collection_membership(collection_id, artifact_id, added_seq)
       VALUES ($1, $2, $3)`, [collectionId, input.nextArtifactId, event.sequence],
    );
  }
}

// The next revision takes exactly the access segments of the revision it
// replaces, so its readers stay the same. An earlier revision that comes
// back (Move 214) can still hold segments that an admin replaced on the note
// later; those segments are replaced here and never give back access.
async function carryAccessSegments(transaction: DatabaseTransaction, input: {
  readonly previousArtifactId: string; readonly nextArtifactId: string;
  readonly actorPrincipal: string; readonly actorAgent: string | null; readonly now: string;
}): Promise<void> {
  const held = async (artifactId: string): Promise<readonly string[]> => (await transaction.query<{ segment_id: string }>(
    `SELECT segment_id FROM canon.artifact_access_segment
     WHERE artifact_id = $1 AND replaced_seq IS NULL ORDER BY segment_id`, [artifactId],
  )).rows.map((row) => row.segment_id);
  const segmentIds = await held(input.previousArtifactId);
  const currentIds = await held(input.nextArtifactId);
  if (segmentIds.length === currentIds.length && segmentIds.every((id, index) => id === currentIds[index])) return;
  // Issue #139: the carry is a move of the next revision, so it is refused,
  // and the file's step with it, when it would widen a restricted memory to
  // the tenant or an organization node (ACC-01).
  await refuseRestrictedWidening(transaction, { segmentIds, moved: { artifactId: input.nextArtifactId } });
  const event = await appendEvent(transaction, {
    type: 'artifact_access_segments_changed',
    payload: {
      artifact_id: input.nextArtifactId,
      previous_artifact_id: input.previousArtifactId,
      previous_segment_ids: currentIds,
      segment_ids: segmentIds,
    },
    recordedAt: input.now, validFrom: input.now, actorPrincipal: input.actorPrincipal,
    actorAgent: input.actorAgent, policyEpoch: 1n,
  });
  await transaction.query(
    `UPDATE canon.artifact_access_segment SET replaced_seq = $2
     WHERE artifact_id = $1 AND replaced_seq IS NULL`, [input.nextArtifactId, event.sequence],
  );
  for (const segmentId of segmentIds) {
    await transaction.query(
      `INSERT INTO canon.artifact_access_segment(artifact_id, segment_id, assigned_seq)
       VALUES ($1, $2, $3)`, [input.nextArtifactId, segmentId, event.sequence],
    );
  }
  // A new policy version, as for any segment change: a projection row built
  // under the prior segments no longer matches, so no read uses it.
  await transaction.query(
    `INSERT INTO canon.policy_exposure(artifact_id, policy_version) VALUES ($1, 1)
     ON CONFLICT (artifact_id) DO UPDATE
     SET policy_version = canon.policy_exposure.policy_version + 1`, [input.nextArtifactId],
  );
}

function assertCaptureBound(maximumCaptures: number | undefined): void {
  if (maximumCaptures !== undefined && (!Number.isInteger(maximumCaptures) || maximumCaptures < 1)) {
    throw new Error('The capture bound must be a positive integer.');
  }
}

export type LocalApplyResult = {
  // The stable native ids of the files read, so the missing step spares them.
  readonly seen: ReadonlySet<string>;
  readonly outcomes: readonly CaptureOutcome[];
  readonly unchanged: number;
  // The paths whose capture was quarantined.
  readonly quarantined: readonly string[];
  // Those of them that hold a possible secret.
  readonly secret: readonly string[];
  // Files with no text ('unreadable'), with a deleted record's content
  // ('deleted'), with a held text that is gone ('secret_content' and
  // 'held_content'), or with a refused carry ('restricted_source').
  readonly skipped: readonly LocalSkip[];
  // Files left for the next run by the capture bound; they are seen.
  readonly remaining: number;
  // Files not reached before the deadline; they are not seen.
  readonly unprocessed: readonly string[];
};

// Move 192: the per-file step of an import, which the command line and the
// vault routes share. For each file: normalize it, leave it when the store
// holds the same content as current, keep a deleted record deleted, capture
// it, record it in the inventory, carry the scope of the revision it
// replaces, archive that revision, and publish again a revision that comes
// back. With a deadline, a file starts only before the deadline, and the
// files from it on are returned unprocessed; nothing of them is written.
export async function applyLocalFiles(input: {
  readonly database: DatabaseHandle;
  readonly blobStore: BlobStore;
  readonly connectionId: string;
  readonly files: readonly LocalFile[];
  readonly inventory: LocalInventory;
  readonly actorPrincipal: string;
  readonly actorAgent: string | null;
  readonly now: string;
  // Move 201: at most this many captures; the rest wait for the next run.
  readonly maximumCaptures?: number;
  // An absolute time on the clock that the caller injects.
  readonly deadline?: { readonly atMs: number; readonly clock: () => number };
}): Promise<LocalApplyResult> {
  assertCaptureBound(input.maximumCaptures);
  const seen = new Set<string>();
  const outcomes: CaptureOutcome[] = [];
  const quarantined: string[] = [];
  const secret: string[] = [];
  const skipped: LocalSkip[] = [];
  const unprocessed: string[] = [];
  let unchanged = 0;
  let remaining = 0;
  for (const [index, file] of input.files.entries()) {
    if (input.deadline !== undefined && input.deadline.clock() >= input.deadline.atMs) {
      unprocessed.push(...input.files.slice(index).map((left) => left.relativePath));
      break;
    }
    let normalized: ReturnType<typeof normalizeLocalFile>;
    try {
      normalized = normalizeLocalFile({
        connectionId: input.connectionId, relativePath: file.relativePath,
        bytes: file.bytes, modifiedAt: file.modifiedAt,
      });
    } catch {
      skipped.push({ path: file.relativePath, reason: 'unreadable' });
      continue;
    }
    seen.add(normalized.stableNativeId);
    const previous = input.inventory.get(normalized.stableNativeId);
    if (previous?.contentSha256 === normalized.contentSha256 && previous.state === 'current') {
      unchanged += 1;
      continue;
    }
    // Move 214: a person deleted the record of this content (Move 138), so
    // the record stays deleted. The sync stores no byte of it again, because
    // after a purge those bytes are erased. The file is named as skipped,
    // and the inventory holds it against the deleted record, so the next run
    // finds it unchanged.
    const earlier = await revisionRecord(input.database, input.connectionId, normalized.artifact.nativeId);
    type Resolved = {
      readonly artifactId: string; readonly eventSequence: number | bigint;
      readonly outcome: CaptureOutcome | null; readonly deleted: boolean; readonly secret: boolean;
    };
    const actor = { actorPrincipal: input.actorPrincipal, actorAgent: input.actorAgent, now: input.now };
    // The revision that this one replaces is read here, under the ledger lock:
    // another computer can have sent the note since this run read the inventory.
    const recordFile = async (transaction: DatabaseTransaction, resolved: Resolved): Promise<void> => {
      const { artifactId } = resolved;
      const replaced = (await heldFile(transaction, input.connectionId, normalized.stableNativeId))?.artifactId;
      await recordInventory(transaction, {
        connectionId: input.connectionId, nativeId: normalized.stableNativeId, file,
        contentSha256: normalized.contentSha256, artifactId, now: input.now, eventSequence: resolved.eventSequence,
      });
      if (replaced !== undefined && replaced !== artifactId) {
        // A deleted record takes no scope: only its own restore changes it.
        if (!resolved.deleted) {
          await carryCollectionMemberships(transaction, { previousArtifactId: replaced, nextArtifactId: artifactId, ...actor });
          await carryAccessSegments(transaction, { previousArtifactId: replaced, nextArtifactId: artifactId, ...actor });
        }
        await archiveIfUnreferenced(transaction, {
          artifactId: replaced, ...actor, reason: 'A local file has a new captured revision.',
        });
      }
      // After the carry, so the record comes back under the scope that the
      // note has now.
      if (resolved.outcome?.outcome === 'duplicate') {
        await republishIfArchived(transaction, {
          connectionId: input.connectionId, revisionNativeId: normalized.artifact.nativeId, artifactId, ...actor,
        });
      }
    };
    try {
      let resolved: Resolved;
      let recorded = false;
      if (earlier?.deleted === true) {
        skipped.push({ path: file.relativePath, reason: earlier.gone });
        resolved = { ...earlier, outcome: null };
      } else {
        // Seen, so it is not marked missing, and left for the next run.
        if (input.maximumCaptures !== undefined && outcomes.length >= input.maximumCaptures) {
          remaining += 1;
          continue;
        }
        const captured: { value?: Resolved } = {};
        await captureArtifacts({
          database: input.database, blobStore: input.blobStore, connectionId: input.connectionId,
          artifacts: [normalized.artifact], actorPrincipal: input.actorPrincipal, actorAgent: input.actorAgent,
          now: input.now,
          // A new revision and its place in the inventory are one commit. A
          // run that stopped between the two left a published text that no
          // file names, and that no later run or removal could find.
          beforeCommit: async (transaction, [outcome]) => {
            if (outcome === undefined || outcome.artifactId === null) throw new Error('The local capture produced no artifact.');
            // A revision with other bytes but the same text can resolve to a
            // deleted record through its dedupe hash. The capture then stores
            // the new bytes, and the record stays deleted.
            const record = await revisionRecord(transaction, input.connectionId, normalized.artifact.nativeId);
            if (record === null) throw new Error('The local source record is absent after capture.');
            const value = { artifactId: outcome.artifactId, eventSequence: record.eventSequence, outcome, deleted: record.deleted, secret: record.secret };
            captured.value = value;
            if (outcome.outcome !== 'captured') return;
            await recordFile(transaction, value);
            recorded = true;
          },
        });
        if (captured.value === undefined) throw new Error('The local capture produced no artifact.');
        resolved = captured.value;
      }
      // Slice W5c. A revision that resolved to an artifact the store held
      // before this capture takes the segments of the revision it replaces.
      // That artifact is mostly an archived revision, which no generation
      // projects; but a quarantined revision is not archived, and its release
      // projects it again with no file that refers to it. A narrowing of that
      // artifact would leave it, and each memory that cites it, wider than its
      // canonical scope until the update after the run, so the update runs in
      // this transaction, as in the segment writers of slice W5a. A statement
      // that fails there refuses this file's step, which the next run takes
      // again. A rebuild that fails after the commit stops the run with its
      // error, as the rebuild at the end of a run did; the step is stored.
      if (!recorded) {
        const place = async (database: DeltaDatabase): Promise<void> => database.transaction(async (transaction) => {
          // The ledger lock comes before the inventory and artifact rows, in
          // the order of every writer that appends first (slice X1).
          await lockTenantLedger(transaction);
          await recordFile(transaction, resolved);
        });
        if (previous !== undefined && previous.artifactId !== resolved.artifactId && !resolved.deleted) {
          requireProjectionUpdated((await writeWithProjectionDelta({
            database: input.database, actorPrincipal: input.actorPrincipal, now: input.now, write: place,
          })).update);
        } else {
          await place(input.database);
        }
      }
      if (resolved.outcome !== null) outcomes.push(resolved.outcome);
      if (resolved.outcome?.outcome === 'quarantined') quarantined.push(file.relativePath);
      if (resolved.outcome?.outcome === 'quarantined' && resolved.secret) secret.push(file.relativePath);
    } catch (error) {
      // Issue #183: a refused carry rolls back this file's step only. The
      // file is named and stays out of the inventory, so each run takes it
      // again until an admin narrows the note; the next files still sync.
      if (!(error instanceof RestrictedWideningError)) throw error;
      skipped.push({ path: file.relativePath, reason: 'restricted_source' });
    }
  }
  return { seen, outcomes, unchanged, quarantined, secret, skipped, remaining, unprocessed };
}

// Every file that the inventory holds and the run did not see is marked
// missing, one event each. Its revision is archived when no file refers to it.
// With a deadline (the vault finish, Move 192), a file is marked only before
// the deadline, and the files not marked are counted as unfinished.
export async function markMissingLocal(input: {
  readonly database: DatabaseHandle;
  readonly connectionId: string;
  readonly inventory: LocalInventory;
  readonly seen: ReadonlySet<string>;
  readonly actorPrincipal: string;
  readonly actorAgent: string | null;
  readonly now: string;
  // An absolute time on the clock that the caller injects.
  readonly deadline?: { readonly atMs: number; readonly clock: () => number };
}): Promise<{ readonly missing: number; readonly unfinished: number }> {
  let missing = 0;
  let unfinished = 0;
  for (const [nativeId, previous] of input.inventory) {
    if (input.seen.has(nativeId) || previous.state === 'missing') continue;
    if (unfinished > 0 || (input.deadline !== undefined && input.deadline.clock() >= input.deadline.atMs)) {
      unfinished += 1;
      continue;
    }
    const marked = await input.database.transaction(async (transaction) => {
      await lockTenantLedger(transaction);
      // Another computer can have sent the note since this run read the
      // inventory. That text is current, and its own run decides about it.
      const held = await heldFile(transaction, input.connectionId, nativeId);
      if (held === undefined || held.state === 'missing' || held.artifactId !== previous.artifactId) return false;
      const event = await appendEvent(transaction, {
        type: 'resource_missing', payload: { connection_id: input.connectionId, native_id: nativeId },
        recordedAt: input.now, validFrom: input.now, actorPrincipal: input.actorPrincipal,
        actorAgent: input.actorAgent, policyEpoch: 1n,
      });
      await transaction.query(
        `UPDATE canon.local_source_inventory
         SET synchronization_state = 'missing', observed_at = $3, event_seq = $4
         WHERE connection_id = $1 AND native_id = $2`,
        [input.connectionId, nativeId, input.now, event.sequence],
      );
      await archiveIfUnreferenced(transaction, {
        artifactId: previous.artifactId, actorPrincipal: input.actorPrincipal, actorAgent: input.actorAgent,
        now: input.now, reason: 'The local file is missing from its registered root.',
      });
      return true;
    });
    if (marked) missing += 1;
  }
  return { missing, unfinished };
}

// The end of a run: one ledger check, one projection step when the run
// changed something or an earlier run stopped before its step, and the time
// of the synchronization. Since slice W5c the step is the update of the
// active generations with every event after their applied sequence, which
// holds the events of this run and of a run that stopped before its step;
// the full rebuild runs only when the update cannot be made.
export async function finishLocalSync(input: {
  readonly database: DatabaseHandle;
  readonly connectionId: string;
  readonly changed: boolean;
  readonly actorPrincipal: string;
  readonly now: string;
}): Promise<{ readonly generationId: string | null }> {
  if (!await verifyLedgerAfterWrite(input.database)) throw new Error('The event ledger verification failed after local synchronization.');
  const changed = input.changed || await projectionBehind(input.database, input.connectionId);
  const generationId = changed ? updatedGeneration(await updateProjection({
    database: input.database, actorPrincipal: input.actorPrincipal, now: input.now,
  })) : null;
  await input.database.query(
    'UPDATE canon.source_connection SET last_synchronized_at = $2 WHERE connection_id = $1',
    [input.connectionId, input.now],
  );
  return { generationId };
}

export async function synchronizeLocal(input: {
  readonly database: DatabaseHandle;
  readonly blobStore: BlobStore;
  readonly connectionId: string;
  readonly actorPrincipal: string;
  readonly now: string;
  // Move 201: at most this many captures in this run; the rest wait for the
  // next one, which skips everything already captured by its hash.
  readonly maximumCaptures?: number;
}): Promise<LocalSyncResult> {
  assertCaptureBound(input.maximumCaptures);
  const root = await authorizedRoot(input.database, input.connectionId);
  const scanned = await walk(root);
  const inventory = await localInventory(input.database, input.connectionId);
  const actor = { actorPrincipal: input.actorPrincipal, actorAgent: null, now: input.now };
  // Design LC, slice LC5: on a hosted runtime each step of the run checks the
  // ledger before its commit.
  const { applied, missing } = await ledgerCheckedWrite(input.database, async () => {
    const files = await applyLocalFiles({
      database: input.database, blobStore: input.blobStore, connectionId: input.connectionId,
      files: scanned.files, inventory, ...actor,
      ...(input.maximumCaptures === undefined ? {} : { maximumCaptures: input.maximumCaptures }),
    });
    const marked = await markMissingLocal({
      database: input.database, connectionId: input.connectionId, inventory, seen: files.seen, ...actor,
    });
    return { applied: files, missing: marked.missing };
  });
  const skipped = [...scanned.skipped, ...applied.skipped];
  // A file that resolved to a deleted record can archive the revision that
  // it replaced, so it also asks for a rebuild.
  const deletedFiles = applied.skipped.filter((skip) => ['deleted', 'secret_content', 'held_content'].includes(skip.reason)).length;
  // Issue #1570: the held text of a file that was repaired or left goes.
  const gone = await eraseHeldNotes({
    database: input.database, blobStore: input.blobStore, connectionId: input.connectionId,
    actorPrincipal: input.actorPrincipal, now: input.now, failure: heldLeftToPurge(),
  });
  const finished = await finishLocalSync({
    database: input.database, connectionId: input.connectionId,
    changed: applied.outcomes.length > 0 || missing > 0 || deletedFiles > 0 || gone.length > 0,
    actorPrincipal: input.actorPrincipal, now: input.now,
  });
  return {
    connectionId: input.connectionId,
    captured: applied.outcomes.filter((item) => item.outcome === 'captured').length,
    unchanged: applied.unchanged,
    quarantined: applied.quarantined.length,
    missing,
    skipped: skipped.length,
    skippedByReason: countByReason(skipped),
    skippedFiles: skipped.slice(0, LOCAL_SKIPS_NAMED),
    remaining: applied.remaining,
    outcomes: applied.outcomes,
    generationId: finished.generationId,
  };
}
