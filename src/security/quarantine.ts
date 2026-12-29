import { sha256Hex } from '../knowledge/artifact-identity.ts';
import { checkContent, cleanTitle, shownTitle } from './content-checks.ts';
import { appendEvent, deleteArtifact, eraseArtifactContent, lockTenantLedger } from '../storage/repository.ts';
import { removeUnnamedBlobsQuietly } from '../storage/blob-cleanup.ts';
import type { DatabaseClient, DatabaseTransaction } from '../storage/database.ts';
import type { BlobStore } from '../storage/blob-store.ts';

type TransactionalDatabase = DatabaseClient & {
  transaction<T>(callback: (transaction: DatabaseTransaction) => Promise<T>): Promise<T>;
};

export type QuarantinedArtifact = {
  readonly artifactId: string;
  readonly connectionId: string;
  readonly sourceNativeId: string;
  readonly title: string | null;
  readonly findings: readonly string[];
};

export type QuarantineReleaseResult = {
  readonly released: boolean;
  readonly findings: readonly string[];
};

function findingCodes(value: unknown): readonly string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string') : [];
}

export async function listQuarantinedArtifacts(
  database: DatabaseClient,
): Promise<readonly QuarantinedArtifact[]> {
  const rows = await database.query<{
    artifact_id: string; connection_id: string; source_native_id: string;
    title: string | null; findings: unknown;
  }>(`SELECT a.artifact_id, a.connection_id, a.source_native_id, d.title,
        (SELECT r.security_findings FROM canon.source_record r
         WHERE r.artifact_id = a.artifact_id AND r.security_status = 'QUARANTINED'
         ORDER BY r.discovered_seq LIMIT 1) AS findings
      FROM canon.artifact a
      LEFT JOIN canon.document_version d ON d.artifact_id = a.artifact_id
      WHERE a.security_status = 'QUARANTINED' AND a.deleted_seq IS NULL
      ORDER BY a.artifact_id`);
  return rows.rows.map((row) => ({
    artifactId: row.artifact_id,
    connectionId: row.connection_id,
    sourceNativeId: row.source_native_id,
    title: row.title === null ? null : shownTitle(row.title),
    findings: findingCodes(row.findings),
  }));
}

// A release is a local human act. It re-runs the deterministic content
// checks on the stored bytes and releases only a clean artifact. The
// release act itself accepts the native sensitivity mark; every other
// finding keeps the quarantine.
export async function releaseQuarantinedArtifact(input: {
  readonly database: TransactionalDatabase;
  readonly blobStore: BlobStore;
  readonly artifactId: string;
  readonly actorPrincipal: string;
  readonly now: string;
}): Promise<QuarantineReleaseResult> {
  return input.database.transaction(async (transaction) => {
    // The lock comes before the state read. Without it, a quarantine that
    // commits between the read and the update is cleared by this release.
    await lockTenantLedger(transaction);
    const artifact = await transaction.query<{
      blob_sha256: string; security_status: string; deleted_seq: number | bigint | null;
      native_metadata: unknown;
    }>(`SELECT blob_sha256, security_status, deleted_seq, native_metadata
        FROM canon.artifact WHERE artifact_id = $1`, [input.artifactId]);
    const row = artifact.rows[0];
    if (row === undefined) throw new Error('The artifact is not available.');
    if (row.deleted_seq !== null) throw new Error('A deleted artifact cannot leave quarantine.');
    if (row.security_status !== 'QUARANTINED') {
      throw new Error('The artifact is not in quarantine.');
    }
    const document = await transaction.query<{ title: string; body: string; links: unknown }>(
      'SELECT title, body, links FROM canon.document_version WHERE artifact_id = $1',
      [input.artifactId],
    );
    const held = document.rows[0];
    if (held === undefined) throw new Error('The quarantined artifact has no document.');
    const bytes = await input.blobStore.get(row.blob_sha256);
    // Capture already validated the size against its source maximum, so the
    // release re-check accepts the stored size instead of the 2 MiB default.
    // The review of #612 (#619): a local note is checked as capture checked
    // it: the title and the full text, front matter included.
    const metadata = row.native_metadata;
    const localNote = typeof metadata === 'object' && metadata !== null
      && (metadata as { content_kind?: unknown }).content_kind === 'local_file';
    const text = localNote
      ? `${held.title}\n${new TextDecoder('utf-8', { fatal: true }).decode(bytes).normalize('NFC').trim()}`
      : held.body;
    const verdict = checkContent({
      bytes,
      text,
      title: cleanTitle(held.title),
      links: Array.isArray(held.links)
        ? held.links.filter((item): item is string => typeof item === 'string') : [],
      maximumBytes: bytes.byteLength,
    });
    if (verdict.status !== 'clean') {
      return { released: false, findings: verdict.findings.map((finding) => finding.code) };
    }
    await appendEvent(transaction, {
      type: 'quarantine_released',
      payload: { artifact_id: input.artifactId },
      recordedAt: input.now,
      validFrom: input.now,
      actorPrincipal: input.actorPrincipal,
      actorAgent: null,
      policyEpoch: 1n,
    });
    await transaction.query(
      `UPDATE canon.artifact SET security_status = 'CLEAN', lifecycle_state = 'PUBLISHED'
       WHERE artifact_id = $1`, [input.artifactId],
    );
    await transaction.query(
      `UPDATE canon.source_record SET security_status = 'CLEAN'
       WHERE artifact_id = $1`, [input.artifactId],
    );
    return { released: true, findings: [] };
  });
}

// Issue #1570: a note of an imported folder that the check refuses is held with
// its text. The privacy page (dashboard/content/legal.ts) says that this text is
// erased within thirty days, whatever the reason (owner, 2026-12-27). The hourly
// run takes it after 29, so a late run still keeps the promise.
const HELD_DAYS = 29;
const SECRET = `'["credential_candidate"]'::jsonb`;

// Whether the check refused this revision of a file.
export const heldRevision = (record: string): string =>
  `(${record}.security_status = 'QUARANTINED' AND ${record}.security_findings <> '[]'::jsonb)`;

// Whether it found a possible secret in it. A release never opens that one,
// because its check finds the value again.
export const secretRevision = (record: string): string =>
  `(${record}.security_status = 'QUARANTINED' AND ${record}.security_findings @> ${SECRET})`;

// Whether the check of the import itself holds this file. A quarantine that a
// person set, or that came with another record, is another reason, and its
// review needs the text: this is then false.
export const heldByImport = (artifact: string): string => `(${artifact}.security_status = 'QUARANTINED'
  AND EXISTS (SELECT 1 FROM canon.source_connection folder
    WHERE folder.connection_id = ${artifact}.connection_id AND folder.source_type = 'local')
  AND EXISTS (SELECT 1 FROM canon.source_record found
    WHERE found.artifact_id = ${artifact}.artifact_id AND ${heldRevision('found')})
  AND NOT EXISTS (SELECT 1 FROM canon.event held
    WHERE held.type = 'resource_quarantined'
      AND held.payload -> 'affected_artifact_ids' @> jsonb_build_array(${artifact}.artifact_id)
      AND NOT (COALESCE(held.payload ->> 'artifact_id', '') = ${artifact}.artifact_id
        AND COALESCE(held.payload -> 'security_findings', '[]'::jsonb) <> '[]'::jsonb)))`;

// The held texts that go now. Each one at its day. Before that, one that is held
// for a possible secret alone and whose file no longer has this content:
// repaired, deleted, excluded, or in a folder that was removed. A text with
// another reason keeps its days for a review.
const DUE = `artifact.tenant_id = current_setting('app.tenant_id', true) AND artifact.deleted_seq IS NULL
  AND ${heldByImport('artifact')}
  AND ((NOT EXISTS (SELECT 1 FROM canon.source_record other
          WHERE other.artifact_id = artifact.artifact_id AND NOT other.security_findings <@ ${SECRET})
      AND NOT EXISTS (SELECT 1 FROM canon.local_source_inventory file
          JOIN canon.source_connection folder ON folder.connection_id = file.connection_id AND folder.status <> 'revoked'
         WHERE file.artifact_id = artifact.artifact_id AND file.synchronization_state = 'current'
           AND file.content_sha256 = artifact.blob_sha256))
    OR EXISTS (SELECT 1 FROM canon.source_record since JOIN canon.event event ON event.seq = since.quarantined_seq
          WHERE since.artifact_id = artifact.artifact_id AND event.recorded_at <= $1::timestamptz))`;

// What a purge would erase now in one organization: numbers and days, never an
// id or a title. The deletions are those of purgeDeletedMana, and the held notes
// those of eraseHeldNotes below, which go only in an organization that the store
// serves. The day of a held note is the one it was held on.
export type DueErasures = {
  readonly deletions: number;
  readonly held: number;
  readonly oldestHeld: string | null;
};

export async function dueErasures(database: DatabaseClient, now: string, served: boolean): Promise<DueErasures> {
  const { rows } = await database.query<{ deletions: number; held: number; oldest: string | null }>(
    `SELECT (SELECT count(*)::int FROM canon.deletion_record record JOIN canon.artifact artifact ON artifact.artifact_id = record.artifact_id
              WHERE record.erased_seq IS NULL AND record.restored_seq IS NULL AND record.retain_until <= $2::timestamptz
                AND artifact.deleted_seq IS NOT NULL AND artifact.tenant_id = current_setting('app.tenant_id', true)) AS deletions,
            count(*)::int AS held,
            to_char(min((SELECT min(event.recorded_at) FROM canon.source_record since JOIN canon.event event ON event.seq = since.quarantined_seq
              WHERE since.artifact_id = artifact.artifact_id)) AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS oldest
       FROM canon.artifact artifact WHERE $3::boolean AND ${DUE}`, [heldBefore(now), now, served],
  );
  const [row] = rows;
  return { deletions: row?.deletions ?? 0, held: row?.held ?? 0, oldestHeld: row?.oldest ?? null };
}

const heldBefore = (now: string): string => new Date(Date.parse(now) - HELD_DAYS * 86_400_000).toISOString();

// One run erases at most this many held texts of one organization, and gives up
// after as many that fail.
const HELD_RUN = 200;

// The order of one run: another one at each `now`, and the same for the same
// one. A run has an end, so in a fixed order the records that never go would
// stand first at each hour, and keep the ones after them waiting for good.
export function inOrderOfRun<T extends { readonly artifact_id: string }>(rows: readonly T[], now: string): readonly T[] {
  const place = new Map(rows.map((row) => [row, sha256Hex(`${now} ${row.artifact_id}`)]));
  return [...rows].sort((a, b) => (place.get(a)! < place.get(b)! ? -1 : 1));
}

// For an import: one line for its first text that did not go. The name of the
// error only, because its message can hold a value.
export function heldLeftToPurge(): (error: unknown) => void {
  let told = false;
  return (error) => {
    if (!told) process.stderr.write(`Mana held notes left to the purge: ${error instanceof Error ? error.name : 'unknown error'}\n`);
    told = true;
  };
}

// Erases the held texts that are due, in one transaction each. A text that
// cannot go stays due, and the run goes on with the next one: `failure` hears
// each. Each run has an order of its own (inOrderOfRun). A run that stops leaves the rest due, and the hourly purge takes them.
// A dry run lists all that are due, without the limit of a run. The ledger keeps
// the quarantine with its reason and the hash of the content, the deletion and
// the erasure. The caller runs the projection step.
export async function eraseHeldNotes(input: {
  readonly database: TransactionalDatabase;
  readonly blobStore: BlobStore;
  readonly actorPrincipal: string;
  readonly now: string;
  // One folder; absent, each folder of the tenant.
  readonly connectionId?: string;
  readonly dryRun?: boolean;
  readonly deadline?: () => boolean;
  readonly failure: (error: unknown) => void;
}): Promise<readonly { readonly artifactId: string; readonly erased: boolean; readonly blobRemoved: boolean }[]> {
  const { database, blobStore, actorPrincipal, now } = input;
  const before = heldBefore(now);
  const due = await database.query<{ artifact_id: string; blob_sha256: string }>(
    `SELECT artifact.artifact_id, artifact.blob_sha256 FROM canon.artifact artifact
      WHERE ${DUE} AND ($2::text IS NULL OR artifact.connection_id = $2) ORDER BY artifact.created_seq`,
    [before, input.connectionId ?? null],
  );
  if (input.dryRun === true) return due.rows.map((row) => ({ artifactId: row.artifact_id, erased: false, blobRemoved: false }));
  const gone: { readonly artifactId: string; readonly erased: boolean; readonly blobRemoved: boolean }[] = [];
  let failed = 0;
  for (const { artifact_id: artifactId, blob_sha256: hash } of inOrderOfRun(due.rows, now)) {
    if (gone.length >= HELD_RUN || failed >= HELD_RUN || input.deadline?.() === true) break;
    const erased = await database.transaction(async (transaction) => {
      // The file can be back, or the record erased, since the list was read.
      await lockTenantLedger(transaction);
      const still = await transaction.query(
        `SELECT 1 FROM canon.artifact artifact WHERE ${DUE} AND artifact.artifact_id = $2`, [before, artifactId],
      );
      if (still.rows.length === 0) return false;
      const open = { transaction: async <T>(work: (inner: DatabaseTransaction) => Promise<T>): Promise<T> => work(transaction) };
      await deleteArtifact({ database: open, artifactId, reason: 'The held text of a file goes.', actorPrincipal, now });
      await eraseArtifactContent({ database: open, artifactId, actorPrincipal, now });
      // Before #1570, a repaired note with the same text under its properties
      // was recorded as this artifact. The next import takes it as a new note.
      await transaction.query("DELETE FROM canon.source_record WHERE artifact_id = $1 AND security_status = 'CLEAN'", [artifactId]);
      return true;
    }).catch((error: unknown) => {
      failed += 1;
      input.failure(error);
      return false;
    });
    if (!erased) continue;
    const removed = await removeUnnamedBlobsQuietly({ database, blobStore, hashes: [hash] });
    gone.push({ artifactId, erased: true, blobRemoved: removed.includes(hash) });
  }
  return gone;
}
