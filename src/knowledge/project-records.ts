import { basename } from 'node:path';
import type { DatabaseTransaction } from '../storage/database.ts';
import type { DatabaseClient } from '../storage/database.ts';
import type { BlobStore } from '../storage/blob-store.ts';
import { captureArtifacts } from '../ingestion/capture.ts';
import { normalizeDocument } from './document.ts';
import { sha256Hex } from './artifact-identity.ts';

export const PROJECT_RECORD_CONTENT_KIND = 'project_record';
export const PROJECT_RECORD_MAXIMUM_BYTES = 1024 * 1024;

type ProjectRecordDatabase = DatabaseClient & {
  transaction<T>(callback: (transaction: DatabaseTransaction) => Promise<T>): Promise<T>;
};

export type ProjectRecordRevision = {
  readonly revisionId: string;
  readonly recordKey: string;
  readonly revisionNumber: number;
  readonly artifactId: string;
  readonly parentRevisionId: string | null;
  readonly commitReason: string;
  readonly creatorPrincipal: string;
  readonly createdAt: string;
};

type RevisionRow = {
  revision_id: string;
  record_key: string;
  revision_number: number;
  artifact_id: string;
  parent_revision_id: string | null;
  commit_reason: string;
  creator_principal: string;
  created_at: Date | string;
};

function revisionFromRow(row: RevisionRow): ProjectRecordRevision {
  return {
    revisionId: row.revision_id,
    recordKey: row.record_key,
    revisionNumber: Number(row.revision_number),
    artifactId: row.artifact_id,
    parentRevisionId: row.parent_revision_id,
    commitReason: row.commit_reason,
    creatorPrincipal: row.creator_principal,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : new Date(row.created_at).toISOString(),
  };
}

function assertRecordKey(projectKey: string, recordKey: string): void {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/u.test(projectKey)
    || !/^[a-z0-9][a-z0-9/-]{0,159}$/u.test(recordKey)
    || !recordKey.startsWith(`${projectKey}/`)) {
    throw new Error('The project record key is not valid for this project.');
  }
}

function titleIn(text: string, fileName: string): string {
  const heading = /^#\s+(.+)$/mu.exec(text)?.[1]?.trim();
  return heading === undefined || heading === '' ? basename(fileName) : heading;
}

function linksIn(text: string): readonly string[] {
  const links: string[] = [];
  for (const match of text.matchAll(/https?:\/\/[^\s<>"')\]]+/giu)) {
    try {
      const url = new URL(match[0]);
      url.hash = '';
      links.push(url.href);
    } catch {
      // Ignore text that only resembles a URL.
    }
    if (links.length >= 200) break;
  }
  return [...new Set(links)].sort();
}

export async function projectRecordHistory(
  database: DatabaseClient,
  recordKey: string,
): Promise<readonly ProjectRecordRevision[]> {
  const result = await database.query<RevisionRow>(
    `SELECT revision_id, record_key, revision_number, artifact_id, parent_revision_id,
      commit_reason, creator_principal, created_at
     FROM canon.project_record_revision WHERE record_key = $1
     ORDER BY revision_number DESC`,
    [recordKey],
  );
  return result.rows.map(revisionFromRow);
}

// The current revision of every record the session sees: the highest
// revision number per key (Move 111). Row-level security scopes the tenant.
//
// `limit` caps the rows and asks for one more than it needs, so the caller
// learns there are more without a second count. The export takes it: this
// read had no bound at all, and every row it returns costs one blob read
// afterwards (2026-09-17).
export async function listCurrentProjectRecords(
  database: DatabaseClient, limit?: number,
): Promise<{ readonly revisions: readonly ProjectRecordRevision[]; readonly more: boolean }> {
  const capped = limit !== undefined && Number.isInteger(limit) && limit > 0;
  const result = await database.query<RevisionRow>(
    `SELECT DISTINCT ON (record_key) revision_id, record_key, revision_number, artifact_id,
       parent_revision_id, commit_reason, creator_principal, created_at
     FROM canon.project_record_revision
     ORDER BY record_key, revision_number DESC${capped ? ' LIMIT $1' : ''}`,
    capped ? [(limit as number) + 1] : [],
  );
  const rows = result.rows.map(revisionFromRow);
  return capped && rows.length > (limit as number)
    ? { revisions: rows.slice(0, limit as number), more: true }
    : { revisions: rows, more: false };
}

export async function recordProjectRevision(input: {
  readonly database: ProjectRecordDatabase;
  readonly blobStore: BlobStore;
  readonly connectionId: string;
  readonly projectKey: string;
  readonly recordKey: string;
  readonly fileName: string;
  readonly bytes: Uint8Array;
  readonly commitReason: string;
  readonly expectedParentRevisionId?: string;
  readonly actorPrincipal: string;
  readonly now: string;
}): Promise<ProjectRecordRevision> {
  assertRecordKey(input.projectKey, input.recordKey);
  if (input.bytes.byteLength > PROJECT_RECORD_MAXIMUM_BYTES) {
    throw new Error('The project record exceeds 1 MiB.');
  }
  if (input.commitReason.trim() !== input.commitReason || input.commitReason.length < 1
    || input.commitReason.length > 500) {
    throw new Error('The project record reason must contain from 1 through 500 characters without outer whitespace.');
  }
  const text = new TextDecoder('utf-8', { fatal: true }).decode(input.bytes).normalize('NFC').trim();
  if (text === '') throw new Error('The project record has no text.');
  const current = (await projectRecordHistory(input.database, input.recordKey))[0];
  if (current !== undefined && input.expectedParentRevisionId === undefined) {
    throw new Error(`The --parent option must equal the current revision ${current.revisionId}.`);
  }
  if (current === undefined && input.expectedParentRevisionId !== undefined) {
    throw new Error('A new project record cannot have a parent revision.');
  }
  if (current !== undefined && input.expectedParentRevisionId !== current.revisionId) {
    throw new Error('The project record parent is not the current revision.');
  }
  const revisionNumber = (current?.revisionNumber ?? 0) + 1;
  const contentSha256 = sha256Hex(input.bytes);
  const document = normalizeDocument({
    artifactId: 'pending',
    title: titleIn(text, input.fileName),
    body: text,
    sourceUrl: `akh-project://${input.projectKey}/${input.recordKey.slice(input.projectKey.length + 1)}`,
    authorId: input.recordKey,
    authorName: null,
    createdAt: input.now,
    language: 'en',
    links: linksIn(text),
  });
  const outcomes = await captureArtifacts({
    database: input.database,
    blobStore: input.blobStore,
    connectionId: input.connectionId,
    actorPrincipal: input.actorPrincipal,
    now: input.now,
    artifacts: [{
      nativeId: `${input.recordKey}:r${revisionNumber}:${contentSha256}`,
      bytes: input.bytes,
      body: document.body,
      dedupe: {
        normalizedText: document.body,
        authorId: input.recordKey,
        createdAt: '1970-01-01T00:00:00.000Z',
      },
      nativeMetadata: {
        source: 'project',
        project_key: input.projectKey,
        record_key: input.recordKey,
        revision_number: revisionNumber,
        content_sha256: contentSha256,
        content_kind: PROJECT_RECORD_CONTENT_KIND,
      },
      documentInput: {
        title: document.title,
        body: document.body,
        sourceUrl: document.sourceUrl,
        authorId: document.authorId,
        authorName: document.authorName,
        createdAt: document.createdAt,
        language: document.language,
        links: document.links,
      },
      role: 'captured',
      relations: [],
      nativeSensitive: false,
      contentType: 'text/markdown',
      maximumBytes: PROJECT_RECORD_MAXIMUM_BYTES,
      projectRecord: {
        recordKey: input.recordKey,
        revisionNumber,
        expectedParentRevisionId: current?.revisionId ?? null,
        commitReason: input.commitReason,
        creatorPrincipal: input.actorPrincipal,
      },
    }],
  });
  if (outcomes[0]?.outcome === 'quarantined') {
    throw new Error('The project record failed the content security checks.');
  }
  const revision = (await projectRecordHistory(input.database, input.recordKey))[0];
  if (revision === undefined || revision.revisionNumber !== revisionNumber) {
    throw new Error('The project record revision was not stored.');
  }
  return revision;
}
