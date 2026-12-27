import { isClassification } from '../authorization/labels.ts';
import type { Classification } from '../authorization/vocabulary.ts';
import type { PredicateContext } from '../authorization/predicate.ts';
import { buildAuthorizationPredicate } from '../authorization/predicate.ts';
import type { RequesterVector } from '../authorization/types.ts';
import { authorizationFacts, type AuthorizationFacts } from '../authorization/evaluation.ts';
import type { DatabaseClient, DatabaseHandle } from '../storage/database.ts';
import { shownTitle } from '../security/content-checks.ts';
import { SUMMARY_PROMPT_VERSION } from '../resolution/summary.ts';
import { prepareLexicalQuery } from './query.ts';
import { searchExcerpt } from './excerpt.ts';
import { resolveCollectionScope } from '../knowledge/collections.ts';
import { interestShadow, type InterestShadow } from './interest-shadow.ts';
import { kindOf, type KnowledgeKind } from '../knowledge/library.ts';

export type SearchResult = {
  readonly artifactId: string;
  readonly documentId: string;
  readonly title: string;
  readonly excerpt: string;
  readonly sourceUrl: string;
  readonly contentKind: string;
  readonly knowledgeRole: 'resource' | 'memory' | 'project' | 'skill';
  // FRONT-02 §7.2: what a result row shows beside its title. The kind is one
  // label per item (src/knowledge/library.ts); capturedAt is when Mana
  // recorded the artifact (the same instant an answer citation carries); the
  // memory key when the artifact is a keyed memory. Absent only on the
  // family-expansion path, which builds results without these columns.
  readonly kind?: KnowledgeKind;
  readonly capturedAt?: string;
  readonly memoryKey?: string;
  // Move 168: the sensitivity the projection computed for this record, which
  // decides whether its text may cross the account boundary. Absent only on
  // the family-expansion path, which builds results without this column, and
  // an absent value reads as the default.
  readonly classification?: Classification;
  // Move 166: the judged relevance of this hit to the query, present only on
  // a hit the judgment chain scored. An advisory that ordered the window; it
  // never admitted or removed a hit.
  readonly relevance?: number;
  readonly summary: null | {
    readonly oneLine: string; readonly brief: string;
    readonly keyElements: readonly {
      readonly text: string; readonly evidenceBlockIds: readonly string[];
      readonly originalArtifactSha256: string | null;
    }[];
    readonly strongestIdea: null | {
      readonly text: string; readonly value: number; readonly interest: number; readonly confidence: string;
    };
  };
  readonly interest?: InterestShadow;
  readonly memory?: {
    readonly type: 'event' | 'preference' | 'entity_state' | 'case';
    readonly state: 'active';
    readonly sourceArtifactId: string;
    readonly validFrom: string;
    readonly validUntil: string | null;
  };
  readonly source: {
    readonly type: string;
    readonly connectionId: string;
    readonly nativeUserId: string;
  };
  readonly provenance: readonly {
    readonly fromKind: string;
    readonly fromId: string;
    readonly toKind: string;
    readonly toId: string;
    readonly edgeType: string;
  }[];
  readonly family?: {
    readonly rootArtifactId: string;
    readonly label: string;
    readonly relation: string;
  };
  readonly matching?: {
    readonly lexicalPasses: readonly ('and' | 'or' | 'phrase')[];
    readonly summaryMatched?: boolean;
  };
};

type Candidate = {
  artifact_id: string;
  document_id: string;
  title: string;
  body: string;
  source_url: string;
  connection_id: string;
  source_type: string;
  native_user_id: string;
  content_kind: string | null;
  knowledge_role: SearchResult['knowledgeRole'];
  summary_content: unknown;
  summary_matched: boolean;
  lexical_and: boolean;
  lexical_phrase: boolean;
  memory_type: 'event' | 'preference' | 'entity_state' | 'case' | null;
  memory_state: 'active' | null;
  memory_source_artifact_id: string | null;
  memory_valid_from: Date | string | null;
  memory_valid_until: Date | string | null;
  memory_key?: string | null;
  captured_at?: Date | string | null;
  required_clearance?: string | null;
};

export async function activeGenerationId(database: DatabaseClient): Promise<string | null> {
  const result = await database.query<{ generation_id: string }>(
    'SELECT generation_id FROM derived.projection_generation WHERE active AND validated',
  );
  return result.rows[0]?.generation_id ?? null;
}

// Only the current version of a skill is a search candidate, as only the
// active revision of a memory is one. It reads the artifact alias `a` and the
// connection alias `s` of a candidate query. The skill table names no current
// version: the newest version of the key and role is current, as in
// readCurrentSkillVersion. Versions can share one body artifact (only a part
// changed, or an old text came back), so the condition compares artifacts,
// not versions. An exact read does not use it, so an old version stays
// readable by its artifact id.
export const CURRENT_SKILL_SQL = `(s.source_type <> 'skill' OR a.artifact_id = COALESCE((
      SELECT newest.artifact_id FROM canon.skill_version held
      JOIN canon.skill_version newest ON newest.tenant_id = held.tenant_id
        AND newest.skill_key = held.skill_key AND newest.role = held.role
      WHERE held.artifact_id = a.artifact_id
      ORDER BY newest.created_seq DESC LIMIT 1
    ), a.artifact_id))`;

export function candidateQuery(
  requester: RequesterVector,
  context: PredicateContext,
  collectionIds?: readonly string[],
  includeSummary = true,
): { readonly sql: string; readonly parameters: readonly unknown[]; readonly denied: boolean } {
  const predicate = buildAuthorizationPredicate(requester, { ...context, parameterOffset: 4 });
  if (predicate.admitsNothing) {
    return { sql: 'SELECT NULL WHERE FALSE', parameters: [], denied: true };
  }
  const collectionParameter = 4 + predicate.parameters.length;
  const summaryParameter = collectionParameter + (collectionIds === undefined ? 0 : 1);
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
  const summaryVector = `to_tsvector('simple', concat_ws(E'\\n',
      summary.content ->> 'oneLine', summary.content ->> 'brief',
      summary.content #>> '{strongestIdea,text}',
      (SELECT string_agg(element ->> 'text', E'\\n')
       FROM jsonb_array_elements(COALESCE(summary.content -> 'keyElements', '[]'::jsonb)) element)
    ))`;
  const readySummary = (alias: string): string => `SELECT content FROM derived.artifact_summary
    WHERE artifact_id = ${alias}.artifact_id AND status = 'ready'
      AND prompt_version = $${summaryParameter}
    ORDER BY generated_at DESC LIMIT 1`;
  // The vector that decides the match and the rank. A row without a summary
  // keeps its stored vector, so no pass joins it to an empty one (#907).
  const lexicalVector = (stored: string): string => `CASE WHEN candidates.summary_search_vector IS NULL THEN ${stored}
      ELSE candidates.search_vector || candidates.summary_search_vector END`;
  return {
    // #907: the authorized pass carries the keys, the role and the stored
    // search vector. A row that matches every term is ranked in the pass that
    // matches it, so its vector is read once; the phrase rank of a row without
    // the phrase is 0. A row that matches some terms is ranked only when its
    // stage is kept. The text, the source facts and the summary are read for
    // the rows that the query returns.
    sql: `
WITH authorized_candidates AS MATERIALIZED (
  SELECT d.generation_id, d.artifact_id, d.document_id, d.search_vector,
    CASE s.source_type WHEN 'memory' THEN 'memory' WHEN 'project' THEN 'project'
      WHEN 'skill' THEN 'skill' ELSE 'resource' END AS knowledge_role
  FROM derived.search_document d
  JOIN canon.artifact a ON a.artifact_id = d.artifact_id
  JOIN canon.policy_exposure e ON e.artifact_id = a.artifact_id
  JOIN canon.source_connection s ON s.connection_id = a.connection_id
  LEFT JOIN canon.memory_record memory ON memory.artifact_id = a.artifact_id
  WHERE ${predicate.sql}
    AND (s.source_type <> 'memory' OR (
      memory.state = 'active' AND memory.valid_from <= $3::timestamptz
      AND (memory.valid_until IS NULL OR memory.valid_until > $3::timestamptz)
    ))
    AND ${CURRENT_SKILL_SQL}
)${scopeCte},
summary_candidates AS MATERIALIZED (
  SELECT scoped.*, ${includeSummary ? 'summary.search_vector' : 'NULL::tsvector'} AS summary_search_vector
  FROM ${candidateSource} scoped
  ${includeSummary ? `LEFT JOIN LATERAL (
    SELECT ${summaryVector} AS search_vector FROM (${readySummary('scoped')}) summary
    -- Checked once for the statement: with no ready summary, no row reads the index.
    WHERE (SELECT EXISTS (
      SELECT 1 FROM derived.artifact_summary WHERE status = 'ready' AND prompt_version = $${summaryParameter}
    ))
    OFFSET 0
  ) summary ON true` : ''}
),
lexical_candidates AS MATERIALIZED (
  SELECT candidates.*, m.lexical_and, m.lexical_phrase,
    CASE WHEN m.lexical_and THEN GREATEST(
      ts_rank_cd(v.lexical_vector, plainto_tsquery('simple', $1)) * 4,
      ts_rank_cd(v.lexical_vector, to_tsquery('simple', $2))
    ) + CASE WHEN m.lexical_phrase THEN ts_rank_cd(v.lexical_vector, phraseto_tsquery('simple', $1)) * 2 ELSE 0 END
    END AS and_score
  FROM summary_candidates candidates
  -- to_tsvector gives each word the weight D, so setweight changes nothing: it
  -- decompresses the stored vector once for all the reads of this pass.
  CROSS JOIN LATERAL (
    SELECT ${lexicalVector("setweight(candidates.search_vector, 'D')")} AS lexical_vector OFFSET 0
  ) v
  CROSS JOIN LATERAL (
    SELECT v.lexical_vector @@ plainto_tsquery('simple', $1) AS lexical_and,
      v.lexical_vector @@ phraseto_tsquery('simple', $1) AS lexical_phrase OFFSET 0
  ) m
  WHERE v.lexical_vector @@ to_tsquery('simple', $2)
),
staged_candidates AS MATERIALIZED (
  SELECT candidates.* FROM lexical_candidates candidates
  WHERE candidates.lexical_and
     OR NOT EXISTS (SELECT 1 FROM lexical_candidates precise WHERE precise.lexical_and)
),
ranked_candidates AS MATERIALIZED (
  SELECT candidates.generation_id, candidates.artifact_id, candidates.document_id,
    candidates.knowledge_role, candidates.lexical_and, candidates.lexical_phrase,
    COALESCE(candidates.summary_search_vector @@ to_tsquery('simple', $2), false) AS summary_matched,
    COALESCE(candidates.and_score, ts_rank_cd(${lexicalVector('candidates.search_vector')}, to_tsquery('simple', $2))) AS relevance_score
  FROM staged_candidates candidates
),
lane_candidates AS (
  SELECT candidates.*, row_number() OVER (
    PARTITION BY knowledge_role ORDER BY relevance_score DESC, artifact_id
  ) AS lane_rank
  FROM ranked_candidates candidates
),
kept_candidates AS MATERIALIZED (
  SELECT * FROM lane_candidates
  WHERE lane_rank <= 20
  ORDER BY relevance_score DESC, artifact_id
  LIMIT 50
)
SELECT k.artifact_id, k.document_id, d.title, d.body, d.source_url,
  a.connection_id, s.source_type, s.native_user_id,
  COALESCE(a.native_metadata ->> 'content_kind', CASE s.source_type WHEN 'web' THEN 'web_page' ELSE 'x_post' END) AS content_kind,
  k.knowledge_role, memory.memory_type, memory.state AS memory_state,
  memory.source_artifact_id AS memory_source_artifact_id,
  memory.valid_from AS memory_valid_from, memory.valid_until AS memory_valid_until,
  memory.memory_key, ev.recorded_at AS captured_at, d.required_clearance,
  ${includeSummary ? 'summary.content' : 'NULL::jsonb'} AS summary_content,
  k.lexical_and, k.lexical_phrase, k.summary_matched, k.relevance_score, k.lane_rank
FROM kept_candidates k
JOIN derived.search_document d ON d.generation_id = k.generation_id
  AND d.artifact_id = k.artifact_id AND d.document_id = k.document_id
JOIN canon.artifact a ON a.artifact_id = k.artifact_id
JOIN canon.event ev ON ev.seq = a.created_seq
JOIN canon.source_connection s ON s.connection_id = a.connection_id
LEFT JOIN canon.memory_record memory ON memory.artifact_id = a.artifact_id
${includeSummary ? `LEFT JOIN LATERAL (${readySummary('k')}) summary ON true` : ''}
ORDER BY k.relevance_score DESC, k.artifact_id`,
    parameters: [
      context.evaluatedAt,
      ...predicate.parameters,
      ...(collectionIds === undefined ? [] : [collectionIds as string[]]),
      ...(includeSummary ? [SUMMARY_PROMPT_VERSION] : []),
    ],
    denied: false,
  };
}

export function recoverableDerivedSummaryFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.message.includes('missing chunk number')
    || error.message.includes('unexpected chunk size');
}

export function searchSummary(value: unknown): SearchResult['summary'] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.oneLine !== 'string' || typeof record.brief !== 'string') return null;
  const keyElements = Array.isArray(record.keyElements) ? record.keyElements.flatMap((value) => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return [];
    const item = value as Record<string, unknown>;
    if (typeof item.text !== 'string') return [];
    return [{
      text: item.text,
      evidenceBlockIds: Array.isArray(item.evidenceBlockIds)
        ? item.evidenceBlockIds.filter((id): id is string => typeof id === 'string') : [],
      originalArtifactSha256: typeof item.originalArtifactSha256 === 'string'
        ? item.originalArtifactSha256 : null,
    }];
  }) : [];
  const idea = typeof record.strongestIdea === 'object' && record.strongestIdea !== null
    && !Array.isArray(record.strongestIdea) ? record.strongestIdea as Record<string, unknown> : null;
  return {
    oneLine: record.oneLine, brief: record.brief, keyElements,
    strongestIdea: idea !== null && typeof idea.text === 'string' && typeof idea.value === 'number'
      && typeof idea.confidence === 'string'
      ? { text: idea.text, value: idea.value, interest: typeof idea.interest === 'number' ? idea.interest : idea.value,
        confidence: idea.confidence } : null,
  };
}

// The named artifacts that the predicate admits for the requester, in one statement.
export async function authorizedRelatedArtifacts(input: {
  readonly database: DatabaseClient;
  readonly artifactIds: readonly string[];
  readonly requester: RequesterVector;
  readonly evaluatedAt: string;
  readonly generationId: string;
  readonly authorization: AuthorizationFacts;
}): Promise<ReadonlySet<string>> {
  if (input.artifactIds.length === 0) return new Set();
  const predicate = buildAuthorizationPredicate(input.requester, {
    action: 'search',
    evaluatedAt: input.evaluatedAt,
    currentPolicyEpoch: input.authorization.currentPolicyEpoch,
    generationId: input.generationId,
    grantRevoked: input.authorization.grantRevoked,
    dedicatedApprovals: [],
    combinationLimits: {},
    parameterOffset: 3,
  });
  if (predicate.admitsNothing) return new Set();
  // One id keeps the equality, so its plan stays one index read.
  const single = input.artifactIds.length === 1;
  const result = await input.database.query<{ artifact_id: string }>(`
WITH authorized_candidates AS MATERIALIZED (
  SELECT d.artifact_id
  FROM derived.search_document d
  JOIN canon.artifact a ON a.artifact_id = d.artifact_id
  JOIN canon.policy_exposure e ON e.artifact_id = a.artifact_id
  JOIN canon.source_connection s ON s.connection_id = a.connection_id
  LEFT JOIN canon.memory_record memory ON memory.artifact_id = a.artifact_id
  WHERE d.artifact_id = ${single ? '$1' : 'ANY($1::text[])'}
    AND ${predicate.sql}
    AND (s.source_type <> 'memory' OR (
      memory.state = 'active' AND memory.valid_from <= $2::timestamptz
      AND (memory.valid_until IS NULL OR memory.valid_until > $2::timestamptz)
    ))
)
SELECT artifact_id FROM authorized_candidates GROUP BY artifact_id HAVING count(*) = 1`, [
    single ? input.artifactIds[0] : [...input.artifactIds],
    input.evaluatedAt,
    ...predicate.parameters,
  ]);
  return new Set(result.rows.map((row) => row.artifact_id));
}

// The visible provenance of each hit: the edges of all hits come from one read,
// and the predicate then decides each related artifact in one more statement.
export async function visibleProvenance(
  input: Omit<Parameters<typeof authorizedRelatedArtifacts>[0], 'artifactIds'> & { readonly hitIds: readonly string[] },
): Promise<ReadonlyMap<string, SearchResult['provenance']>> {
  if (input.hitIds.length === 0) return new Map();
  const edges = (await input.database.query<{
    from_kind: string; from_id: string; to_kind: string; to_id: string; edge_type: string;
  }>(`SELECT from_kind, from_id, to_kind, to_id, edge_type
      FROM canon.provenance_edge
      WHERE (from_kind = 'artifact' AND from_id = ANY($1::text[]))
         OR (to_kind = 'artifact' AND to_id = ANY($1::text[]))
      ORDER BY edge_type, from_kind, from_id, to_kind, to_id`, [[...input.hitIds]])).rows;
  const relatedTo = (artifactId: string, edge: typeof edges[number]): string | null => (
    edge.from_kind === 'artifact' && edge.from_id !== artifactId ? edge.from_id
      : edge.to_kind === 'artifact' && edge.to_id !== artifactId ? edge.to_id : null
  );
  const edgesOf = input.hitIds.map((id) => [id, edges.filter((edge) => (
    (edge.from_kind === 'artifact' && edge.from_id === id) || (edge.to_kind === 'artifact' && edge.to_id === id)
  ))] as const);
  const readable = await authorizedRelatedArtifacts({
    ...input,
    artifactIds: [...new Set(edgesOf.flatMap(([id, own]) => own.flatMap((edge) => relatedTo(id, edge) ?? [])))],
  });
  return new Map(edgesOf.map(([id, own]) => [id, own.filter((edge) => {
    const related = relatedTo(id, edge);
    return related === null || readable.has(related);
  }).map((edge) => ({
    fromKind: edge.from_kind, fromId: edge.from_id, toKind: edge.to_kind, toId: edge.to_id, edgeType: edge.edge_type,
  }))]));
}

type SearchInput = {
  readonly database: DatabaseClient;
  readonly query: string;
  readonly requester: RequesterVector;
  readonly evaluatedAt: string;
  readonly collectionIds?: readonly string[];
};

// The savepoint before the candidate query. A derived-summary failure aborts
// the transaction; the rollback to this point lets the fallback run in the
// same transaction and the same snapshot.
const CANDIDATE_SAVEPOINT = 'search_candidates';

// A handle opens transactions of its own. A transaction object, or a client
// that stands for one, has no transaction method.
function opensTransactions(database: DatabaseClient): database is DatabaseClient & Pick<DatabaseHandle, 'transaction'> {
  return typeof (database as { readonly transaction?: unknown }).transaction === 'function';
}

// Slice P1 (design P): every statement of one search reads one snapshot in
// one read-only transaction. The authorization facts, the candidates, and
// the re-check of each related artifact then see one state of the store,
// and an update of the active generation in place never lands between them.
// A caller that passes a transaction keeps its own. No model or network call
// runs inside this transaction.
export async function searchKnowledge(input: SearchInput): Promise<readonly SearchResult[]> {
  const query = input.query.trim();
  if (query === '') throw new Error('The search query must not be empty.');
  const database = input.database;
  if (!opensTransactions(database)) return searchInTransaction({ ...input, query }, false);
  return database.transaction(
    (snapshot) => searchInTransaction({ ...input, query, database: snapshot }, true),
    { snapshot: true },
  );
}

async function searchInTransaction(input: SearchInput, ownTransaction: boolean): Promise<readonly SearchResult[]> {
  const query = input.query;
  const generationId = await activeGenerationId(input.database);
  if (generationId === null) return [];
  const authorization = await authorizationFacts(input.database, input.requester);
  const collectionIds = input.collectionIds === undefined
    ? undefined : await resolveCollectionScope(input.database, input.collectionIds);
  const prepared = candidateQuery(input.requester, {
    action: 'search',
    evaluatedAt: input.evaluatedAt,
    currentPolicyEpoch: authorization.currentPolicyEpoch,
    generationId,
    grantRevoked: authorization.grantRevoked,
    dedicatedApprovals: [],
    combinationLimits: {},
  }, collectionIds);
  if (prepared.denied) return [];
  const lexical = prepareLexicalQuery(query);
  if (lexical.keyTerms.length === 0) return [];
  const parameters = [lexical.andText, lexical.orTsquery, ...prepared.parameters];
  let candidates: Awaited<ReturnType<typeof input.database.query<Candidate>>>;
  if (ownTransaction) await input.database.exec(`SAVEPOINT ${CANDIDATE_SAVEPOINT}`);
  try {
    candidates = await input.database.query<Candidate>(prepared.sql, parameters);
  } catch (error) {
    if (!recoverableDerivedSummaryFailure(error)) throw error;
    if (ownTransaction) await input.database.exec(`ROLLBACK TO SAVEPOINT ${CANDIDATE_SAVEPOINT}`);
    const withoutSummary = candidateQuery(input.requester, {
      action: 'search',
      evaluatedAt: input.evaluatedAt,
      currentPolicyEpoch: authorization.currentPolicyEpoch,
      generationId,
      grantRevoked: authorization.grantRevoked,
      dedicatedApprovals: [],
      combinationLimits: {},
    }, collectionIds, false);
    candidates = await input.database.query<Candidate>(withoutSummary.sql, [
      lexical.andText, lexical.orTsquery, ...withoutSummary.parameters,
    ]);
  }
  const provenance = await visibleProvenance({
    database: input.database, requester: input.requester, evaluatedAt: input.evaluatedAt, generationId, authorization,
    hitIds: candidates.rows.map((row) => row.artifact_id),
  });
  const results: SearchResult[] = [];
  for (const row of candidates.rows) {
    const summary = searchSummary(row.summary_content);
    const memory = row.memory_type === null || row.memory_state !== 'active'
      || row.memory_source_artifact_id === null || row.memory_valid_from === null ? undefined : {
        type: row.memory_type,
        state: row.memory_state,
        sourceArtifactId: row.memory_source_artifact_id,
        validFrom: new Date(row.memory_valid_from).toISOString(),
        validUntil: row.memory_valid_until === null ? null : new Date(row.memory_valid_until).toISOString(),
      };
    results.push({
      artifactId: row.artifact_id,
      documentId: row.document_id,
      title: shownTitle(row.title),
      excerpt: searchExcerpt(row.body, query),
      sourceUrl: row.source_url,
      contentKind: row.content_kind ?? (row.source_type === 'web' ? 'web_page' : 'x_post'),
      knowledgeRole: row.knowledge_role,
      kind: kindOf({ memoryKey: row.memory_key ?? null, knowledgeRole: row.knowledge_role }),
      ...(row.captured_at === undefined || row.captured_at === null ? {} : { capturedAt: new Date(row.captured_at).toISOString() }),
      ...(row.memory_key === undefined || row.memory_key === null ? {} : { memoryKey: row.memory_key }),
      ...(typeof row.required_clearance === 'string' && isClassification(row.required_clearance)
        ? { classification: row.required_clearance } : {}),
      summary,
      interest: interestShadow(summary?.strongestIdea?.interest ?? null),
      ...(memory === undefined ? {} : { memory }),
      source: {
        type: row.source_type,
        connectionId: row.connection_id,
        nativeUserId: row.native_user_id,
      },
      provenance: provenance.get(row.artifact_id) ?? [],
      matching: {
        lexicalPasses: [
          ...(row.lexical_and ? ['and' as const] : []),
          ...(!row.lexical_and ? ['or' as const] : []),
          ...(row.lexical_phrase ? ['phrase' as const] : []),
        ],
        summaryMatched: row.summary_matched,
      },
    });
  }
  return results;
}
