import { buildAuthorizationPredicate } from '../authorization/predicate.ts';
import type { RequesterVector } from '../authorization/types.ts';
import { authorizationFacts } from '../authorization/evaluation.ts';
import type { DatabaseClient } from '../storage/database.ts';
import { shownTitle } from '../security/content-checks.ts';
import { resolveCollectionScope } from '../knowledge/collections.ts';
import { activeGenerationId, CURRENT_SKILL_SQL } from './search.ts';
import { prepareLexicalQuery } from './query.ts';

export const EVIDENCE_BLOCK_SEARCH_MODES = ['exact_phrase', 'lexical'] as const;
export type EvidenceBlockSearchMode = typeof EVIDENCE_BLOCK_SEARCH_MODES[number];

export type EvidenceBlockHit = {
  readonly blockId: string;
  readonly documentId: string;
  readonly artifactId: string;
  readonly ordinal: number;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly text: string;
  readonly contentSha256: string;
  readonly title: string;
  readonly sourceUrl: string;
  readonly contentKind: string;
  readonly source: {
    readonly type: string;
    readonly connectionId: string;
  };
  readonly speakerId: string | null;
  readonly speakerName: string | null;
  readonly occurredAt: string | null;
  readonly sourceContextId: string | null;
  readonly rank: number;
};

export type EvidenceBlockSearchResult = {
  readonly mode: EvidenceBlockSearchMode;
  readonly limit: number;
  readonly blocks: readonly EvidenceBlockHit[];
  readonly overflow: boolean;
};

type BlockRow = {
  block_id: string;
  document_id: string;
  artifact_id: string;
  ordinal: number;
  start_offset: number;
  end_offset: number;
  text: string;
  content_sha256: string;
  title: string;
  source_url: string;
  content_kind: string | null;
  source_type: string;
  connection_id: string;
  speaker_id: string | null;
  speaker_name: string | null;
  metadata_occurred_at: string | null;
  document_created_at: Date | string | null;
  source_context_id: string | null;
  block_rank: number;
};

const utcTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u;

function normalizedForExactMatch(value: string): string {
  return value.normalize('NFC').replace(/\s+/gu, ' ').trim().toLocaleLowerCase();
}

function occurredAt(row: BlockRow): string | null {
  if (row.metadata_occurred_at !== null && utcTimestamp.test(row.metadata_occurred_at)) {
    return row.metadata_occurred_at;
  }
  if (row.document_created_at === null) return null;
  const held = new Date(row.document_created_at);
  return Number.isNaN(held.getTime()) ? null : held.toISOString();
}

function emptyResult(mode: EvidenceBlockSearchMode, limit: number): EvidenceBlockSearchResult {
  return { mode, limit, blocks: [], overflow: false };
}

export async function searchEvidenceBlocks(input: {
  readonly database: DatabaseClient;
  readonly query: string;
  readonly mode: EvidenceBlockSearchMode;
  readonly requester: RequesterVector;
  readonly evaluatedAt: string;
  readonly collectionIds?: readonly string[];
  readonly limit?: number;
  readonly broad?: boolean;
  readonly occurredFrom?: string;
  readonly occurredThrough?: string;
}): Promise<EvidenceBlockSearchResult> {
  const query = input.query.trim();
  if (query === '') throw new Error('The evidence block query must not be empty.');
  const limit = input.limit ?? 20;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error('The evidence block search limit must be an integer from 1 through 100.');
  }
  for (const bound of [input.occurredFrom, input.occurredThrough]) {
    if (bound !== undefined && !utcTimestamp.test(bound)) {
      throw new Error('An evidence block time bound must be a UTC timestamp.');
    }
  }
  const generationId = await activeGenerationId(input.database);
  if (generationId === null) return emptyResult(input.mode, limit);
  const authorization = await authorizationFacts(input.database, input.requester);
  const collectionIds = input.collectionIds === undefined
    ? undefined : await resolveCollectionScope(input.database, input.collectionIds);
  const predicate = buildAuthorizationPredicate(input.requester, {
    action: 'search',
    evaluatedAt: input.evaluatedAt,
    currentPolicyEpoch: authorization.currentPolicyEpoch,
    generationId,
    grantRevoked: authorization.grantRevoked,
    dedicatedApprovals: [],
    combinationLimits: {},
    parameterOffset: 4,
  });
  if (predicate.admitsNothing) return emptyResult(input.mode, limit);
  const lexical = prepareLexicalQuery(query);
  if (input.mode === 'lexical' && lexical.keyTerms.length === 0) return emptyResult(input.mode, limit);
  const collectionParameter = 4 + predicate.parameters.length;
  const windowBase = collectionParameter + (collectionIds === undefined ? 0 : 1);
  const occurredExpression = `COALESCE(
      CASE WHEN a.native_metadata ->> 'occurred_at' ~ '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}'
        THEN (a.native_metadata ->> 'occurred_at')::timestamptz ELSE NULL END,
      v.created_at)`;
  const windowClauses: string[] = [];
  const windowParameters: string[] = [];
  if (input.occurredFrom !== undefined) {
    windowClauses.push(`AND ${occurredExpression} >= $${windowBase + windowParameters.length}::timestamptz`);
    windowParameters.push(input.occurredFrom);
  }
  if (input.occurredThrough !== undefined) {
    windowClauses.push(`AND ${occurredExpression} <= $${windowBase + windowParameters.length}::timestamptz`);
    windowParameters.push(input.occurredThrough);
  }
  const scopeCte = collectionIds === undefined ? '' : `,
scoped_candidates AS MATERIALIZED (
  SELECT authorized_candidates.* FROM authorized_candidates
  WHERE EXISTS (
    SELECT 1 FROM canon.collection_membership membership
    WHERE membership.artifact_id = authorized_candidates.artifact_id
      AND membership.removed_seq IS NULL
      AND membership.collection_id = ANY($${collectionParameter}::text[])
  )
)`;
  const candidateSource = collectionIds === undefined ? 'authorized_candidates' : 'scoped_candidates';
  const match = input.mode === 'exact_phrase'
    ? "b.search_vector @@ phraseto_tsquery('simple', $1)"
    : "b.search_vector @@ to_tsquery('simple', $2)";
  const precise = input.mode === 'exact_phrase'
    ? 'TRUE'
    : "b.search_vector @@ plainto_tsquery('simple', $1)";
  // #907: only a block that its stage keeps is ranked. The AND and the phrase
  // rank of a block without that match is 0, so only a match pays for them.
  const rank = input.mode === 'exact_phrase'
    ? "ts_rank_cd(v.search_vector, phraseto_tsquery('simple', $2))"
    : `(GREATEST(
      CASE WHEN staged.precise_match THEN ts_rank_cd(v.search_vector, plainto_tsquery('simple', $1)) * 4 ELSE 0 END,
      ts_rank_cd(v.search_vector, to_tsquery('simple', $2))
    ) + CASE WHEN staged.precise_match AND v.search_vector @@ phraseto_tsquery('simple', $1)
      THEN ts_rank_cd(v.search_vector, phraseto_tsquery('simple', $1)) * 2 ELSE 0 END)`;
  const rows = await input.database.query<BlockRow>(`
WITH authorized_candidates AS MATERIALIZED (
  SELECT d.artifact_id, d.document_id, d.title, d.source_url,
    a.connection_id, s.source_type,
    COALESCE(a.native_metadata ->> 'content_kind', CASE s.source_type WHEN 'web' THEN 'web_page' ELSE 'x_post' END) AS content_kind,
    COALESCE(a.native_metadata ->> 'speaker_id', v.author_id) AS speaker_id,
    COALESCE(a.native_metadata ->> 'speaker_name', v.author_name) AS speaker_name,
    a.native_metadata ->> 'occurred_at' AS metadata_occurred_at,
    v.created_at AS document_created_at,
    COALESCE(
      a.native_metadata ->> 'conversation_id',
      a.native_metadata ->> 'source_context_id',
      session.session_id
    ) AS source_context_id
  FROM derived.search_document d
  JOIN canon.artifact a ON a.artifact_id = d.artifact_id
  JOIN canon.policy_exposure e ON e.artifact_id = a.artifact_id
  JOIN canon.source_connection s ON s.connection_id = a.connection_id
  JOIN canon.document_version v ON v.document_id = d.document_id
  LEFT JOIN canon.memory_record memory ON memory.artifact_id = a.artifact_id
  LEFT JOIN canon.session_message session ON session.artifact_id = a.artifact_id
  WHERE ${predicate.sql}
    AND (s.source_type <> 'memory' OR (
      memory.state = 'active' AND memory.valid_from <= $3::timestamptz
      AND (memory.valid_until IS NULL OR memory.valid_until > $3::timestamptz)
    ) OR session.message_id IS NOT NULL)
    AND ${CURRENT_SKILL_SQL}
    ${windowClauses.join('\n    ')}
)${scopeCte},
matched_blocks AS MATERIALIZED (
  SELECT candidates.*, b.block_id, b.ordinal, b.start_offset, b.end_offset,
    b.text, b.content_sha256, b.search_vector,
    (${precise}) AS precise_match
  FROM ${candidateSource} candidates
  -- The planner expects one candidate, so with no statistics (PGlite never
  -- has any) it read the whole text index again for each one: 5,000 records
  -- took 42 s. OFFSET 0 keeps the match out of the index choice, so each
  -- candidate reads its own blocks only.
  CROSS JOIN LATERAL (
    SELECT block.* FROM canon.evidence_block block WHERE block.document_id = candidates.document_id OFFSET 0
  ) b
  WHERE ${match}
),
staged_blocks AS (
  SELECT matched_blocks.* FROM matched_blocks
  WHERE ${input.broad === true ? 'TRUE' : `matched_blocks.precise_match
     OR NOT EXISTS (SELECT 1 FROM matched_blocks precise WHERE precise.precise_match)`}
)
SELECT staged.block_id, staged.document_id, staged.artifact_id, staged.ordinal, staged.start_offset,
  staged.end_offset, staged.text, staged.content_sha256, staged.title, staged.source_url,
  staged.content_kind, staged.source_type, staged.connection_id, staged.speaker_id, staged.speaker_name,
  staged.metadata_occurred_at, staged.document_created_at, staged.source_context_id,
  ${rank} AS block_rank
FROM staged_blocks staged
-- Each word has the weight D already: setweight only decompresses the vector once.
CROSS JOIN LATERAL (SELECT setweight(staged.search_vector, 'D') AS search_vector OFFSET 0) v
ORDER BY block_rank DESC, block_id
LIMIT ${limit + 1}`, [
    input.mode === 'exact_phrase' ? query : lexical.andText,
    input.mode === 'exact_phrase' ? query : lexical.orTsquery,
    input.evaluatedAt,
    ...predicate.parameters,
    ...(collectionIds === undefined ? [] : [collectionIds as string[]]),
    ...windowParameters,
  ]);
  const overflow = rows.rows.length > limit;
  const bounded = rows.rows.slice(0, limit);
  const phrase = normalizedForExactMatch(query);
  const verified = input.mode === 'exact_phrase'
    ? bounded.filter((row) => normalizedForExactMatch(row.text).includes(phrase))
    : bounded;
  return {
    mode: input.mode,
    limit,
    overflow,
    blocks: verified.map((row) => ({
      blockId: row.block_id,
      documentId: row.document_id,
      artifactId: row.artifact_id,
      ordinal: row.ordinal,
      startOffset: row.start_offset,
      endOffset: row.end_offset,
      text: row.text,
      contentSha256: row.content_sha256,
      title: shownTitle(row.title),
      sourceUrl: row.source_url,
      contentKind: row.content_kind ?? (row.source_type === 'web' ? 'web_page' : 'x_post'),
      source: { type: row.source_type, connectionId: row.connection_id },
      speakerId: row.speaker_id,
      speakerName: row.speaker_name,
      occurredAt: occurredAt(row),
      sourceContextId: row.source_context_id,
      rank: Number(row.block_rank),
    })),
  };
}
