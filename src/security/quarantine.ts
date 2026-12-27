import { checkContent, cleanTitle, shownTitle } from './content-checks.ts';
import { appendEvent, lockTenantLedger } from '../storage/repository.ts';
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
