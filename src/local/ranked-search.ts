// Mana Memory: the search of one person's store. It orders the memories by
// BM25: a word of the question that few memories hold weighs more than a word
// that most of them hold, and a short note weighs more than a long one with the
// same words. A word also finds its other forms (deploy, deployed, deployment)
// and its translation in the table of search/bilingual.ts, and it counts again
// in the title and in the key. It needs no model. Measured with
// scripts/eval/memory-edition.ts of the source repository.
//
// The authorization predicate is in the first step of the statement, so a
// memory that the requester may not read is not matched, counted or weighed.
import { isClassification } from '../authorization/labels.ts';
import { authorizationFacts } from '../authorization/evaluation.ts';
import { buildAuthorizationPredicate } from '../authorization/predicate.ts';
import type { RequesterVector } from '../authorization/types.ts';
import { resolveCollectionScope } from '../knowledge/collections.ts';
import { kindOf } from '../knowledge/library.ts';
import { translatedTerms } from '../search/bilingual.ts';
import { searchExcerpt } from '../search/excerpt.ts';
import { interestShadow } from '../search/interest-shadow.ts';
import { activeGenerationId, visibleProvenance, type SearchResult } from '../search/search.ts';
import type { DatabaseClient, DatabaseHandle } from '../storage/database.ts';

const MAXIMUM_TERMS = 16;
const MAXIMUM_RESULTS = 50;
const SHORTEST_STEM = 4;

// Words of a question that say nothing about its subject, in English and French.
const COMMON = new Set((
  'a an and are as at be by can could did do does for from has have how i if in into is it its me my no not of on or our should so than that '
  + 'the their them then there they this to us was we were what when where which who why will with you your '
  + 'ai as au aux avec c ce ces cette combien comment d dans de des du elle en est et il ils j je l la le les leur m ma mais me mes mon n ne nos '
  + 'notre nous on ont ou où par pas pour pourquoi qu quand que quel quelle quelles quels qui quoi s sa se ses son sont sous sur t un une vers vos votre vous y à'
).split(' '));

// Pure. The words of a text, in the way that the index splits them.
export function wordsOf(text: string): readonly string[] {
  return [...new Set(text.toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])];
}

// Pure. The words that carry the question; all of them when each one is common.
export function questionWords(query: string): readonly string[] {
  const words = wordsOf(query);
  const useful = words.filter((word) => !COMMON.has(word));
  return (useful.length > 0 ? useful : words).slice(0, MAXIMUM_TERMS);
}

// Pure. One text query for each word: the word, what starts with its stem, and
// its translations. Every part is letters and digits only, so no text of the
// question is an operator.
export function termQueries(words: readonly string[], stems: ReadonlyMap<string, readonly string[]>): readonly string[] {
  const forms = (word: string): readonly string[] => [
    word,
    ...(stems.get(word) ?? [])
      .filter((stem) => stem.length >= SHORTEST_STEM && !/\p{N}/u.test(word) && /^[\p{L}]+$/u.test(stem) && word.startsWith(stem.slice(0, 3)))
      .map((stem) => `${stem}:*`),
  ];
  return words.map((word) => [...new Set([word, ...translatedTerms([word]).flatMap(wordsOf)].flatMap(forms))].join(' | '));
}

async function stemsOf(database: DatabaseClient, words: readonly string[]): Promise<ReadonlyMap<string, readonly string[]>> {
  const rows = await database.query<{ word: string; stems: readonly (string | null)[] }>(
    `SELECT word, ts_lexize('english_stem', word) || ts_lexize('french_stem', word) AS stems FROM unnest($1::text[]) AS word`, [[...words]],
  );
  return new Map(rows.rows.map((row) => [row.word, (row.stems ?? []).filter((stem): stem is string => stem !== null)]));
}

type Row = {
  artifact_id: string; document_id: string; title: string; body: string; source_url: string; connection_id: string;
  source_type: string; native_user_id: string; content_kind: string | null; knowledge_role: SearchResult['knowledgeRole'];
  memory_type: 'event' | 'preference' | 'entity_state' | 'case' | null; memory_source_artifact_id: string | null;
  memory_valid_from: Date | string | null; memory_valid_until: Date | string | null; memory_key: string | null;
  captured_at: Date | string; required_clearance: string | null; every_word: boolean;
};

type RankedSearch = {
  readonly query: string; readonly requester: RequesterVector; readonly evaluatedAt: string; readonly collectionIds?: readonly string[];
};

export async function rankedSearch(input: RankedSearch & { readonly database: DatabaseHandle | DatabaseClient }): Promise<readonly SearchResult[]> {
  const query = input.query.trim();
  if (query === '') throw new Error('The search query must not be empty.');
  const { database } = input;
  // Every statement of one search reads one state of the store.
  if (!('transaction' in database)) return inSnapshot(database, { ...input, query });
  return database.transaction((snapshot) => inSnapshot(snapshot, { ...input, query }), { snapshot: true });
}

async function inSnapshot(database: DatabaseClient, input: RankedSearch): Promise<readonly SearchResult[]> {
  const generationId = await activeGenerationId(database);
  const words = questionWords(input.query);
  if (generationId === null || words.length === 0) return [];
  const authorization = await authorizationFacts(database, input.requester);
  const scope = input.collectionIds === undefined ? null : [...await resolveCollectionScope(database, input.collectionIds)];
  const predicate = buildAuthorizationPredicate(input.requester, {
    action: 'search', evaluatedAt: input.evaluatedAt, currentPolicyEpoch: authorization.currentPolicyEpoch,
    generationId, grantRevoked: authorization.grantRevoked, dedicatedApprovals: [], combinationLimits: {}, parameterOffset: 6,
  });
  if (predicate.admitsNothing) return [];
  const terms = termQueries(words, await stemsOf(database, [...new Set([...words, ...translatedTerms(words).flatMap(wordsOf)])]));
  const found = await database.query<Row>(`
WITH authorized AS MATERIALIZED (
  SELECT d.generation_id, d.artifact_id, d.document_id, d.search_vector, translate(memory.memory_key, '/-_.:', '     ') AS key_words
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
    AND ($2::text[] IS NULL OR EXISTS (
      SELECT 1 FROM canon.collection_membership membership
      WHERE membership.artifact_id = a.artifact_id AND membership.removed_seq IS NULL AND membership.collection_id = ANY($2::text[])
    ))
),
term AS MATERIALIZED (
  SELECT place, to_tsquery('simple', text) AS asked FROM unnest($1::text[]) WITH ORDINALITY AS given(text, place)
),
matched AS MATERIALIZED (
  -- setweight changes no word: it reads the stored vector once for all the checks below.
  SELECT a.artifact_id, a.document_id, setweight(a.search_vector, 'D') AS search_vector,
    to_tsvector('simple', COALESCE(a.key_words, '')) AS key_vector, to_tsvector('simple', d.title) AS title_vector,
    length(a.search_vector) AS words
  FROM authorized a
  JOIN derived.search_document d ON d.generation_id = a.generation_id AND d.artifact_id = a.artifact_id AND d.document_id = a.document_id
  WHERE a.search_vector @@ to_tsquery('simple', $5) OR to_tsvector('simple', a.key_words) @@ to_tsquery('simple', $5)
),
counted AS MATERIALIZED (
  SELECT m.artifact_id, m.document_id, m.words, t.place,
    -- The stored vector holds the title too, so the title is read only for a word that it holds.
    CASE WHEN m.search_vector @@ t.asked THEN 1 + (m.title_vector @@ t.asked)::int ELSE 0 END + (m.key_vector @@ t.asked)::int AS places
  FROM matched m CROSS JOIN term t
),
weight AS MATERIALIZED (
  SELECT place, ln(1 + ((SELECT count(*) FROM authorized) - count(*) + 0.5) / (count(*) + 0.5)) AS rarity
  FROM counted WHERE places > 0 GROUP BY place
),
kept AS MATERIALIZED (
  SELECT c.artifact_id, c.document_id, count(*) = (SELECT count(*) FROM term) AS every_word,
    sum(w.rarity * c.places * 2.2 / (c.places + 1.2 * (0.25 + 0.75 * c.words / (SELECT avg(words) FROM matched)))) AS score
  FROM counted c JOIN weight w ON w.place = c.place
  WHERE c.places > 0
  GROUP BY c.artifact_id, c.document_id
  ORDER BY score DESC, c.artifact_id LIMIT ${MAXIMUM_RESULTS}
)
SELECT k.artifact_id, k.document_id, k.every_word, d.title, d.body, d.source_url, d.required_clearance,
  a.connection_id, s.source_type, s.native_user_id, a.native_metadata ->> 'content_kind' AS content_kind,
  CASE s.source_type WHEN 'memory' THEN 'memory' WHEN 'project' THEN 'project' WHEN 'skill' THEN 'skill' ELSE 'resource' END AS knowledge_role,
  memory.memory_type, memory.source_artifact_id AS memory_source_artifact_id, memory.valid_from AS memory_valid_from,
  memory.valid_until AS memory_valid_until, memory.memory_key, ev.recorded_at AS captured_at
FROM kept k
JOIN derived.search_document d ON d.generation_id = $4 AND d.artifact_id = k.artifact_id AND d.document_id = k.document_id
JOIN canon.artifact a ON a.artifact_id = k.artifact_id
JOIN canon.event ev ON ev.seq = a.created_seq
JOIN canon.source_connection s ON s.connection_id = a.connection_id
LEFT JOIN canon.memory_record memory ON memory.artifact_id = a.artifact_id
ORDER BY k.score DESC, k.artifact_id`, [terms, scope, input.evaluatedAt, generationId, terms.join(' | '), ...predicate.parameters]);
  const provenance = await visibleProvenance({
    database, requester: input.requester, evaluatedAt: input.evaluatedAt, generationId, authorization,
    hitIds: found.rows.map((row) => row.artifact_id),
  });
  const iso = (value: Date | string): string => new Date(value).toISOString();
  return found.rows.map((row) => ({
    artifactId: row.artifact_id, documentId: row.document_id, title: row.title,
    excerpt: searchExcerpt(row.body, input.query), sourceUrl: row.source_url,
    contentKind: row.content_kind ?? (row.source_type === 'web' ? 'web_page' : 'x_post'),
    knowledgeRole: row.knowledge_role, kind: kindOf({ memoryKey: row.memory_key, knowledgeRole: row.knowledge_role }),
    capturedAt: iso(row.captured_at),
    ...(row.memory_key === null ? {} : { memoryKey: row.memory_key }),
    // A label that is not known stays absent, and a memory with no label never leaves the machine.
    ...(row.required_clearance !== null && isClassification(row.required_clearance) ? { classification: row.required_clearance } : {}),
    summary: null, interest: interestShadow(null),
    ...(row.memory_type === null || row.memory_source_artifact_id === null || row.memory_valid_from === null ? {} : {
      memory: {
        type: row.memory_type, state: 'active' as const, sourceArtifactId: row.memory_source_artifact_id,
        validFrom: iso(row.memory_valid_from), validUntil: row.memory_valid_until === null ? null : iso(row.memory_valid_until),
      },
    }),
    source: { type: row.source_type, connectionId: row.connection_id, nativeUserId: row.native_user_id },
    provenance: provenance.get(row.artifact_id) ?? [],
    matching: { lexicalPasses: [row.every_word ? 'and' as const : 'or' as const], summaryMatched: false },
  }));
}
