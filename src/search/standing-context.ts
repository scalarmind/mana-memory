import { buildAuthorizationPredicate } from '../authorization/predicate.ts';
import type { RequesterVector } from '../authorization/types.ts';
import { authorizationFacts } from '../authorization/evaluation.ts';
import type { DatabaseClient } from '../storage/database.ts';
import { shownTitle } from '../security/content-checks.ts';
import { sha256Hex } from '../knowledge/artifact-identity.ts';
import { resolveCollectionScope } from '../knowledge/collections.ts';
import { requesterPolicyFingerprint } from './plan.ts';
import { readableArtifactIds } from './read.ts';
import { CURRENT_SKILL_SQL } from './search.ts';
import { SUMMARY_PROMPT_VERSION } from '../resolution/summary.ts';

export type StandingContextItem = {
  readonly artifactId: string;
  readonly documentId: string;
  readonly knowledgeRole: 'memory' | 'project' | 'skill';
  readonly contentKind: string;
  readonly title: string;
  readonly oneLine: string;
  readonly sourceUrl: string;
  readonly blockId: string | null;
  readonly evidenceText: string | null;
  readonly memory?: {
    readonly type: string;
    readonly validFrom: string;
    readonly validUntil: string | null;
  };
};

export type StandingContextPack = {
  readonly packKey: string;
  readonly generationId: string | null;
  readonly policyEpoch: string;
  readonly collectionIds: readonly string[];
  readonly collections: readonly { readonly collectionId: string; readonly name: string }[];
  readonly items: readonly StandingContextItem[];
  readonly tokenEstimate: number;
  readonly createdAt: string;
  readonly reused: boolean;
};

export const STANDING_CONTEXT_LANE_LIMITS = Object.freeze({
  memory: 8,
  project: 8,
  skill: 4,
});

export const STANDING_CONTEXT_TOKEN_BUDGET = 1_200;

const standingRequestPatterns: readonly RegExp[] = [
  /\bstanding context\b/iu,
  /\bwhat\b[^.?!]{0,80}\b(?:do you|does akh2?)\b[^.?!]{0,80}\b(?:remember|know|store)\b/iu,
  /\b(?:current|active|my)\b[^.?!]{0,60}\b(?:memor(?:y|ies)|preference|project record|governed skill)/iu,
];

export function isStandingContextRequest(query: string): boolean {
  return standingRequestPatterns.some((pattern) => pattern.test(query));
}

type PackRow = {
  artifact_id: string;
  document_id: string;
  title: string;
  source_url: string;
  content_kind: string | null;
  knowledge_role: 'memory' | 'project' | 'skill';
  memory_type: string | null;
  memory_valid_from: Date | string | null;
  memory_valid_until: Date | string | null;
  one_line: string | null;
  block_id: string | null;
  block_text: string | null;
};

function tokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

function oneLineText(text: string): string {
  const held = text.replace(/\s+/gu, ' ').trim();
  return held.length <= 160 ? held : `${held.slice(0, 159).trimEnd()}…`;
}

function boundedEvidence(text: string): string {
  const held = text.replace(/\s+/gu, ' ').trim();
  return held.length <= 480 ? held : `${held.slice(0, 479).trimEnd()}…`;
}

function packTokenEstimate(items: readonly StandingContextItem[]): number {
  return items.reduce((sum, item) => sum + tokens(item.title) + tokens(item.oneLine)
    + (item.evidenceText === null ? 0 : tokens(item.evidenceText)), 0);
}

// The key names the content the pack was read from: the generation and the
// last event it holds. An update of some artifacts keeps the generation id
// and moves that sequence (slice W4a), so a pack read before the update is
// never asked for again, also when it was stored after the update deleted
// the tenant's packs.
function standingPackKey(input: {
  readonly requester: RequesterVector;
  readonly generationId: string;
  readonly appliedSeq: string;
  readonly collectionIds: readonly string[];
}): string {
  const envelope = [...input.collectionIds].sort().join(',');
  return `scp_${sha256Hex([
    // v3: a pack stored before the title check holds the titles as they were,
    // and one from before the skill filter can hold an old skill version.
    'akh:standing-context:v3',
    input.requester.identity.principalId,
    input.requester.identity.actingAgent ?? '',
    input.requester.policyEpoch.toString(),
    requesterPolicyFingerprint(input.requester),
    input.generationId,
    input.appliedSeq,
    envelope,
  ].join('\u0000')).slice(0, 40)}`;
}

// The active generation and its applied sequence, in one statement.
async function activeGeneration(database: DatabaseClient): Promise<{
  readonly generationId: string; readonly appliedSeq: string;
} | null> {
  const result = await database.query<{ generation_id: string; applied_seq: string }>(
    `SELECT generation_id, built_from_seq::text AS applied_seq
       FROM derived.projection_generation WHERE active AND validated`,
  );
  const row = result.rows[0];
  return row === undefined ? null : { generationId: row.generation_id, appliedSeq: row.applied_seq };
}

function validStoredItems(value: unknown): readonly StandingContextItem[] | null {
  if (!Array.isArray(value)) return null;
  const items: StandingContextItem[] = [];
  for (const raw of value) {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
    const item = raw as Record<string, unknown>;
    if (typeof item.artifactId !== 'string' || typeof item.title !== 'string'
      || typeof item.oneLine !== 'string') return null;
    items.push(item as unknown as StandingContextItem);
  }
  return items;
}

// The pack key holds no time, so a stored pack can outlive the validity window
// of a memory it holds. The candidate query applies valid_from <= t < valid_until;
// reuse applies the same bounds and fails closed on a memory item without them.
function storedItemsValidAt(items: readonly StandingContextItem[], evaluatedAt: string): boolean {
  const at = new Date(evaluatedAt).getTime();
  return items.every((item) => {
    if (item.knowledgeRole !== 'memory') return true;
    if (item.memory === undefined) return false;
    const from = new Date(item.memory.validFrom).getTime();
    const until = item.memory.validUntil === null ? null : new Date(item.memory.validUntil).getTime();
    return from <= at && (until === null || until > at);
  });
}

async function stillReadable(
  input: { readonly database: DatabaseClient; readonly requester: RequesterVector; readonly evaluatedAt: string },
  items: readonly StandingContextItem[],
): Promise<boolean> {
  const artifactIds = [...new Set(items.map((item) => item.artifactId))];
  if (artifactIds.length === 0) return true;
  const readable = await readableArtifactIds({
    database: input.database, artifactIds, requester: input.requester, evaluatedAt: input.evaluatedAt,
  });
  return artifactIds.every((artifactId) => readable.has(artifactId));
}

export async function standingContextPack(input: {
  readonly database: DatabaseClient;
  readonly requester: RequesterVector;
  readonly evaluatedAt: string;
  readonly collectionIds?: readonly string[];
}): Promise<StandingContextPack> {
  const collectionIds = [...(input.collectionIds ?? [])].sort();
  const generation = await activeGeneration(input.database);
  if (generation === null) {
    return {
      packKey: standingPackKey({ requester: input.requester, generationId: 'none', appliedSeq: '0', collectionIds }),
      generationId: null, policyEpoch: input.requester.policyEpoch.toString(),
      collectionIds, collections: [], items: [], tokenEstimate: 0,
      createdAt: input.evaluatedAt, reused: false,
    };
  }
  const { generationId } = generation;
  const packKey = standingPackKey({
    requester: input.requester, generationId, appliedSeq: generation.appliedSeq, collectionIds,
  });
  const collections = collectionIds.length === 0 ? { rows: [] } : await input.database.query<{
    collection_id: string; name: string;
  }>(`SELECT collection_id, name FROM canon.collection
      WHERE collection_id = ANY($1::text[]) AND archived_seq IS NULL
      ORDER BY name, collection_id`, [collectionIds]);
  const held = await input.database.query<{ content: unknown; created_at: Date | string }>(
    'SELECT content, created_at FROM derived.standing_context_pack WHERE pack_key = $1',
    [packKey],
  );
  const storedItems = validStoredItems(
    (held.rows[0]?.content as { items?: unknown } | undefined)?.items,
  );
  // An audience that narrows moves the policy version of its artifacts at the
  // commit (issue #967), and a rebuild after the commit keeps the pack key
  // until it ends. So a stored pack is reused only while this requester still
  // reads each of its items.
  if (held.rows[0] !== undefined && storedItems !== null
    && storedItemsValidAt(storedItems, input.evaluatedAt)
    && await stillReadable(input, storedItems)) {
    return {
      packKey, generationId, policyEpoch: input.requester.policyEpoch.toString(),
      collectionIds,
      collections: collections.rows.map((row) => ({ collectionId: row.collection_id, name: row.name })),
      items: storedItems,
      tokenEstimate: packTokenEstimate(storedItems),
      createdAt: new Date(held.rows[0].created_at).toISOString(),
      reused: true,
    };
  }
  const authorization = await authorizationFacts(input.database, input.requester);
  const predicate = buildAuthorizationPredicate(input.requester, {
    action: 'search',
    evaluatedAt: input.evaluatedAt,
    currentPolicyEpoch: authorization.currentPolicyEpoch,
    generationId,
    grantRevoked: authorization.grantRevoked,
    dedicatedApprovals: [],
    combinationLimits: {},
    parameterOffset: 2,
  });
  const emptyPack: StandingContextPack = {
    packKey, generationId, policyEpoch: input.requester.policyEpoch.toString(),
    collectionIds,
    collections: collections.rows.map((row) => ({ collectionId: row.collection_id, name: row.name })),
    items: [], tokenEstimate: 0, createdAt: input.evaluatedAt, reused: false,
  };
  if (predicate.admitsNothing) return emptyPack;
  const scope = collectionIds.length === 0
    ? undefined : await resolveCollectionScope(input.database, collectionIds);
  const collectionParameter = 2 + predicate.parameters.length;
  const summaryParameter = collectionParameter + (scope === undefined ? 0 : 1);
  const scopeCte = scope === undefined ? '' : `,
scoped_candidates AS MATERIALIZED (
  SELECT authorized_candidates.* FROM authorized_candidates
  WHERE EXISTS (
    SELECT 1 FROM canon.collection_membership membership
    WHERE membership.artifact_id = authorized_candidates.artifact_id
      AND membership.removed_seq IS NULL
      AND membership.collection_id = ANY($${collectionParameter}::text[])
  )
)`;
  const candidateSource = scope === undefined ? 'authorized_candidates' : 'scoped_candidates';
  const rows = await input.database.query<PackRow>(`
WITH authorized_candidates AS MATERIALIZED (
  SELECT d.artifact_id, d.document_id, d.title, d.source_url,
    COALESCE(a.native_metadata ->> 'content_kind', s.source_type) AS content_kind,
    CASE s.source_type WHEN 'memory' THEN 'memory' WHEN 'project' THEN 'project'
      ELSE 'skill' END AS knowledge_role,
    memory.memory_type, memory.valid_from AS memory_valid_from,
    memory.valid_until AS memory_valid_until
  FROM derived.search_document d
  JOIN canon.artifact a ON a.artifact_id = d.artifact_id
  JOIN canon.policy_exposure e ON e.artifact_id = a.artifact_id
  JOIN canon.source_connection s ON s.connection_id = a.connection_id
  LEFT JOIN canon.memory_record memory ON memory.artifact_id = a.artifact_id
  WHERE ${predicate.sql}
    AND ((s.source_type = 'memory' AND memory.state = 'active'
        AND memory.valid_from <= $1::timestamptz
        AND (memory.valid_until IS NULL OR memory.valid_until > $1::timestamptz))
      OR s.source_type = 'project'
      OR s.source_type = 'skill')
    AND ${CURRENT_SKILL_SQL}
)${scopeCte},
ranked_candidates AS (
  SELECT candidates.*, summary.content ->> 'oneLine' AS one_line,
    block.block_id, block.text AS block_text,
    row_number() OVER (
      PARTITION BY knowledge_role
      ORDER BY memory_valid_from DESC NULLS LAST, title, artifact_id
    ) AS lane_rank
  FROM ${candidateSource} candidates
  LEFT JOIN LATERAL (
    SELECT content FROM derived.artifact_summary
    WHERE artifact_id = candidates.artifact_id AND status = 'ready'
      AND prompt_version = $${summaryParameter}
    ORDER BY generated_at DESC LIMIT 1
  ) summary ON true
  LEFT JOIN LATERAL (
    SELECT block_id, text FROM canon.evidence_block
    WHERE document_id = candidates.document_id
    ORDER BY ordinal LIMIT 1
  ) block ON true
)
SELECT * FROM ranked_candidates
WHERE (knowledge_role = 'memory' AND lane_rank <= ${STANDING_CONTEXT_LANE_LIMITS.memory})
   OR (knowledge_role = 'project' AND lane_rank <= ${STANDING_CONTEXT_LANE_LIMITS.project})
   OR (knowledge_role = 'skill' AND lane_rank <= ${STANDING_CONTEXT_LANE_LIMITS.skill})
ORDER BY knowledge_role, lane_rank`, [
    input.evaluatedAt,
    ...predicate.parameters,
    ...(scope === undefined ? [] : [scope as string[]]),
    SUMMARY_PROMPT_VERSION,
  ]);
  let items: StandingContextItem[] = rows.rows.map((row) => {
    const memoryFrom = row.memory_valid_from === null ? null : new Date(row.memory_valid_from);
    return {
      artifactId: row.artifact_id,
      documentId: row.document_id,
      knowledgeRole: row.knowledge_role,
      contentKind: row.content_kind ?? 'unknown',
      title: shownTitle(row.title),
      oneLine: oneLineText(row.one_line ?? row.block_text ?? shownTitle(row.title)),
      sourceUrl: row.source_url,
      blockId: row.block_id,
      evidenceText: row.block_text === null ? null : boundedEvidence(row.block_text),
      ...(row.knowledge_role !== 'memory' || row.memory_type === null || memoryFrom === null ? {} : {
        memory: {
          type: row.memory_type,
          validFrom: memoryFrom.toISOString(),
          validUntil: row.memory_valid_until === null
            ? null : new Date(row.memory_valid_until).toISOString(),
        },
      }),
    };
  });
  if (packTokenEstimate(items) > STANDING_CONTEXT_TOKEN_BUDGET) {
    items = items.map((item) => ({ ...item, evidenceText: null }));
  }
  while (packTokenEstimate(items) > STANDING_CONTEXT_TOKEN_BUDGET && items.length > 1) {
    items = items.slice(0, items.length - 1);
  }
  await input.database.query(
    `INSERT INTO derived.standing_context_pack(
       pack_key, actor_principal, acting_agent, policy_epoch, policy_fingerprint,
       generation_id, collection_scope, content, token_estimate, created_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (pack_key) DO UPDATE SET
       content = EXCLUDED.content, token_estimate = EXCLUDED.token_estimate,
       created_at = EXCLUDED.created_at`,
    [packKey, input.requester.identity.principalId, input.requester.identity.actingAgent,
      input.requester.policyEpoch, requesterPolicyFingerprint(input.requester), generationId,
      collectionIds, { items }, packTokenEstimate(items), input.evaluatedAt],
  );
  return {
    packKey, generationId, policyEpoch: input.requester.policyEpoch.toString(),
    collectionIds,
    collections: collections.rows.map((row) => ({ collectionId: row.collection_id, name: row.name })),
    items,
    tokenEstimate: packTokenEstimate(items),
    createdAt: input.evaluatedAt,
    reused: false,
  };
}
