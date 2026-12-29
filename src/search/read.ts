import type { AuthorizationAction } from '../authorization/vocabulary.ts';
import { buildAuthorizationPredicate } from '../authorization/predicate.ts';
import type { RequesterVector } from '../authorization/types.ts';
import { authorizationFacts, type AuthorizationFacts } from '../authorization/evaluation.ts';
import { sha256Hex } from '../knowledge/artifact-identity.ts';
import type { EvidenceBlock } from '../knowledge/document.ts';
import type { BlobStore } from '../storage/blob-store.ts';
import type { DatabaseClient } from '../storage/database.ts';
import { shownTitle } from '../security/content-checks.ts';
import type { MemoryState } from '../memory/explicit.ts';
import { activeGenerationId } from './search.ts';

export type ReadLevel = 0 | 1 | 2 | 3 | 4 | 5;

export type ProvenanceView = {
  readonly fromKind: string;
  readonly fromId: string;
  readonly toKind: string;
  readonly toId: string;
  readonly edgeType: string;
};

export type ArtifactReadResult = {
  readonly level: ReadLevel;
  readonly identity: {
    readonly artifactId: string;
    readonly documentId: string;
    readonly title: string;
    readonly sourceUrl: string;
    readonly sourceType: string;
  };
  readonly preview: null | { readonly text: string };
  readonly context: null | {
    readonly authorId: string;
    readonly authorName: string | null;
    readonly createdAt: string;
    readonly language: string | null;
    readonly links: readonly string[];
    readonly connectionId: string;
    readonly nativeUserId: string;
    readonly sourceNativeId: string | null;
    readonly contentKind: string;
  };
  readonly document: null | { readonly body: string };
  readonly evidence: null | {
    readonly blocks: readonly EvidenceBlock[];
    readonly provenance: readonly ProvenanceView[];
    readonly history: readonly ArtifactHistoryEntry[];
  };
  readonly original: null | {
    readonly contentType: string;
    readonly sha256: string;
    readonly bytes: number;
    readonly encoding: 'utf8' | 'base64';
    readonly content: string;
  };
};

export type ArtifactHistoryEntry = {
  readonly sequence: string;
  readonly type: string;
  readonly recordedAt: string;
  readonly validFrom: string;
  readonly actorPrincipal: string;
  readonly hash: string;
};

export type ArtifactAccessExplanation = {
  readonly artifactId: string;
  readonly decision: 'authorized';
  readonly action: 'explain';
  readonly policyEpoch: string;
  readonly projectionGenerationId: string;
  readonly factors: readonly string[];
};

type ReadCandidate = {
  artifact_id: string;
  document_id: string;
  title: string;
  body: string;
  source_url: string;
  author_id: string;
  author_name: string | null;
  created_at: Date | string;
  language: string | null;
  links: unknown;
  connection_id: string;
  source_type: string;
  native_user_id: string;
  source_native_id: string | null;
  blob_sha256: string;
  bytes: number | bigint;
  content_type: string;
  native_metadata: unknown;
};

export type ArtifactFamily = {
  readonly rootArtifactId: string;
  readonly members: readonly {
    readonly artifactId: string;
    readonly title: string;
    readonly preview: string;
    readonly sourceUrl: string;
    readonly contentKind: string;
    readonly label: 'post' | 'comment' | 'quoted post' | 'repost' | 'repost target' | 'reply context' | 'Article' | 'media' | 'captured page';
    readonly relation: 'root' | string;
  }[];
};

// The memory rows one exact read admits (issue #549). 'current' admits an
// active memory inside its validity window at the evaluation time, as the
// search candidate queries do, so a proposed, rejected, superseded or expired
// memory stays outside retrieval. A list admits a memory in a named state in
// any window; only the memory module names one. A non-memory row is unaffected.
// A superseded version in such a list needs its own authorization and that of
// its current head (#1425): the correction can raise the label or narrow the
// audience, and the stored version keeps its own.
export type MemoryReadStates = 'current' | readonly MemoryState[];

function memoryStateCondition(
  memoryStates: MemoryReadStates,
  evaluatedAt: string,
  parameterIndex: number,
): { readonly sql: string; readonly parameter: string | readonly string[] } {
  if (memoryStates === 'current') {
    return {
      sql: `(memory.artifact_id IS NULL OR (
      memory.state = 'active' AND memory.valid_from <= $${parameterIndex}::timestamptz
      AND (memory.valid_until IS NULL OR memory.valid_until > $${parameterIndex}::timestamptz)
    ))`,
      parameter: evaluatedAt,
    };
  }
  if (!Array.isArray(memoryStates) || memoryStates.length === 0
    || memoryStates.some((state) => typeof state !== 'string')) {
    throw new Error('The memory read states are not valid.');
  }
  return {
    sql: `(memory.artifact_id IS NULL OR (memory.state = ANY($${parameterIndex}::text[])
      AND ${VERSION_RELEASED}))`,
    parameter: [...memoryStates],
  };
}

// The condition on a memory row beside releasedVersions.
export const VERSION_RELEASED = "(memory.state <> 'superseded' OR memory.artifact_id IN (SELECT version_id FROM released_versions))";

// Only a record that was active once is a revision of its prior: a proposal
// also names the live memory it would correct, and corrects nothing yet.
export const WAS_ACTIVE = (record: string): string => `EXISTS (
    SELECT 1 FROM canon.memory_state_history history
     WHERE history.artifact_id = ${record} AND history.state = 'active')`;

// The current head of each superseded version among the sought artifacts. The
// head is the last revision that was active, also after its dismissal. The walk
// takes all versions as one set, because no index serves a superseded
// successor. UNION ends it at a seen record, so a cycle has no head.
export function versionHeads(sought: string): string {
  return `version_walk(version_id, artifact_id, tenant_id) AS (
  SELECT d.artifact_id, d.artifact_id, d.tenant_id FROM canon.memory_record d
  WHERE ${sought} AND d.state = 'superseded'
  UNION
  SELECT walk.version_id, later.artifact_id, later.tenant_id
  FROM version_walk walk
  JOIN canon.memory_record later ON later.prior_artifact_id = walk.artifact_id AND later.tenant_id = walk.tenant_id
  WHERE ${WAS_ACTIVE('later.artifact_id')}
), version_head AS MATERIALIZED (
  SELECT walk.version_id, walk.artifact_id FROM version_walk walk
  WHERE walk.artifact_id <> walk.version_id AND NOT EXISTS (
    SELECT 1 FROM canon.memory_record later
    WHERE later.prior_artifact_id = walk.artifact_id AND later.tenant_id = walk.tenant_id
      AND ${WAS_ACTIVE('later.artifact_id')})
)`;
}

// The superseded versions among the sought artifacts ($1) whose current head
// the same predicate admits. A version with no head is not released. A walk
// that ends at a superseded record lost the link to its head: it is refused too.
// A statement that starts with it needs WITH RECURSIVE.
export function releasedVersions(sought: string, predicateSql: string): string {
  return `${versionHeads(sought)}, released_versions AS MATERIALIZED (
  SELECT head.version_id FROM version_head head
  LEFT JOIN (
    SELECT a.artifact_id FROM derived.search_document d
    JOIN canon.artifact a ON a.artifact_id = d.artifact_id
    JOIN canon.policy_exposure e ON e.artifact_id = a.artifact_id
    JOIN canon.memory_record record ON record.artifact_id = a.artifact_id AND record.state IN ('active', 'rejected')
    WHERE d.artifact_id IN (SELECT artifact_id FROM version_head)
      AND ${predicateSql}
  ) readable ON readable.artifact_id = head.artifact_id
  GROUP BY head.version_id HAVING bool_and(readable.artifact_id IS NOT NULL)
)`;
}

// What one candidate query looks for, and what it returns of the artifacts
// that it admits: one artifact ($1 is its id), one list ($1 is the id array)
// by its ids or with its texts, the keyed memories after one
// key ($1), or those under one key prefix ($1).
const READ_TARGETS = {
  one: { condition: 'd.artifact_id = $1', result: 'SELECT * FROM authorized_candidates WHERE artifact_id = $1' },
  list: {
    condition: 'd.artifact_id = ANY($1::text[])',
    result: 'SELECT artifact_id, document_id FROM authorized_candidates WHERE artifact_id = ANY($1::text[])',
  },
  texts: { condition: 'd.artifact_id = ANY($1::text[])', result: 'SELECT artifact_id, title, body FROM authorized_candidates' },
  memories: {
    condition: 'memory.memory_key COLLATE "C" > $1',
    result: 'SELECT artifact_id, memory_key FROM authorized_candidates ORDER BY memory_key COLLATE "C", artifact_id',
  },
  family: {
    condition: 'left(memory.memory_key, length($1)) = $1',
    result: 'SELECT artifact_id, memory_key FROM authorized_candidates',
  },
} as const;

function readCandidateQuery(
  requester: RequesterVector,
  action: AuthorizationAction,
  evaluatedAt: string,
  generationId: string,
  authorization: AuthorizationFacts,
  target: keyof typeof READ_TARGETS,
  memoryStates: MemoryReadStates,
): {
  readonly sql: string;
  readonly parameters: readonly (string | number | boolean | readonly string[])[];
  readonly denied: boolean;
} {
  const predicate = buildAuthorizationPredicate(requester, {
    action,
    evaluatedAt,
    currentPolicyEpoch: authorization.currentPolicyEpoch,
    generationId,
    grantRevoked: authorization.grantRevoked,
    dedicatedApprovals: [],
    combinationLimits: {},
    parameterOffset: 2,
  });
  if (predicate.admitsNothing) {
    return { sql: 'SELECT NULL WHERE FALSE', parameters: [], denied: true };
  }
  const memory = memoryStateCondition(memoryStates, evaluatedAt, 2 + predicate.parameters.length);
  const released = memoryStates === 'current' ? '' : `${releasedVersions(READ_TARGETS[target].condition, predicate.sql)}, `;
  return {
    sql: `
WITH RECURSIVE ${released}authorized_candidates AS MATERIALIZED (
  SELECT d.artifact_id, d.document_id, d.title, d.body, d.source_url,
    v.author_id, v.author_name, v.created_at, v.language, v.links,
    a.connection_id, a.source_native_id, a.blob_sha256, a.bytes, a.content_type, a.native_metadata,
    s.source_type, s.native_user_id, memory.memory_key
  FROM derived.search_document d
  JOIN canon.artifact a ON a.artifact_id = d.artifact_id
  JOIN canon.document_version v ON v.document_id = d.document_id
  JOIN canon.policy_exposure e ON e.artifact_id = a.artifact_id
  JOIN canon.source_connection s ON s.connection_id = a.connection_id
  LEFT JOIN canon.memory_record memory ON memory.artifact_id = a.artifact_id
  WHERE ${READ_TARGETS[target].condition}
    AND ${predicate.sql}
    AND ${memory.sql}
)
${READ_TARGETS[target].result}`,
    parameters: [...predicate.parameters, memory.parameter],
    denied: false,
  };
}

function instant(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function stringArray(value: unknown): readonly string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function preview(body: string): string {
  const text = body.replace(/\s+/gu, ' ').trim();
  return text.length <= 480 ? text : `${text.slice(0, 477).trimEnd()}…`;
}

function contentKind(metadata: unknown, sourceType: string): string {
  if (typeof metadata === 'object' && metadata !== null && !Array.isArray(metadata)) {
    const value = (metadata as Record<string, unknown>).content_kind;
    if (typeof value === 'string' && value !== '') return value;
  }
  return sourceType === 'web' ? 'web_page' : 'x_post';
}

async function authorizedCandidate(input: {
  readonly database: DatabaseClient;
  readonly artifactId: string;
  readonly action: AuthorizationAction;
  readonly requester: RequesterVector;
  readonly evaluatedAt: string;
  readonly generationId: string;
  readonly authorization: AuthorizationFacts;
  readonly memoryStates: MemoryReadStates;
}): Promise<ReadCandidate | null> {
  const prepared = readCandidateQuery(
    input.requester,
    input.action,
    input.evaluatedAt,
    input.generationId,
    input.authorization,
    'one',
    input.memoryStates,
  );
  if (prepared.denied) return null;
  const result = await input.database.query<ReadCandidate>(prepared.sql, [
    input.artifactId,
    ...prepared.parameters,
  ]);
  return result.rows[0] ?? null;
}

async function provenanceFor(input: {
  readonly database: DatabaseClient;
  readonly artifactId: string;
  readonly requester: RequesterVector;
  readonly evaluatedAt: string;
  readonly generationId: string;
  readonly authorization: AuthorizationFacts;
  readonly memoryStates: MemoryReadStates;
}): Promise<readonly ProvenanceView[]> {
  const result = await input.database.query<{
    from_kind: string;
    from_id: string;
    to_kind: string;
    to_id: string;
    edge_type: string;
  }>(
    `SELECT from_kind, from_id, to_kind, to_id, edge_type
     FROM canon.provenance_edge
     WHERE (from_kind = 'artifact' AND from_id = $1)
        OR (to_kind = 'artifact' AND to_id = $1)
     ORDER BY edge_type, from_kind, from_id`,
    [input.artifactId],
  );
  const visible: ProvenanceView[] = [];
  for (const edge of result.rows) {
    const relatedId = edge.from_kind === 'artifact' && edge.from_id !== input.artifactId
      ? edge.from_id
      : edge.to_kind === 'artifact' && edge.to_id !== input.artifactId
        ? edge.to_id
        : null;
    if (relatedId !== null && await authorizedCandidate({
      database: input.database,
      artifactId: relatedId,
      action: 'get',
      requester: input.requester,
      evaluatedAt: input.evaluatedAt,
      generationId: input.generationId,
      authorization: input.authorization,
      memoryStates: input.memoryStates,
    }) === null) continue;
    visible.push({
      fromKind: edge.from_kind,
      fromId: edge.from_id,
      toKind: edge.to_kind,
      toId: edge.to_id,
      edgeType: edge.edge_type,
    });
  }
  return visible;
}

// The events of one artifact. The bare expressions match the indexes
// event_artifact_id and event_affected_artifacts (#1130); a row with no
// affected_artifact_ids array gives null, which is no match.
export const ARTIFACT_HISTORY_SQL = `SELECT seq, type, recorded_at, valid_from, actor_principal, hash
     FROM canon.event
     WHERE payload ->> 'artifact_id' = $1
        OR payload -> 'affected_artifact_ids' @> jsonb_build_array($1::text)
     ORDER BY seq`;

async function historyFor(database: DatabaseClient, artifactId: string): Promise<readonly ArtifactHistoryEntry[]> {
  const result = await database.query<{
    seq: number | bigint;
    type: string;
    recorded_at: Date | string;
    valid_from: Date | string;
    actor_principal: string;
    hash: string;
  }>(
    ARTIFACT_HISTORY_SQL,
    [artifactId],
  );
  return result.rows.map((row) => ({
    sequence: BigInt(row.seq).toString(),
    type: row.type,
    recordedAt: instant(row.recorded_at),
    validFrom: instant(row.valid_from),
    actorPrincipal: row.actor_principal,
    hash: row.hash,
  }));
}

// The blocks of documents that the caller has already authorized.
async function blocksOfDocuments(
  database: DatabaseClient, documentIds: readonly string[],
): Promise<readonly EvidenceBlock[]> {
  const blocks = await database.query<{
    block_id: string; document_id: string; ordinal: number; kind: 'paragraph'; start_offset: number; end_offset: number;
    text: string; content_sha256: string; coordinate_unit: 'utf16_code_unit'; parser_version: 'akh2-text-v1';
  }>(
    `SELECT block_id, document_id, ordinal, kind, start_offset, end_offset,
      text, content_sha256, coordinate_unit, parser_version
     FROM canon.evidence_block WHERE document_id = ANY($1::text[]) ORDER BY document_id, ordinal`,
    [[...documentIds]],
  );
  return blocks.rows.map((block) => ({
    blockId: block.block_id, documentId: block.document_id, ordinal: block.ordinal, kind: block.kind,
    startOffset: block.start_offset, endOffset: block.end_offset, text: block.text,
    contentSha256: block.content_sha256, coordinateUnit: block.coordinate_unit, parserVersion: block.parser_version,
  }));
}

export async function readArtifact(input: {
  readonly database: DatabaseClient;
  readonly blobStore: BlobStore;
  readonly artifactId: string;
  readonly level: ReadLevel;
  readonly requester: RequesterVector;
  readonly evaluatedAt: string;
  // Absent: 'current'. Only a memory-module read names other states.
  readonly memoryStates?: MemoryReadStates;
}): Promise<ArtifactReadResult | null> {
  const generationId = await activeGenerationId(input.database);
  if (generationId === null) return null;
  const authorization = await authorizationFacts(input.database, input.requester);
  const memoryStates = input.memoryStates ?? 'current';
  const candidate = await authorizedCandidate({
    database: input.database,
    artifactId: input.artifactId,
    action: 'get',
    requester: input.requester,
    evaluatedAt: input.evaluatedAt,
    generationId,
    authorization,
    memoryStates,
  });
  if (candidate === null) return null;

  let evidence: ArtifactReadResult['evidence'] = null;
  if (input.level >= 4) {
    evidence = {
      blocks: await blocksOfDocuments(input.database, [candidate.document_id]),
      provenance: await provenanceFor({
        database: input.database,
        artifactId: input.artifactId,
        requester: input.requester,
        evaluatedAt: input.evaluatedAt,
        generationId,
        authorization,
        memoryStates,
      }),
      // The event history is released under its own action, as
      // artifactHistory releases it: a get grant reads no history.
      history: await authorizedCandidate({
        database: input.database,
        artifactId: input.artifactId,
        action: 'history',
        requester: input.requester,
        evaluatedAt: input.evaluatedAt,
        generationId,
        authorization,
        memoryStates,
      }) === null ? [] : await historyFor(input.database, input.artifactId),
    };
  }

  let original: ArtifactReadResult['original'] = null;
  if (input.level >= 5) {
    const bytes = await input.blobStore.get(candidate.blob_sha256);
    if (bytes.byteLength !== Number(candidate.bytes) || sha256Hex(bytes) !== candidate.blob_sha256) {
      throw new Error('The artifact bytes do not match the canonical hash.');
    }
    let encoding: 'utf8' | 'base64' = 'base64';
    let content = Buffer.from(bytes).toString('base64');
    try {
      content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      encoding = 'utf8';
    } catch {
      // Binary artifacts use base64.
    }
    original = {
      contentType: candidate.content_type,
      sha256: candidate.blob_sha256,
      bytes: Number(candidate.bytes),
      encoding,
      content,
    };
  }

  return {
    level: input.level,
    identity: {
      artifactId: candidate.artifact_id,
      documentId: candidate.document_id,
      title: shownTitle(candidate.title),
      sourceUrl: candidate.source_url,
      sourceType: candidate.source_type,
    },
    preview: input.level >= 1 ? { text: preview(candidate.body) } : null,
    context: input.level >= 2 ? {
      authorId: candidate.author_id,
      authorName: candidate.author_name,
      createdAt: instant(candidate.created_at),
      language: candidate.language,
      links: stringArray(candidate.links),
      connectionId: candidate.connection_id,
      nativeUserId: candidate.native_user_id,
      sourceNativeId: candidate.source_native_id,
      contentKind: contentKind(candidate.native_metadata, candidate.source_type),
    } : null,
    document: input.level >= 3 ? { body: candidate.body } : null,
    evidence,
    original,
  };
}

type ReadableListInput = {
  readonly database: DatabaseClient;
  readonly artifactIds: readonly string[];
  readonly requester: RequesterVector;
  readonly evaluatedAt: string;
  // Absent: 'current'. Only a memory-module call names other states.
  readonly memoryStates?: MemoryReadStates;
};

// The artifacts of one list that readArtifact returns for the requester, each
// with its document, in one candidate query. An unreadable artifact is absent.
async function readableDocuments(input: ReadableListInput): Promise<ReadonlyMap<string, string>> {
  if (input.artifactIds.length === 0) return new Map();
  const generationId = await activeGenerationId(input.database);
  if (generationId === null) return new Map();
  const prepared = readCandidateQuery(
    input.requester, 'get', input.evaluatedAt, generationId,
    await authorizationFacts(input.database, input.requester), 'list', input.memoryStates ?? 'current',
  );
  if (prepared.denied) return new Map();
  const result = await input.database.query<{ artifact_id: string; document_id: string }>(prepared.sql, [
    [...input.artifactIds],
    ...prepared.parameters,
  ]);
  return new Map(result.rows.map((row) => [row.artifact_id, row.document_id]));
}

export async function readableArtifactIds(input: ReadableListInput): Promise<ReadonlySet<string>> {
  return new Set((await readableDocuments(input)).keys());
}

type ReaderInput = Omit<ReadableListInput, 'artifactIds' | 'memoryStates'>;

// The rows of one candidate query for the `get` action, or none when the
// requester may read nothing.
async function readableRows<Row extends object>(
  input: ReaderInput, target: keyof typeof READ_TARGETS, sought: string | readonly string[],
): Promise<readonly Row[]> {
  const generationId = await activeGenerationId(input.database);
  if (generationId === null) return [];
  const prepared = readCandidateQuery(
    input.requester, 'get', input.evaluatedAt, generationId,
    await authorizationFacts(input.database, input.requester), target, 'current',
  );
  if (prepared.denied) return [];
  return (await input.database.query<Row>(prepared.sql, [sought, ...prepared.parameters])).rows;
}

// The title and the body that readArtifact returns at level 3, for one list.
// An unreadable artifact is absent from the map.
export async function readableTexts(
  input: ReadableListInput,
): Promise<ReadonlyMap<string, { readonly title: string; readonly body: string }>> {
  if (input.artifactIds.length === 0) return new Map();
  const rows = await readableRows<{ artifact_id: string; title: string; body: string }>(input, 'texts', [...input.artifactIds]);
  return new Map(rows.map((row) => [row.artifact_id, { title: shownTitle(row.title), body: row.body }]));
}

// The newest active memories that this person wrote and this requester reads,
// newest first. The candidates are five times as many as asked, so the cost
// does not grow with the store. The joins start from those rows: from a list of
// ids, Postgres read the whole store and took 20 times as long (2026-12-27).
export async function newestReadableMemories(input: ReaderInput & {
  readonly excludedArtifactId: string | null; readonly collectionIds: readonly string[] | null; readonly limit: number;
}): Promise<readonly { readonly title: string; readonly text: string }[]> {
  const generationId = await activeGenerationId(input.database);
  if (generationId === null) return [];
  const facts = await authorizationFacts(input.database, input.requester);
  const predicate = buildAuthorizationPredicate(input.requester, {
    action: 'get', evaluatedAt: input.evaluatedAt, currentPolicyEpoch: facts.currentPolicyEpoch, generationId,
    grantRevoked: facts.grantRevoked, dedicatedApprovals: [], combinationLimits: {}, parameterOffset: 6,
  });
  if (predicate.admitsNothing) return [];
  const { rows } = await input.database.query<{ title: string; body: string }>(`
WITH own AS MATERIALIZED (
  SELECT memory.artifact_id, memory.created_seq FROM canon.memory_record memory
  WHERE memory.creator_principal = $1 AND memory.state = 'active' AND ($2::text IS NULL OR memory.artifact_id <> $2)
    AND memory.valid_from <= $5::timestamptz AND (memory.valid_until IS NULL OR memory.valid_until > $5::timestamptz)
    AND ($3::text[] IS NULL OR EXISTS (
      SELECT 1 FROM canon.collection_membership membership
      WHERE membership.artifact_id = memory.artifact_id AND membership.removed_seq IS NULL AND membership.collection_id = ANY($3::text[])))
  ORDER BY memory.created_seq DESC LIMIT 5 * $4::int
)
SELECT d.title, d.body FROM own
JOIN derived.search_document d ON d.artifact_id = own.artifact_id
JOIN canon.artifact a ON a.artifact_id = own.artifact_id
JOIN canon.policy_exposure e ON e.artifact_id = own.artifact_id
WHERE ${predicate.sql}
ORDER BY own.created_seq DESC, own.artifact_id LIMIT $4`, [
    input.requester.identity.principalId, input.excludedArtifactId, input.collectionIds, input.limit, input.evaluatedAt, ...predicate.parameters,
  ]);
  return rows.map((row) => ({ title: shownTitle(row.title), text: row.body }));
}

// The keyed memories after one key, in code-point order. A key is listed
// only when the requester may read the active memory under it now, so no
// caller learns the name or the number of the other keys.
export async function readableMemoriesAfter(
  input: ReaderInput & { readonly after: string },
): Promise<readonly { readonly artifactId: string; readonly memoryKey: string }[]> {
  const rows = await readableRows<{ artifact_id: string; memory_key: string }>(input, 'memories', input.after);
  return rows.map((row) => ({ artifactId: row.artifact_id, memoryKey: row.memory_key }));
}

// How many active memories under one key prefix the requester may read now, as
// one number: no title and no body leaves the database. `except` is one key
// that does not count.
export async function readableMemoryCount(input: ReaderInput & {
  readonly prefix: string; readonly except: string; readonly collectionIds?: readonly string[];
}): Promise<number> {
  const generationId = await activeGenerationId(input.database);
  if (generationId === null) return 0;
  const prepared = readCandidateQuery(
    input.requester, 'get', input.evaluatedAt, generationId,
    await authorizationFacts(input.database, input.requester), 'family', 'current',
  );
  if (prepared.denied) return 0;
  const next = prepared.parameters.length + 2;
  const { rows } = await input.database.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM (${prepared.sql}) seen
     WHERE seen.memory_key <> $${next}::text
       AND ($${next + 1}::text[] IS NULL OR EXISTS (
         SELECT 1 FROM canon.collection_membership member
         WHERE member.artifact_id = seen.artifact_id AND member.removed_seq IS NULL
           AND member.collection_id = ANY($${next + 1}::text[])))`,
    [input.prefix, ...prepared.parameters, input.except, input.collectionIds === undefined ? null : [...input.collectionIds]],
  );
  return rows[0]?.count ?? 0;
}

// The evidence blocks that readArtifact returns at level 4, for one list. An
// unreadable artifact is absent from the map.
export async function readEvidenceBlocks(input: ReadableListInput): Promise<ReadonlyMap<string, readonly EvidenceBlock[]>> {
  const documents = await readableDocuments(input);
  const blocks = documents.size === 0 ? [] : await blocksOfDocuments(input.database, [...documents.values()]);
  return new Map([...documents].map(([artifactId, documentId]) => (
    [artifactId, blocks.filter((block) => block.documentId === documentId)])));
}

export async function readArtifactFamily(input: {
  readonly database: DatabaseClient;
  readonly artifactId: string;
  readonly requester: RequesterVector;
  readonly evaluatedAt: string;
}): Promise<ArtifactFamily | null> {
  const generationId = await activeGenerationId(input.database);
  if (generationId === null) return null;
  const authorization = await authorizationFacts(input.database, input.requester);
  const root = await authorizedCandidate({
    database: input.database, artifactId: input.artifactId, action: 'get',
    requester: input.requester, evaluatedAt: input.evaluatedAt, generationId, authorization,
    memoryStates: 'current',
  });
  if (root === null) return null;
  const edges = await input.database.query<{
    from_id: string; to_id: string; edge_type: string;
  }>(`SELECT from_id, to_id, edge_type FROM canon.provenance_edge
      WHERE from_kind = 'artifact' AND to_kind = 'artifact'
        AND edge_type IN ('quotes', 'reposts', 'replies_to', 'attached_to', 'captured_from')
      ORDER BY edge_type, from_id, to_id`);
  const relationById = new Map<string, string>([[input.artifactId, 'root']]);
  const candidateById = new Map([[input.artifactId, root]]);
  const refused = new Set<string>();
  const queue = [input.artifactId];
  while (queue.length > 0 && relationById.size < 100) {
    const current = queue.shift();
    if (current === undefined) break;
    for (const edge of edges.rows) {
      const next = edge.from_id === current ? edge.to_id : edge.to_id === current ? edge.from_id : null;
      if (next === null || relationById.has(next) || refused.has(next)) continue;
      // A neighbour the requester cannot read is not a member, and the walk
      // does not continue through it.
      const candidate = await authorizedCandidate({
        database: input.database, artifactId: next, action: 'get', requester: input.requester,
        evaluatedAt: input.evaluatedAt, generationId, authorization, memoryStates: 'current',
      });
      if (candidate === null) {
        refused.add(next);
        continue;
      }
      candidateById.set(next, candidate);
      relationById.set(next, edge.edge_type);
      queue.push(next);
    }
  }
  const rootRelation = edges.rows.find((edge) => edge.from_id === input.artifactId
    && relationById.has(edge.to_id)
    && ['quotes', 'reposts', 'replies_to'].includes(edge.edge_type))?.edge_type;
  const members: ArtifactFamily['members'][number][] = [];
  for (const [artifactId, relation] of relationById) {
    const candidate = candidateById.get(artifactId);
    if (candidate === undefined) continue;
    if (candidate.source_type === 'memory' && artifactId !== input.artifactId) continue;
    const kind = contentKind(candidate.native_metadata, candidate.source_type);
    const label: ArtifactFamily['members'][number]['label'] = kind === 'x_article' ? 'Article'
      : kind === 'x_media' ? 'media'
        : kind === 'web_page' ? 'captured page'
          : artifactId === input.artifactId && rootRelation === 'quotes' ? 'comment'
            : artifactId === input.artifactId && rootRelation === 'reposts' ? 'repost'
              : relation === 'quotes' ? 'quoted post'
                : relation === 'reposts' ? 'repost target'
                  : relation === 'replies_to' ? 'reply context' : 'post';
    members.push({
      artifactId, title: shownTitle(candidate.title), preview: preview(candidate.body),
      sourceUrl: candidate.source_url,
      contentKind: kind, label, relation,
    });
  }
  members.sort((left, right) => {
    if (left.artifactId === input.artifactId) return -1;
    if (right.artifactId === input.artifactId) return 1;
    const order: Readonly<Record<string, number>> = { x_article: 1, x_post: 2, web_page: 3, x_media: 4 };
    return (order[left.contentKind] ?? 9) - (order[right.contentKind] ?? 9)
      || left.artifactId.localeCompare(right.artifactId);
  });
  return { rootArtifactId: input.artifactId, members };
}

export async function explainArtifactAccess(input: {
  readonly database: DatabaseClient;
  readonly artifactId: string;
  readonly requester: RequesterVector;
  readonly evaluatedAt: string;
}): Promise<ArtifactAccessExplanation | null> {
  const generationId = await activeGenerationId(input.database);
  if (generationId === null) return null;
  const authorization = await authorizationFacts(input.database, input.requester);
  const candidate = await authorizedCandidate({
    database: input.database,
    artifactId: input.artifactId,
    action: 'explain',
    requester: input.requester,
    evaluatedAt: input.evaluatedAt,
    generationId,
    authorization,
    memoryStates: 'current',
  });
  if (candidate === null) return null;
  return {
    artifactId: candidate.artifact_id,
    decision: 'authorized',
    action: 'explain',
    policyEpoch: input.requester.policyEpoch.toString(),
    projectionGenerationId: generationId,
    factors: [
      'The requester grant is active.',
      'The requester has the requested explain action.',
      'The field clearance includes the artifact classification.',
      'The artifact is published and is not quarantined or deleted.',
      'The projection policy version matches the canonical policy version.',
    ],
  };
}

export async function artifactHistory(input: {
  readonly database: DatabaseClient;
  readonly artifactId: string;
  readonly requester: RequesterVector;
  readonly evaluatedAt: string;
}): Promise<readonly ArtifactHistoryEntry[] | null> {
  const generationId = await activeGenerationId(input.database);
  if (generationId === null) return null;
  const authorization = await authorizationFacts(input.database, input.requester);
  const candidate = await authorizedCandidate({
    database: input.database,
    artifactId: input.artifactId,
    action: 'history',
    requester: input.requester,
    evaluatedAt: input.evaluatedAt,
    generationId,
    authorization,
    memoryStates: 'current',
  });
  return candidate === null ? null : historyFor(input.database, input.artifactId);
}
