import type { DatabaseClient, DatabaseHandle } from '../storage/database.ts';
import { privateSegmentId } from '../authorization/access-segments.ts';
import { defaultAudienceFor } from '../authorization/audience.ts';
import { DEFAULT_LABEL, floorLabel, readableAtWrite } from '../authorization/labels.ts';
import type { Classification } from '../authorization/vocabulary.ts';
import type { RequesterVector } from '../authorization/types.ts';
import { deriveArtifactIdentity, sha256Hex } from '../knowledge/artifact-identity.ts';
import { evidenceBlocksForDocument, firstLineTitle, normalizeDocument } from '../knowledge/document.ts';
import { captureArtifacts } from '../ingestion/capture.ts';
import { credentialCandidateCount, uncontainedHighEntropyTokenCount } from '../security/content-checks.ts';
import { readArtifact } from '../search/read.ts';
import { reviewSignals, type ReviewSignal } from './queue.ts';
import { requireProjectionUpdated, updateProjection } from '../search/projection-delta.ts';
import { sessionAudience } from '../search/projection.ts';
import { registerMemorySource } from '../source/registry.ts';
import type { BlobStore } from '../storage/blob-store.ts';
import {
  appendEvent,
  authorizeSourceConnection,
  lockTenantLedger,
  registerSourceConnection,
  sessionTenant,
} from '../storage/repository.ts';
import { ledgerCheckedWrite, verifyLedgerAfterWrite } from '../storage/ledger-check.ts';
import { currentPolicyEpoch } from '../authorization/evaluation.ts';
import {
  audienceReachesTenantOrOrgNode, ORG_TAXONOMY_MEMORY_KEY, refuseRestrictedSourceAudience,
} from '../authorization/taxonomy.ts';
import { notDeleted } from '../storage/tombstone.ts';

export const MEMORY_TYPES = ['event', 'preference', 'entity_state', 'case'] as const;
export type MemoryType = typeof MEMORY_TYPES[number];
// 'deleted' is written by deleteArtifact alone, and cleared by restoreArtifact
// alone (Move 138). No memory write chooses it, so it is not a state the
// memory layer moves into or out of.
// Move 175, 2026-09-23: `contradicted` and `stale` were in this list and no
// path ever wrote either. The hosted store held no memory in either state and
// no event naming one, and every surface carried branches for them. They are
// gone from the vocabulary; the database check still admits them until a
// migration narrows it, which is the owner's, so an old row could never fail
// to read. A state returns when a path writes it and a surface shows it.
export const MEMORY_STATES = [
  'proposed', 'active', 'rejected', 'superseded', 'deleted',
] as const;
export type MemoryState = typeof MEMORY_STATES[number];
export const MEMORY_LIST_MAXIMUM_PAGES = 50;

export const QUARANTINED_EVIDENCE_MESSAGE = 'The memory evidence is in quarantine.';

// A proposal that cites quarantined evidence, told apart from evidence that
// is absent. The writer sees it only for a message of its own session, or
// for a block it is authorized to read, so it discloses nothing new.
export class QuarantinedEvidenceRefusal extends Error {
  override readonly name = 'QuarantinedEvidenceRefusal';
  constructor() {
    super(QUARANTINED_EVIDENCE_MESSAGE);
  }
}

// The writer's own quarantined session message, under the rules of a session
// read: a grant that still resolves, with the get action, and every segment
// the message carries. A narrowed grant learns nothing about it.
async function ownQuarantinedMessage(
  database: DatabaseHandle, artifactId: string, requester: RequesterVector, now: string,
): Promise<boolean> {
  if (!requester.allowedActions.includes('get') || requester.fieldClearance.agent_memory === undefined
    || Date.parse(requester.expiresAt) <= Date.parse(now)
    || requester.policyEpoch !== await currentPolicyEpoch(database)) return false;
  const held = await database.query<{ artifact_id: string }>(
    `SELECT message.artifact_id FROM canon.session_message message
     JOIN canon.agent_session session ON session.session_id = message.session_id
     JOIN canon.artifact artifact ON artifact.artifact_id = message.artifact_id
     WHERE message.artifact_id = $1 AND session.actor_principal = $2 AND session.actor_agent = $3
       AND artifact.security_status = 'QUARANTINED' AND artifact.deleted_seq IS NULL
       AND ($4::boolean OR NOT EXISTS (
         SELECT 1 FROM canon.artifact_access_segment binding
         WHERE binding.artifact_id = artifact.artifact_id AND binding.replaced_seq IS NULL
           AND NOT (binding.segment_id = ANY($5::text[]))
       ))`,
    [artifactId, requester.identity.principalId, requester.identity.actingAgent,
      requester.authorizedScope.includes('*'), requester.authorizedScope],
  );
  return held.rows[0] !== undefined;
}

export type MemoryQualityVerdict = {
  readonly decision: 'accept' | 'warn' | 'reject';
  readonly reasons: readonly ('text_too_short' | 'probable_duplicate')[];
};

export type ExplicitMemoryResult = {
  readonly artifactId: string;
  readonly state: 'active' | 'proposed' | 'quarantined';
  readonly memoryType: MemoryType;
  readonly sourceArtifactId: string;
  readonly evidenceBlockIds: readonly string[];
  readonly priorArtifactId: string | null;
  readonly memoryKey: string | null;
  readonly quality: MemoryQualityVerdict;
};

export type InteractionMemoryResult = ExplicitMemoryResult & {
  readonly interactionEvidenceArtifactId: string;
  readonly interactionId: string;
  // 'existing' reports a repeated write of the same statement under the same
  // interaction identifier: nothing new is stored, and the caller can tell
  // the user the memory is recorded. 'corrected' reports a new revision.
  readonly outcome: 'created' | 'corrected' | 'existing';
  // 'degraded' marks a post-commit failure (ledger verification or search
  // projection rebuild) after the memory committed. The memory is stored;
  // the derived view repairs on the next rebuild.
  // `deferred` means the caller asked to rebuild later and will; `degraded`
  // means a rebuild was tried and failed. A reader must not confuse the two.
  readonly projectionState: 'ok' | 'degraded' | 'deferred';
  // Present when degraded (weekend C8): what no read returns until the
  // repair, and the repair command, so the writer is not left to guess.
  readonly notice?: string;
};

export function degradedWriteNotice(input: { readonly memoryKey: string | null; readonly artifactId: string }): string {
  return `The memory is stored, but the search view did not rebuild: mana_memory_list and mana_search return nothing for ${
    input.memoryKey ?? input.artifactId} until the repair. Run \`mana index rebuild --state <directory>\`; the next successful write also repairs it.`;
}

export type ExplicitMemoryView = {
  readonly artifactId: string;
  readonly memoryType: MemoryType;
  readonly state: MemoryState;
  readonly title: string;
  readonly preview: string;
  readonly sourceArtifactId: string;
  readonly evidenceBlockIds: readonly string[];
  readonly creatorPrincipal: string;
  readonly observedAt: string;
  readonly validFrom: string;
  readonly validUntil: string | null;
  readonly priorArtifactId: string | null;
  readonly memoryKey: string | null;
  readonly changeReason: string | null;
};

export type ExplicitMemoryExplanation = ExplicitMemoryView & {
  readonly text: string;
  readonly evidence: readonly {
    readonly blockId: string; readonly text: string; readonly contentSha256: string;
    readonly startOffset: number; readonly endOffset: number;
  }[];
  readonly history: readonly {
    readonly state: MemoryState; readonly sequence: string;
    readonly recordedAt: string; readonly reason: string | null;
  }[];
};

type MemoryRow = {
  artifact_id: string; memory_type: MemoryType; state: MemoryState;
  source_artifact_id: string; evidence_block_ids: unknown; creator_principal: string;
  observed_at: Date | string; valid_from: Date | string; valid_until: Date | string | null;
  prior_artifact_id: string | null; change_reason: string | null;
  memory_key: string | null;
  created_seq: number | bigint;
};

function strings(value: unknown): readonly string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function storedInstant(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

async function memoryRows(input: {
  readonly database: DatabaseHandle; readonly memoryType?: MemoryType;
  readonly state?: MemoryState; readonly limit: number;
  readonly memoryKey?: string; readonly memoryKeyPrefix?: string;
  readonly boundToSkillKey?: string; readonly boundToSkillRole?: string;
  readonly after?: { readonly createdSeq: bigint; readonly artifactId: string };
}): Promise<readonly MemoryRow[]> {
  if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 100) {
    throw new Error('The memory list limit must be an integer from 1 through 100.');
  }
  if (input.memoryType !== undefined && !MEMORY_TYPES.includes(input.memoryType)) {
    throw new Error('The memory type is not valid.');
  }
  if (input.state !== undefined && !MEMORY_STATES.includes(input.state)) {
    throw new Error('The memory state is not valid.');
  }
  // A memory belongs to a skill when it cites that skill's artifact. The
  // filter reads the cited artifact's own metadata rather than joining the
  // version table, so it keeps working for every version of one key and for
  // an artifact released from quarantine, which has no version row.
  const result = await input.database.query<MemoryRow>(
    `SELECT memory.artifact_id, memory.memory_type, memory.state, memory.source_artifact_id,
       memory.evidence_block_ids, memory.creator_principal, memory.observed_at, memory.valid_from,
       memory.valid_until, memory.prior_artifact_id, memory.change_reason, memory.memory_key,
       memory.created_seq
     FROM canon.memory_record memory
     LEFT JOIN canon.artifact cited ON cited.artifact_id = memory.source_artifact_id
     WHERE ($1::text IS NULL OR memory.memory_type = $1)
       AND ($2::text IS NULL OR memory.state = $2)
       AND ($3::bigint IS NULL OR memory.created_seq < $3
         OR (memory.created_seq = $3 AND memory.artifact_id > $4))
       AND ($6::text IS NULL OR memory.memory_key = $6)
       AND ($7::text IS NULL OR left(memory.memory_key, length($7::text)) = $7)
       AND ($8::text IS NULL OR (
             cited.native_metadata ->> 'content_kind' = 'skill'
         AND cited.native_metadata ->> 'skill_key' = $8
         AND ($9::text IS NULL OR cited.native_metadata ->> 'skill_role' = $9)))
     ORDER BY memory.created_seq DESC, memory.artifact_id LIMIT $5`,
    [input.memoryType ?? null, input.state ?? null,
      input.after?.createdSeq ?? null, input.after?.artifactId ?? null, input.limit,
      input.memoryKey ?? null, input.memoryKeyPrefix ?? null,
      input.boundToSkillKey ?? null, input.boundToSkillRole ?? null],
  );
  return result.rows;
}

// The preview of a memory body. The review queue computes its signals from
// it, so a keep computes them from the same text.
function memoryPreview(body: string): string {
  const text = body.replace(/\s+/gu, ' ').trim();
  return text.length <= 480 ? text : `${text.slice(0, 477).trimEnd()}…`;
}

async function authorizedMemoryView(input: {
  readonly database: DatabaseHandle; readonly blobStore: BlobStore;
  readonly row: MemoryRow; readonly requester: RequesterVector; readonly now: string;
  readonly collectionIds?: readonly string[];
}): Promise<ExplicitMemoryView | null> {
  const source = await readArtifact({
    database: input.database, blobStore: input.blobStore,
    artifactId: input.row.artifact_id, level: 0,
    requester: input.requester, evaluatedAt: input.now,
    // The listing, the review queue and the explanation read a memory in
    // each state, and decide the state and window themselves.
    memoryStates: MEMORY_STATES,
  });
  if (source === null) return null;
  if (input.collectionIds !== undefined) {
    const membership = await input.database.query<{ artifact_id: string }>(
      `SELECT artifact_id FROM canon.collection_membership
       WHERE artifact_id = $1 AND removed_seq IS NULL AND collection_id = ANY($2::text[])
       LIMIT 1`, [input.row.artifact_id, input.collectionIds],
    );
    if (membership.rows.length === 0) return null;
  }
  const document = await input.database.query<{ title: string; body: string }>(
    'SELECT title, body FROM canon.document_version WHERE artifact_id = $1', [input.row.artifact_id],
  );
  const held = document.rows[0];
  if (held === undefined) return null;
  return {
    artifactId: input.row.artifact_id, memoryType: input.row.memory_type, state: input.row.state,
    title: held.title, preview: memoryPreview(held.body),
    sourceArtifactId: input.row.source_artifact_id,
    evidenceBlockIds: strings(input.row.evidence_block_ids),
    creatorPrincipal: input.row.creator_principal,
    observedAt: storedInstant(input.row.observed_at), validFrom: storedInstant(input.row.valid_from),
    validUntil: input.row.valid_until === null ? null : storedInstant(input.row.valid_until),
    // The prior revision and the change reason are history: a requester
    // without the history action reads neither.
    priorArtifactId: holdsHistory(input.requester) ? input.row.prior_artifact_id : null,
    changeReason: holdsHistory(input.requester) ? input.row.change_reason : null,
    memoryKey: input.row.memory_key,
  };
}

function holdsHistory(requester: RequesterVector): boolean {
  return requester.allowedActions.includes('history');
}

export async function listExplicitMemories(input: {
  readonly database: DatabaseHandle; readonly blobStore: BlobStore;
  readonly requester: RequesterVector; readonly now: string; readonly limit?: number;
  readonly memoryType?: MemoryType; readonly state?: MemoryState;
  // An exact key or a key prefix addresses standing knowledge (a highlight,
  // the glossary, a configuration record) without a lexical search.
  readonly memoryKey?: string; readonly memoryKeyPrefix?: string;
  // The memories bound to one governed skill: those citing an artifact of
  // that skill key as their evidence.
  readonly boundToSkillKey?: string; readonly boundToSkillRole?: string;
  readonly collectionIds?: readonly string[];
}): Promise<readonly ExplicitMemoryView[]> {
  const now = instant(input.now, 'memory list time');
  const limit = input.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error('The memory list limit must be an integer from 1 through 100.');
  }
  const memoryKey = stableMemoryKey(input.memoryKey);
  const memoryKeyPrefix = stableMemoryKey(input.memoryKeyPrefix);
  const visible: ExplicitMemoryView[] = [];
  let after: { readonly createdSeq: bigint; readonly artifactId: string } | undefined;
  for (let page = 0; page < MEMORY_LIST_MAXIMUM_PAGES; page += 1) {
    const rows = await memoryRows({
      database: input.database, limit: 100,
      ...(input.memoryType === undefined ? {} : { memoryType: input.memoryType }),
      ...(input.state === undefined ? {} : { state: input.state }),
      ...(memoryKey === null ? {} : { memoryKey }),
      ...(memoryKeyPrefix === null ? {} : { memoryKeyPrefix }),
      ...(input.boundToSkillKey === undefined ? {} : { boundToSkillKey: input.boundToSkillKey }),
      ...(input.boundToSkillRole === undefined ? {} : { boundToSkillRole: input.boundToSkillRole }),
      ...(after === undefined ? {} : { after }),
    });
    for (const row of rows) {
      if (row.state === 'active' && (
        Date.parse(storedInstant(row.valid_from)) > Date.parse(now)
        || (row.valid_until !== null && Date.parse(storedInstant(row.valid_until)) <= Date.parse(now))
      )) continue;
      const item = await authorizedMemoryView({
        database: input.database, blobStore: input.blobStore, row,
        requester: input.requester, now,
        ...(input.collectionIds === undefined ? {} : { collectionIds: input.collectionIds }),
      });
      if (item !== null) visible.push(item);
      if (visible.length === limit) return visible;
    }
    const last = rows.at(-1);
    if (last === undefined || rows.length < 100) return visible;
    after = { createdSeq: BigInt(last.created_seq), artifactId: last.artifact_id };
  }
  throw new Error('The memory list scan reached its page limit.');
}

// Move 119: every active memory the requester may see, for a local report.
// The listing above stops at one hundred for an agent; a review needs the
// whole tenant, so this walks every page up to the scan limit.
export async function listAllExplicitMemories(input: {
  readonly database: DatabaseHandle; readonly blobStore: BlobStore;
  readonly requester: RequesterVector; readonly now: string;
  readonly memoryKey?: string; readonly memoryKeyPrefix?: string;
  readonly collectionIds?: readonly string[];
}): Promise<{ readonly memories: readonly ExplicitMemoryView[]; readonly complete: boolean }> {
  const now = instant(input.now, 'memory report time');
  const memoryKey = stableMemoryKey(input.memoryKey);
  const memoryKeyPrefix = stableMemoryKey(input.memoryKeyPrefix);
  const visible: ExplicitMemoryView[] = [];
  let after: { readonly createdSeq: bigint; readonly artifactId: string } | undefined;
  for (let page = 0; page < MEMORY_LIST_MAXIMUM_PAGES; page += 1) {
    const rows = await memoryRows({
      database: input.database, limit: 100, state: 'active',
      ...(memoryKey === null ? {} : { memoryKey }),
      ...(memoryKeyPrefix === null ? {} : { memoryKeyPrefix }),
      ...(after === undefined ? {} : { after }),
    });
    for (const row of rows) {
      if (Date.parse(storedInstant(row.valid_from)) > Date.parse(now)
        || (row.valid_until !== null && Date.parse(storedInstant(row.valid_until)) <= Date.parse(now))) continue;
      const item = await authorizedMemoryView({
        database: input.database, blobStore: input.blobStore, row, requester: input.requester, now,
        ...(input.collectionIds === undefined ? {} : { collectionIds: input.collectionIds }),
      });
      if (item !== null) visible.push(item);
    }
    const last = rows.at(-1);
    if (last === undefined || rows.length < 100) return { memories: visible, complete: true };
    after = { createdSeq: BigInt(last.created_seq), artifactId: last.artifact_id };
  }
  return { memories: visible, complete: false };
}

export async function explainExplicitMemory(input: {
  readonly database: DatabaseHandle; readonly blobStore: BlobStore;
  readonly artifactId: string; readonly requester: RequesterVector; readonly now: string;
}): Promise<ExplicitMemoryExplanation | null> {
  const now = instant(input.now, 'memory read time');
  const row = (await input.database.query<MemoryRow>(
    `SELECT artifact_id, memory_type, state, source_artifact_id, evidence_block_ids,
       creator_principal, observed_at, valid_from, valid_until, prior_artifact_id, change_reason, memory_key,
       created_seq
     FROM canon.memory_record WHERE artifact_id = $1`, [input.artifactId],
  )).rows[0];
  if (row === undefined) return null;
  const view = await authorizedMemoryView({
    database: input.database, blobStore: input.blobStore, row, requester: input.requester, now,
  });
  if (view === null) return null;
  const cited = new Set(view.evidenceBlockIds);
  const sourceBlocks = await input.database.query<{
    block_id: string; text: string; content_sha256: string;
    start_offset: number; end_offset: number;
  }>(`SELECT block.block_id, block.text, block.content_sha256,
        block.start_offset, block.end_offset
      FROM canon.evidence_block block
      JOIN canon.document_version document ON document.document_id = block.document_id
      WHERE document.artifact_id = $1 AND block.block_id = ANY($2::text[])
      ORDER BY block.ordinal`, [row.source_artifact_id, view.evidenceBlockIds]);
  if (sourceBlocks.rows.length !== cited.size) return null;
  const document = await input.database.query<{ body: string }>(
    'SELECT body FROM canon.document_version WHERE artifact_id = $1', [input.artifactId],
  );
  const history = !holdsHistory(input.requester) ? { rows: [] } : await input.database.query<{
    state: MemoryState; event_seq: number | bigint; recorded_at: Date | string; reason: string | null;
  }>(`SELECT history.state, history.event_seq, event.recorded_at, history.reason
      FROM canon.memory_state_history history
      JOIN canon.event event ON event.seq = history.event_seq
      WHERE history.artifact_id = $1 ORDER BY history.event_seq`, [input.artifactId]);
  return {
    ...view, text: document.rows[0]?.body ?? '',
    evidence: sourceBlocks.rows.filter((block) => cited.has(block.block_id)).map((block) => ({
      blockId: block.block_id, text: block.text, contentSha256: block.content_sha256,
      startOffset: block.start_offset, endOffset: block.end_offset,
    })),
    history: history.rows.map((item) => ({
      state: item.state, sequence: BigInt(item.event_seq).toString(),
      recordedAt: storedInstant(item.recorded_at), reason: item.reason,
    })),
  };
}

// One sentence for every record that a requester cannot dismiss: absent,
// hidden, or not theirs to close.
export const NOT_DISMISSIBLE = 'The memory is not available for dismissal.';

// Issue #1287 (owner, 2026-12-22): a person closes a memory without the
// correct action when they wrote it and nobody else can read it. The rule
// holds for each version of the record, so nobody closes the work of another
// person by a correction of it. It reads the author, the audience and the
// state in the transaction of the write, under the ledger lock that a change
// of the audience takes too. A key of a shared family keeps the correct
// action, also when its writer stored it private. A version whose audience is
// not known refuses.
async function requireOwnPrivateMemory(
  transaction: DatabaseClient, artifactId: string, principalId: string,
): Promise<void> {
  const versions = (await transaction.query<{ artifact_id: string; creator_principal: string; memory_key: string | null }>(
    `WITH RECURSIVE version AS (
       SELECT artifact_id, creator_principal, memory_key, prior_artifact_id
         FROM canon.memory_record WHERE artifact_id = $1 AND state = 'active'
       UNION
       SELECT prior.artifact_id, prior.creator_principal, prior.memory_key, prior.prior_artifact_id
         FROM canon.memory_record prior JOIN version ON version.prior_artifact_id = prior.artifact_id
     ) SELECT artifact_id, creator_principal, memory_key FROM version`, [artifactId],
  )).rows;
  if (versions.length === 0) throw new Error(NOT_DISMISSIBLE);
  for (const version of versions) {
    const own = version.creator_principal === principalId
      && defaultAudienceFor(version.memory_key ?? undefined) === 'private';
    const audience = own ? await memoryAudience(transaction, version.artifact_id) : [];
    if (audience.length !== 1 || audience[0] !== privateSegmentId(principalId)) throw new Error(NOT_DISMISSIBLE);
  }
}

export async function dismissExplicitMemory(input: {
  readonly database: DatabaseHandle; readonly blobStore: BlobStore;
  readonly artifactId: string; readonly reason: string; readonly requester: RequesterVector;
  readonly actorPrincipal: string; readonly now: string;
}): Promise<{ readonly dismissed: boolean }> {
  const now = instant(input.now, 'memory dismissal time');
  const reason = reasonText(input.reason, 'memory dismissal reason');
  // Without the correct action, the add action closes the person's own
  // private memory only (requireOwnPrivateMemory). A grant that cannot write
  // closes nothing.
  const correct = input.requester.allowedActions.includes('correct');
  if ((!correct && !input.requester.allowedActions.includes('add'))
    || input.requester.identity.principalId !== input.actorPrincipal) {
    throw new Error('The requester cannot dismiss this memory.');
  }
  const row = (await input.database.query<{
    source_artifact_id: string; creator_principal: string;
  }>('SELECT source_artifact_id, creator_principal FROM canon.memory_record WHERE artifact_id = $1',
    [input.artifactId])).rows[0];
  // Move 173: retiring a record follows the rule correcting one already
  // follows, the correct action and an authorized read of the record, rather
  // than "only its writer". Only the writer used to be able to dismiss, so an
  // agent that should retire another principal's memory overwrote it with a
  // tombstone instead, and two such shells were still active and searchable
  // on the dev tenant saying so in their own text. The read below is the
  // authorization: a memory the requester cannot read cannot be dismissed,
  // and the refusal is the same sentence for an absent and a hidden record.
  if (row === undefined) {
    throw new Error(NOT_DISMISSIBLE);
  }
  const source = await readArtifact({
    database: input.database, blobStore: input.blobStore, artifactId: input.artifactId,
    level: 0, requester: input.requester, evaluatedAt: now, memoryStates: MEMORY_STATES,
  });
  if (source === null) throw new Error(NOT_DISMISSIBLE);
  const dismissed = await input.database.transaction(async (transaction) => {
    // The ledger lock comes before the row lock, in the order of every
    // writer that appends first (slice X1).
    await lockTenantLedger(transaction);
    const held = await transaction.query<{ state: MemoryState }>(
      'SELECT state FROM canon.memory_record WHERE artifact_id = $1 FOR UPDATE', [input.artifactId],
    );
    if (!correct) await requireOwnPrivateMemory(transaction, input.artifactId, input.actorPrincipal);
    if (held.rows[0]?.state === 'rejected') return false;
    if (held.rows[0]?.state !== 'active') throw new Error('The memory is not active.');
    const event = await appendEvent(transaction, {
      type: 'memory_dismissed', payload: { artifact_id: input.artifactId },
      recordedAt: now, validFrom: now, actorPrincipal: input.actorPrincipal,
      actorAgent: input.requester.identity.actingAgent, policyEpoch: input.requester.policyEpoch,
    });
    await transaction.query(
      `UPDATE canon.memory_record SET state = 'rejected'
       WHERE artifact_id = $1 AND state = 'active'`, [input.artifactId],
    );
    await transaction.query(
      `INSERT INTO canon.memory_state_history(artifact_id, state, event_seq, reason)
       VALUES ($1, 'rejected', $2, $3)`, [input.artifactId, event.sequence, reason],
    );
    return true;
  });
  // A dismissal changes no projected row (search reads the memory state at
  // query time); the update moves the applied sequence and deletes the
  // standing packs that still hold the record (slice W4a).
  if (dismissed) {
    requireProjectionUpdated(await updateProjection({
      database: input.database, actorPrincipal: input.actorPrincipal,
      now: new Date(Date.parse(now) + 1).toISOString(),
    }));
  }
  return { dismissed };
}

// Move 230: a person keeps one review queue row, because the memory is right
// as it stands. The rule is the dismissal rule: the correct action, the
// actor is the requester, and an authorized read of the record, with one
// refusal for an absent and a hidden record. The event names the artifact
// and the kept signals only; the reason lives in canon.memory_review_keep,
// which an erasure blanks. No memory row changes, and a correction (a new
// artifact id) or a changed signal set brings the row back to the queue.
// The caller passes the active keys and the tool names that the queue uses,
// so the kept signals are the signals of the row.
export async function keepReviewRow(input: {
  readonly database: DatabaseHandle; readonly blobStore: BlobStore;
  readonly artifactId: string; readonly reason: string; readonly requester: RequesterVector;
  readonly actorPrincipal: string; readonly now: string;
  readonly activeKeys: ReadonlySet<string>; readonly toolNames: ReadonlySet<string>;
  // Whether the cited skill and record keys are known, and whether the queue
  // names the record as a duplicate; both are the queue's own inputs.
  readonly citedKnown: boolean; readonly duplicate: boolean;
}): Promise<{ readonly kept: true; readonly signals: readonly ReviewSignal[]; readonly sequence: string }> {
  const now = instant(input.now, 'memory review keep time');
  const reason = reasonText(input.reason, 'memory review keep reason');
  if (!input.requester.allowedActions.includes('correct')
    || input.requester.identity.principalId !== input.actorPrincipal) {
    throw new Error('The requester cannot keep this review row.');
  }
  const row = (await input.database.query<{ memory_key: string | null }>(
    'SELECT memory_key FROM canon.memory_record WHERE artifact_id = $1', [input.artifactId],
  )).rows[0];
  if (row === undefined) throw new Error('The memory is not available for review.');
  const source = await readArtifact({
    database: input.database, blobStore: input.blobStore, artifactId: input.artifactId,
    level: 0, requester: input.requester, evaluatedAt: now, memoryStates: MEMORY_STATES,
  });
  if (source === null) throw new Error('The memory is not available for review.');
  const document = (await input.database.query<{ title: string; body: string }>(
    'SELECT title, body FROM canon.document_version WHERE artifact_id = $1', [input.artifactId],
  )).rows[0];
  if (document === undefined) throw new Error('The memory is not available for review.');
  // The queue's own signals, sorted, so a later queue compares one set.
  const signals = [...reviewSignals({
    memoryKey: row.memory_key, title: document.title, preview: memoryPreview(document.body), now,
    activeKeys: input.activeKeys, toolNames: input.toolNames, citedKnown: input.citedKnown,
  }), ...(input.duplicate ? ['duplicate' as const] : [])].sort();
  if (signals.length === 0) throw new Error('The memory has no review signal to keep.');
  const sequence = await input.database.transaction(async (transaction) => {
    // The ledger lock comes before the row lock, as in the dismissal.
    await lockTenantLedger(transaction);
    const held = await transaction.query<{ state: MemoryState }>(
      'SELECT state FROM canon.memory_record WHERE artifact_id = $1 FOR UPDATE', [input.artifactId],
    );
    if (held.rows[0]?.state !== 'active') throw new Error('The memory is not active.');
    const event = await appendEvent(transaction, {
      type: 'memory_review_kept', payload: { artifact_id: input.artifactId, signals },
      recordedAt: now, validFrom: now, actorPrincipal: input.actorPrincipal,
      actorAgent: input.requester.identity.actingAgent, policyEpoch: input.requester.policyEpoch,
    });
    await transaction.query(
      `INSERT INTO canon.memory_review_keep(artifact_id, event_seq, signals, reason)
       VALUES ($1, $2, $3::text[], $4)`, [input.artifactId, event.sequence, signals, reason],
    );
    return event.sequence;
  });
  return { kept: true, signals, sequence: sequence.toString() };
}

// The audience a memory is read under, in the order the search projection
// takes it (#803): the bindings of its source and, for a session message, the
// private segment of the session actor; else the audience of the source's
// import; else the bindings of the memory artifact. The projection's last
// resort is a connection id, which no write can name as an audience, so that
// case and an actor with no private segment give an empty list.
async function memoryAudience(database: DatabaseClient, memoryArtifactId: string): Promise<readonly string[]> {
  const source = (await database.query<{ source_artifact_id: string }>(
    'SELECT source_artifact_id FROM canon.memory_record WHERE artifact_id = $1', [memoryArtifactId],
  )).rows[0];
  return source === undefined ? [] : audienceUnderSource(database, source.source_artifact_id, memoryArtifactId);
}

// The same audience for a memory that cites this source. A memory that is not
// written yet has no artifact, and so no bindings of its own.
async function audienceUnderSource(
  database: DatabaseClient, sourceArtifactId: string, memoryArtifactId: string | null,
): Promise<readonly string[]> {
  const row = (await database.query<{
    bindings: string[] | null; actors: string[] | null; imported: string[] | null; own: string[] | null;
  }>(
    `SELECT
       ARRAY(SELECT binding.segment_id FROM canon.artifact_access_segment binding
              WHERE binding.artifact_id = memory.source_artifact_id AND binding.replaced_seq IS NULL) AS bindings,
       ARRAY(SELECT session.actor_principal FROM canon.session_message message
               JOIN canon.agent_session session ON session.session_id = message.session_id
              WHERE message.artifact_id = memory.source_artifact_id) AS actors,
       ARRAY(SELECT audience.segment_id FROM canon.artifact source
               JOIN canon.source_audience audience
                 ON audience.connection_id = source.connection_id AND audience.replaced_seq IS NULL
              WHERE source.artifact_id = memory.source_artifact_id) AS imported,
       ARRAY(SELECT binding.segment_id FROM canon.artifact_access_segment binding
              WHERE binding.artifact_id = memory.artifact_id AND binding.replaced_seq IS NULL) AS own
       FROM (VALUES ($1::text, $2::text)) AS memory(source_artifact_id, artifact_id)`,
    [sourceArtifactId, memoryArtifactId],
  )).rows[0];
  if (row === undefined) return [];
  const actors = row.actors ?? [];
  const actorSegments = Object.values(sessionAudience(actors));
  if (actorSegments.length < new Set(actors).size) return [];
  const held = [...new Set([...(row.bindings ?? []), ...actorSegments])];
  if (held.length > 0) return held;
  if ((row.imported ?? []).length > 0) return [...new Set(row.imported)];
  return [...new Set(row.own ?? [])];
}

// Whether each reader of a correction may also read the title of its prior: a
// reader holds every segment of an audience, so the correction keeps each
// segment of the prior, or it is the writer's alone.
function readersHoldPrior(prior: readonly string[], next: readonly string[], actorPrincipal: string): boolean {
  if (Object.values(sessionAudience([actorPrincipal])).some((segment) => next.includes(segment))) return true;
  return prior.length > 0 && prior.every((segment) => next.includes(segment));
}

// The same question for a correction that cites a source. Two sources with no
// audience of their own are read by the holders of their connection.
async function sourceReadersHoldPrior(
  database: DatabaseHandle, sourceArtifactId: string, priorArtifactId: string, actorPrincipal: string,
): Promise<boolean> {
  const prior = await memoryAudience(database, priorArtifactId);
  const next = await audienceUnderSource(database, sourceArtifactId, null);
  if (prior.length > 0 || next.length > 0) return readersHoldPrior(prior, next, actorPrincipal);
  return (await database.query(
    `SELECT 1 FROM canon.memory_record memory
     JOIN canon.artifact held ON held.artifact_id = memory.source_artifact_id
     JOIN canon.artifact source ON source.connection_id = held.connection_id
     WHERE memory.artifact_id = $1 AND source.artifact_id = $2`, [priorArtifactId, sourceArtifactId],
  )).rows.length > 0;
}

// The stored labels of the given artifacts. An artifact with no label row
// holds the default, so it adds nothing to a floor.
async function storedLabels(
  database: DatabaseHandle,
  artifactIds: readonly (string | undefined)[],
): Promise<readonly Classification[]> {
  const ids = artifactIds.filter((id): id is string => id !== undefined);
  if (ids.length === 0) return [];
  return (await database.query<{ classification: string }>(
    'SELECT classification FROM canon.artifact_label WHERE artifact_id = ANY($1::text[])', [ids],
  )).rows.map((row) => row.classification as Classification);
}

function safeText(value: string, field: string, maximum: number): string {
  const normalized = value.trim().normalize('NFC');
  if (normalized === '' || normalized.length > maximum || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(normalized)) {
    throw new Error(`The ${field} must contain safe text.`);
  }
  return normalized;
}

// A reason is kept in a mutable row, which an erasure blanks, and never in
// the ledger. It holds no credential, as the memory text does not.
function reasonText(value: string, field: string): string {
  const reason = safeText(value, field, 1_000);
  if (credentialCandidateCount(reason) > 0) throw new Error(`The ${field} contains a credential candidate.`);
  return reason;
}

function genericTitle(memoryType: MemoryType): string {
  return `${memoryType.replace('_', ' ')} memory`;
}

// The title of a memory write. A correction that names none keeps the title
// of the record it corrects (2026-12-23: it became "case memory"). A prior
// title that is generic, or that a new reader may not see, gives way to the
// first line of the text, as for a document without a title.
export function memoryTitle(input: {
  readonly named: string | undefined;
  readonly memoryType: MemoryType;
  readonly text: string;
  readonly prior: { readonly title: string; readonly readersHoldPrior: boolean } | null;
}): string {
  if (input.named !== undefined) return safeText(input.named, 'memory title', 200);
  if (input.prior === null) return genericTitle(input.memoryType);
  const generic = MEMORY_TYPES.some((type) => genericTitle(type) === input.prior?.title);
  return input.prior.readersHoldPrior && !generic ? input.prior.title : firstLineTitle(input.text);
}

function instant(value: string, field: string): string {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed) || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u.test(value)) {
    throw new Error(`The ${field} must be an RFC 3339 UTC instant.`);
  }
  return new Date(parsed).toISOString();
}

// Issue #305: the dedupe material of a memory names the record, not only the
// text. Two keys, two sources, or a correction with one text at one instant
// are distinct memory writes, so they must never share a dedupe hash.
function memoryDedupe(input: {
  readonly text: string; readonly memoryKey: string | null; readonly sourceArtifactId: string;
  readonly priorArtifactId: string | null; readonly authorId: string; readonly createdAt: string;
}) {
  const header = JSON.stringify([input.memoryKey, input.sourceArtifactId, input.priorArtifactId]);
  return {
    normalizedText: `memory:${header}\n${input.text}`,
    authorId: input.authorId,
    createdAt: input.createdAt,
  };
}

function blockIds(values: readonly string[]): readonly string[] {
  const result = [...new Set(values)].sort();
  if (result.length === 0 || result.length > 100
    || result.some((value) => !/^evb_[0-9a-f]{40}$/u.test(value))) {
    throw new Error('The memory must cite from 1 through 100 valid evidence block identifiers.');
  }
  return result;
}

function normalizedWords(value: string): ReadonlySet<string> {
  return new Set(value.toLocaleLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []);
}

function overlap(left: ReadonlySet<string>, right: ReadonlySet<string>): number {
  if (left.size === 0 || right.size === 0) return 0;
  const common = [...left].filter((word) => right.has(word)).length;
  return common / Math.min(left.size, right.size);
}

export function assessMemoryQuality(input: {
  readonly text: string;
  readonly title: string;
  readonly activeMemories?: readonly { readonly title: string; readonly text: string }[];
}): MemoryQualityVerdict {
  const reasons: ('text_too_short' | 'probable_duplicate')[] = [];
  const text = input.text.replace(/\s+/gu, ' ').trim();
  if (text.length < 12) reasons.push('text_too_short');
  const titleWords = normalizedWords(input.title);
  const textWords = normalizedWords(text);
  if ((input.activeMemories ?? []).some((memory) => (
    overlap(titleWords, normalizedWords(memory.title)) >= 0.8
    || overlap(textWords, normalizedWords(memory.text)) >= 0.8
  ))) reasons.push('probable_duplicate');
  return {
    decision: reasons.includes('text_too_short') ? 'reject' : reasons.length > 0 ? 'warn' : 'accept',
    reasons,
  };
}

// The duplicate check reads the writer's most recent active memories, not all
// of them (#907 step 6, 2026-12-10): reading every one made each write grow
// with the writer's store, 128 of 248 ms at 2,000 records. The verdict is a
// quality warning, never an access decision, so a bounded window is enough.
export const DUPLICATE_CHECK_WINDOW = 200;

export async function recentActiveMemories(
  database: DatabaseHandle,
  actorPrincipal: string,
  excludedArtifactId: string | null,
  window: number = DUPLICATE_CHECK_WINDOW,
): Promise<readonly { readonly title: string; readonly text: string }[]> {
  if (!Number.isSafeInteger(window) || window < 1) throw new Error('The duplicate check window is not valid.');
  const rows = await database.query<{ title: string; body: string }>(
    `SELECT document.title, document.body
     FROM canon.memory_record memory
     JOIN canon.document_version document ON document.artifact_id = memory.artifact_id
     WHERE memory.creator_principal = $1 AND memory.state = 'active'
       AND ${notDeleted('memory.artifact_id')}
       AND ($2::text IS NULL OR memory.artifact_id <> $2)
     ORDER BY memory.created_seq DESC
     LIMIT $3`,
    [actorPrincipal, excludedArtifactId, window],
  );
  return rows.rows.map((row) => ({ title: row.title, text: row.body }));
}

function stableMemoryKey(value: string | undefined): string | null {
  if (value === undefined) return null;
  const key = value.trim().normalize('NFC');
  if (!/^[a-z0-9][a-z0-9._/-]{0,159}$/u.test(key)) {
    throw new Error('The memory key is not valid.');
  }
  return key;
}

// The Library files imported notes under vaults/, so no memory is written
// there (Library review, 2026-09-26): a memory keyed vaults/<name>/... would
// sit in a person's own vault folder, beside notes only they can read.
function writableMemoryKey(value: string | undefined): string | null {
  const key = stableMemoryKey(value);
  if (key !== null && key.startsWith('vaults/')) throw new Error('The vaults/ keys hold imported notes, so a memory cannot use one.');
  return key;
}

export async function recordExplicitMemory(input: {
  readonly database: DatabaseHandle;
  readonly blobStore: BlobStore;
  readonly requester: RequesterVector;
  readonly actorPrincipal: string;
  readonly memoryType: MemoryType;
  readonly text: string;
  readonly title?: string;
  readonly sourceArtifactId: string;
  readonly evidenceBlockIds: readonly string[];
  readonly priorArtifactId?: string;
  readonly memoryKey?: string;
  readonly changeReason?: string;
  readonly observedAt?: string;
  readonly validFrom?: string;
  readonly validUntil?: string;
  // The writer may raise the sensitivity level above the floor (Move 69).
  readonly classification?: Classification;
  readonly now: string;
  readonly inference?: {
    readonly model: string; readonly promptVersion: string;
    readonly confidence: 'low' | 'medium' | 'high';
  };
}): Promise<ExplicitMemoryResult> {
  if (!MEMORY_TYPES.includes(input.memoryType)) throw new Error('The memory type is not valid.');
  if (input.requester.identity.principalId !== input.actorPrincipal) {
    throw new Error('The memory creator does not match the requester.');
  }
  // A requester that holds neither write action reads no key (F-1): the
  // key lookups and their errors below would tell it a key exists.
  if (!input.requester.allowedActions.includes('add') && !input.requester.allowedActions.includes('correct')) {
    throw new Error('The requester cannot write this memory.');
  }
  const memoryKey = writableMemoryKey(input.memoryKey);
  const now = instant(input.now, 'memory extraction time');
  const keyedPrior = memoryKey === null ? undefined : (await input.database.query<{ artifact_id: string }>(
    `SELECT memory.artifact_id FROM canon.memory_record memory
     WHERE memory.memory_key = $1 AND memory.state = 'active'
       AND ${notDeleted('memory.artifact_id')}
     ORDER BY memory.created_seq DESC LIMIT 1`,
    [memoryKey],
  )).rows[0]?.artifact_id;
  // Authorize the read of the keyed record before any answer that names it:
  // the mismatch below would tell a writer that an unreadable key is occupied.
  if (keyedPrior !== undefined) await requireReadableMemory(input, keyedPrior, now);
  if (keyedPrior !== undefined && input.priorArtifactId !== undefined && keyedPrior !== input.priorArtifactId) {
    throw new Error('The memory key and prior memory do not identify the same memory.');
  }
  const priorArtifactId = input.priorArtifactId ?? keyedPrior;
  const action = priorArtifactId === undefined ? 'add' : 'correct';
  if (!input.requester.allowedActions.includes(action)) {
    throw new Error('The requester cannot write this memory.');
  }
  const observedAt = instant(input.observedAt ?? now, 'memory observation time');
  const validFrom = instant(input.validFrom ?? observedAt, 'memory validity start');
  const validUntil = input.validUntil === undefined ? null : instant(input.validUntil, 'memory validity end');
  if (validUntil !== null && Date.parse(validUntil) <= Date.parse(validFrom)) {
    throw new Error('The memory validity end must be after its start.');
  }
  const text = safeText(input.text, 'memory text', 20_000);
  if (credentialCandidateCount(text) > 0) {
    throw new Error('The memory text contains a credential candidate.');
  }
  if (input.title !== undefined) safeText(input.title, 'memory title', 200);
  const inference = input.inference === undefined ? null : {
    model: safeText(input.inference.model, 'memory extraction model', 200),
    promptVersion: safeText(input.inference.promptVersion, 'memory prompt version', 100),
    confidence: input.inference.confidence,
  };
  if (inference !== null && !['low', 'medium', 'high'].includes(inference.confidence)) {
    throw new Error('The inferred memory confidence is not valid.');
  }
  const evidenceBlockIds = blockIds(input.evidenceBlockIds);
  const changeReason = priorArtifactId === undefined
    ? null : reasonText(input.changeReason ?? 'The stable memory key received a new statement.', 'memory change reason');
  if (priorArtifactId !== undefined && !/^art_[0-9a-f]{64}$/u.test(priorArtifactId)) {
    throw new Error('The prior memory artifact identifier is not valid.');
  }
  const source = await readArtifact({
    database: input.database,
    blobStore: input.blobStore,
    artifactId: input.sourceArtifactId,
    level: 4,
    requester: input.requester,
    evaluatedAt: now,
  });
  if (source?.evidence === null || source?.evidence === undefined) {
    // A session message with an injection cue is stored in quarantine
    // (mana_session_append), so the read above refuses it. Only its own
    // writer, under a grant that still resolves, learns why.
    if (inference !== null && await ownQuarantinedMessage(input.database, input.sourceArtifactId, input.requester, now)) {
      throw new QuarantinedEvidenceRefusal();
    }
    throw new Error('The memory evidence is not available.');
  }
  const availableBlocks = new Set(source.evidence.blocks.map((block) => block.blockId));
  if (evidenceBlockIds.some((blockId) => !availableBlocks.has(blockId))) {
    throw new Error('The memory evidence is not available.');
  }
  const citedEvidence = source.evidence.blocks
    .filter((block) => evidenceBlockIds.includes(block.blockId))
    .map((block) => block.text);
  if (uncontainedHighEntropyTokenCount({ claim: text, evidence: citedEvidence }) > 0) {
    throw new Error('The memory text contains an unverified high-entropy token.');
  }
  let prior: Parameters<typeof memoryTitle>[0]['prior'] = null;
  if (priorArtifactId !== undefined) {
    const held = await readArtifact({
      database: input.database,
      blobStore: input.blobStore,
      artifactId: priorArtifactId,
      level: 0,
      requester: input.requester,
      evaluatedAt: now,
      // The capture transaction refuses a prior that is not active.
      memoryStates: MEMORY_STATES,
    });
    // The same refusal as any other write this requester cannot make. Naming
    // the prior would tell them a key they cannot read is occupied, while a
    // read of that key answers as though it is free (2026-09-12).
    if (held === null) throw new Error('The requester cannot write this memory.');
    prior = {
      title: held.identity.title,
      readersHoldPrior: input.title === undefined && await sourceReadersHoldPrior(
        input.database, input.sourceArtifactId, priorArtifactId, input.actorPrincipal,
      ),
    };
  }
  const title = memoryTitle({ named: input.title, memoryType: input.memoryType, text, prior });
  const quality = assessMemoryQuality({
    text, title,
    activeMemories: await recentActiveMemories(input.database, input.actorPrincipal, priorArtifactId ?? null),
  });
  const memoryTenant = await sessionTenant(input.database);
  const memorySource = registerMemorySource(input.actorPrincipal, memoryTenant);
  const canonical = {
    format: 'akh-explicit-memory-v1',
    memoryType: input.memoryType,
    text,
    sourceArtifactId: input.sourceArtifactId,
    evidenceBlockIds,
    observedAt,
    validFrom,
    validUntil,
    priorArtifactId: priorArtifactId ?? null,
    changeReason,
    ...(memoryKey === null ? {} : { memoryKey }),
  };
  const bytes = new TextEncoder().encode(JSON.stringify(canonical));
  const nativeId = `mem_${sha256Hex(bytes).slice(0, 40)}`;
  // The memory inherits the label of its evidence and, for a correction, of
  // the record it corrects; the request can only raise it.
  const floor = floorLabel({
    sourceLabels: await storedLabels(input.database, [input.sourceArtifactId, priorArtifactId]),
    ...(input.classification === undefined ? {} : { requested: input.classification }),
  });
  // Move 171 (#663): refuse a label the writer could not read back, or the
  // evidence write stores an active record that its own grant cannot read.
  if (!readableAtWrite(input.requester.fieldClearance, floor.classification)) {
    throw new Error('The memory classification is above this grant\'s clearance.');
  }
  // Restricted stays human-only: the scope of the evidence must not reach
  // the tenant or an organization node.
  if (floor.classification === 'restricted') {
    await refuseRestrictedSourceAudience(input.database, input.sourceArtifactId);
  }
  const label = floor.classification === DEFAULT_LABEL ? {} : { label: floor };
  // Design LC, slice LC5: on a hosted runtime each transaction of the write
  // checks the ledger before its commit.
  const outcomes = await ledgerCheckedWrite(input.database, async () => {
    const memoryConnection = await registerSourceConnection({
      database: input.database, source: memorySource,
      legacySource: registerMemorySource(input.actorPrincipal),
      actorPrincipal: input.actorPrincipal, now,
    });
    await authorizeSourceConnection({
      database: input.database, connectionId: memoryConnection.connectionId,
      actorPrincipal: input.actorPrincipal, now,
    });
    return captureArtifacts({
      database: input.database,
      blobStore: input.blobStore,
      connectionId: memoryConnection.connectionId,
      actorPrincipal: input.actorPrincipal,
      actorAgent: input.requester.identity.actingAgent,
      now,
      artifacts: [{
        nativeId,
        bytes,
        body: text,
        dedupe: memoryDedupe({
          text, memoryKey, sourceArtifactId: input.sourceArtifactId,
          priorArtifactId: priorArtifactId ?? null, authorId: input.actorPrincipal, createdAt: observedAt,
        }),
        nativeMetadata: {
          source: 'memory', content_kind: 'agent_memory', memory_type: input.memoryType,
        },
        documentInput: {
          title, body: text, sourceUrl: `akh://memories/${nativeId}`,
          authorId: input.actorPrincipal, authorName: null, createdAt: observedAt,
          language: 'en', links: [],
        },
        role: 'captured',
        relations: [],
        nativeSensitive: false,
        contentType: 'application/vnd.akh.memory+json; charset=utf-8',
        parentArtifactId: input.sourceArtifactId,
        maximumBytes: 256 * 1_024,
        securityDisposition: 'reject', ...label,
        memoryRecord: {
          memoryKey,
          memoryType: input.memoryType,
          sourceArtifactId: input.sourceArtifactId,
          evidenceBlockIds,
          creatorPrincipal: input.actorPrincipal,
          observedAt,
          validFrom,
          validUntil,
          priorArtifactId: priorArtifactId ?? null,
          changeReason,
          initialState: inference === null ? 'active' : 'proposed',
          extractionModel: inference?.model ?? null,
          promptVersion: inference?.promptVersion ?? null,
          confidence: inference?.confidence ?? 'explicit',
        },
      }],
    });
  });
  const outcome = outcomes[0];
  if (outcome?.artifactId === null || outcome?.artifactId === undefined) {
    throw new Error('The memory capture produced no artifact.');
  }
  if (outcome.outcome === 'identity_conflict') throw new Error('The memory identity conflicts with stored data.');
  if (outcome.outcome === 'duplicate') {
    const held = await input.database.query<{ state: string }>(
      'SELECT state FROM canon.memory_record WHERE artifact_id = $1', [outcome.artifactId],
    );
    const expectedState = inference === null ? 'active' : 'proposed';
    if (held.rows[0]?.state !== expectedState) throw new Error('The duplicate artifact is not in the expected memory state.');
  }
  if (!await verifyLedgerAfterWrite(input.database)) throw new Error('The event ledger verification failed after memory capture.');
  requireProjectionUpdated(await updateProjection({ database: input.database, actorPrincipal: input.actorPrincipal, now }));
  return {
    artifactId: outcome.artifactId,
    state: outcome.outcome === 'quarantined' ? 'quarantined' : inference === null ? 'active' : 'proposed',
    memoryType: input.memoryType,
    sourceArtifactId: input.sourceArtifactId,
    evidenceBlockIds,
    priorArtifactId: priorArtifactId ?? null,
    memoryKey,
    quality,
  };
}

export async function proposeInferredMemory(input: Omit<Parameters<typeof recordExplicitMemory>[0], 'inference'> & {
  readonly extractionModel: string;
  readonly promptVersion: string;
  readonly confidence: 'low' | 'medium' | 'high';
}): Promise<ExplicitMemoryResult> {
  return recordExplicitMemory({
    ...input,
    inference: {
      model: input.extractionModel,
      promptVersion: input.promptVersion,
      confidence: input.confidence,
    },
  });
}

export async function reviewInferredMemory(input: {
  readonly database: DatabaseHandle;
  readonly blobStore: BlobStore;
  readonly artifactId: string;
  readonly decision: 'accept' | 'reject';
  readonly reason: string;
  readonly requester: RequesterVector;
  readonly actorPrincipal: string;
  readonly now: string;
}): Promise<{ readonly state: 'active' | 'rejected' }> {
  const now = instant(input.now, 'memory review time');
  const reason = reasonText(input.reason, 'memory review reason');
  if (input.requester.identity.principalId !== input.actorPrincipal
    || input.requester.identity.actingAgent !== null
    || !input.requester.allowedActions.includes('correct')) {
    throw new Error('A local human reviewer is required for inferred memory.');
  }
  const held = (await input.database.query<{
    state: MemoryState; source_artifact_id: string; evidence_block_ids: unknown;
    creator_principal: string; prior_artifact_id: string | null; change_reason: string | null;
    memory_key: string | null;
  }>(`SELECT state, source_artifact_id, evidence_block_ids, creator_principal,
        prior_artifact_id, change_reason, memory_key FROM canon.memory_record WHERE artifact_id = $1`,
  [input.artifactId])).rows[0];
  if (held?.state !== 'proposed') {
    throw new Error('The inferred memory is not available for review.');
  }
  const evidenceBlockIds = strings(held.evidence_block_ids);
  const source = await readArtifact({ database: input.database, blobStore: input.blobStore,
    artifactId: held.source_artifact_id, level: 4, requester: input.requester, evaluatedAt: now });
  const available = new Set(source?.evidence?.blocks.map((block) => block.blockId) ?? []);
  if (evidenceBlockIds.length === 0 || evidenceBlockIds.some((blockId) => !available.has(blockId))) {
    throw new Error('The inferred memory evidence is not available.');
  }
  const state = input.decision === 'accept' ? 'active' : 'rejected';
  await ledgerCheckedWrite(input.database, async () => input.database.transaction(async (transaction) => {
    // The ledger lock comes before the row lock, in the order of every
    // writer that appends first (slice X1).
    await lockTenantLedger(transaction);
    const locked = (await transaction.query<{ state: MemoryState }>(
      'SELECT state FROM canon.memory_record WHERE artifact_id = $1 FOR UPDATE', [input.artifactId],
    )).rows[0];
    if (locked?.state !== 'proposed') throw new Error('The inferred memory is not available for review.');
    // Issue #500: a key is one record for the tenant. Another writer can
    // activate the key after the proposal, so the accept reads it again here,
    // under the ledger lock, and supersedes only the prior the proposal named.
    if (state === 'active' && held.memory_key !== null) {
      const holder = (await transaction.query<{ artifact_id: string }>(
        `SELECT artifact_id FROM canon.memory_record
         WHERE memory_key = $1 AND state = 'active'`, [held.memory_key],
      )).rows[0];
      if (holder !== undefined && holder.artifact_id !== held.prior_artifact_id) {
        throw new Error('The memory key holds another active record.');
      }
    }
    const event = await appendEvent(transaction, {
      type: 'inferred_memory_reviewed', payload: {
        artifact_id: input.artifactId, decision: input.decision, prior_artifact_id: held.prior_artifact_id,
      },
      recordedAt: now, validFrom: now, actorPrincipal: input.actorPrincipal,
      actorAgent: null, policyEpoch: await currentPolicyEpoch(transaction),
    });
    if (state === 'active' && held.prior_artifact_id !== null) {
      const prior = (await transaction.query<{
        state: MemoryState; creator_principal: string; deleted_seq: string | null; memory_key: string | null;
      }>(
        `SELECT memory.state, memory.creator_principal, artifact.deleted_seq, memory.memory_key
         FROM canon.memory_record memory
         JOIN canon.artifact artifact ON artifact.artifact_id = memory.artifact_id
         WHERE memory.artifact_id = $1 FOR UPDATE OF memory`,
        [held.prior_artifact_id],
      )).rows[0];
      // A correction stays under the key of its prior, as in captureArtifacts
      // (issue #307): the accept supersedes the prior without that path.
      if (prior?.state !== 'active' || prior.deleted_seq !== null
        || prior.creator_principal !== held.creator_principal
        || (prior.memory_key !== null && prior.memory_key !== held.memory_key)) {
        throw new Error('The prior memory is not available for inferred correction.');
      }
      await transaction.query(
        `UPDATE canon.memory_record SET state = 'superseded'
         WHERE artifact_id = $1 AND state = 'active'`, [held.prior_artifact_id],
      );
      await transaction.query(
        `INSERT INTO canon.memory_state_history(artifact_id, state, event_seq, reason)
         VALUES ($1, 'superseded', $2, $3)`,
        [held.prior_artifact_id, event.sequence, held.change_reason ?? reason],
      );
    }
    await transaction.query(
      `UPDATE canon.memory_record SET state = $2 WHERE artifact_id = $1 AND state = 'proposed'`,
      [input.artifactId, state],
    );
    await transaction.query(
      `INSERT INTO canon.memory_state_history(artifact_id, state, event_seq, reason)
       VALUES ($1, $2, $3, $4)`, [input.artifactId, state, event.sequence, reason],
    );
  }));
  if (!await verifyLedgerAfterWrite(input.database)) {
    throw new Error('The event ledger verification failed after inferred memory review.');
  }
  requireProjectionUpdated(await updateProjection({ database: input.database, actorPrincipal: input.actorPrincipal, now }));
  return { state };
}

// The same refusal as any other write this requester cannot make. Naming
// the prior would tell them a key they cannot read is occupied, while a
// read of that key answers as though it is free (2026-09-12).
async function requireReadableMemory(
  input: { readonly database: DatabaseHandle; readonly blobStore: BlobStore; readonly requester: RequesterVector },
  artifactId: string,
  now: string,
): Promise<{ readonly title: string }> {
  const prior = await readArtifact({
    database: input.database, blobStore: input.blobStore, artifactId, level: 0,
    requester: input.requester, evaluatedAt: now, memoryStates: MEMORY_STATES,
  });
  if (prior === null) throw new Error('The requester cannot write this memory.');
  return { title: prior.identity.title };
}

export async function recordInteractionMemory(input: {
  readonly database: DatabaseHandle;
  readonly blobStore: BlobStore;
  readonly requester: RequesterVector;
  readonly actorPrincipal: string;
  readonly actorAgent: string | null;
  readonly interactionId: string;
  readonly memoryType: MemoryType;
  readonly text: string;
  readonly title?: string;
  readonly collectionIds?: readonly string[];
  readonly accessSegmentIds?: readonly string[];
  // Whether the writer named an audience, as opposed to taking the default for
  // the key family. A correction that names none inherits the prior record's
  // audience (2026-09-12), so one person cannot silently narrow another's.
  readonly audienceNamed?: boolean;
  // Whether `accessSegmentIds` may carry a restricted record: the caller
  // resolves it, because only it knows the organization nodes. Absent is no.
  readonly audienceTakesRestricted?: boolean;
  // False leaves the search and context projections for a later update, and
  // skips the ledger verification with them (Move 133): a batch updates them
  // once at the end, from every event of its entries, instead of once per
  // entry (slice W4a). The same option, and the same catch-up through
  // `index rebuild`, already exist for a project revision.
  readonly rebuildProjection?: boolean;
  readonly memoryKey?: string;
  readonly priorArtifactId?: string;
  readonly changeReason?: string;
  readonly observedAt?: string;
  // The writer may raise the sensitivity level above the default (Move 69).
  readonly classification?: Classification;
  readonly now: string;
}): Promise<InteractionMemoryResult> {
  if (!MEMORY_TYPES.includes(input.memoryType)) throw new Error('The memory type is not valid.');
  if (input.requester.identity.principalId !== input.actorPrincipal
    || input.requester.identity.actingAgent !== input.actorAgent) {
    throw new Error('The memory creator does not match the requester.');
  }
  // A requester that holds neither write action reads no key (F-1): the
  // key lookups and their errors below would tell it a key exists.
  if (!input.requester.allowedActions.includes('add') && !input.requester.allowedActions.includes('correct')) {
    throw new Error('The requester cannot write this memory.');
  }
  const memoryKey = writableMemoryKey(input.memoryKey);
  const interactionId = safeText(input.interactionId, 'interaction identifier', 160);
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/u.test(interactionId)) {
    throw new Error('The interaction identifier is not valid.');
  }
  const now = instant(input.now, 'memory extraction time');
  const observedAt = instant(input.observedAt ?? now, 'memory observation time');
  const text = safeText(input.text, 'memory text', 20_000);
  if (credentialCandidateCount(text) > 0) {
    throw new Error('The memory text contains a credential candidate.');
  }
  const keyedActive = memoryKey === null ? undefined : (await input.database.query<{
    artifact_id: string; body: string; title: string; memory_type: string; source_artifact_id: string; evidence_block_ids: unknown;
  }>(
    `SELECT memory.artifact_id, document.body, document.title, memory.memory_type,
       memory.source_artifact_id, memory.evidence_block_ids
     FROM canon.memory_record memory
     JOIN canon.document_version document ON document.artifact_id = memory.artifact_id
     WHERE memory.memory_key = $1 AND memory.state = 'active'
       AND ${notDeleted('memory.artifact_id')}
     ORDER BY memory.created_seq DESC LIMIT 1`,
    [memoryKey],
  )).rows[0];
  const keyedPrior = keyedActive?.artifact_id;
  // Authorize the read of the keyed record before any answer that names it
  // (see recordExplicitMemory).
  if (keyedPrior !== undefined) await requireReadableMemory(input, keyedPrior, now);
  if (keyedPrior !== undefined && input.priorArtifactId !== undefined && keyedPrior !== input.priorArtifactId) {
    throw new Error('The memory key and prior memory do not identify the same memory.');
  }
  // A correction whose statement equals the active revision under the key
  // changes no knowledge, so it opens no revision (2026-09-22: 27 of the 71
  // revisions on the dev store were such rewrites, and a judgment model was
  // not needed to see it). The write reports the record that already holds
  // the statement.
  // A correction that names a new title is a change too (2026-09-23: a title
  // carrying a stray tag could not be fixed, because the no-op ignored it).
  // A correction that names no title keeps the one the record has.
  const sameTitle = input.title === undefined
    || keyedActive?.title === safeText(input.title, 'memory title', 200);
  if (keyedActive !== undefined && keyedActive.body === text && keyedActive.memory_type === input.memoryType && sameTitle) {
    if (!input.requester.allowedActions.includes('correct')) throw new Error('The requester cannot write this memory.');
    // The answer names the record and confirms its statement (#804).
    await requireReadableMemory(input, keyedActive.artifact_id, now);
    return {
      artifactId: keyedActive.artifact_id, state: 'active', memoryType: input.memoryType,
      sourceArtifactId: keyedActive.source_artifact_id,
      evidenceBlockIds: strings(keyedActive.evidence_block_ids),
      priorArtifactId: null, memoryKey,
      quality: assessMemoryQuality({ text, title: keyedActive.title }),
      interactionEvidenceArtifactId: keyedActive.source_artifact_id, interactionId,
      projectionState: 'ok', outcome: 'existing',
    };
  }
  // The interaction identifier names one statement slot. A repeated write of
  // the same statement is a retry and stores nothing; a different statement
  // under the same identifier revises the earlier memory.
  const sameInteraction = (await input.database.query<{
    artifact_id: string; body: string; memory_type: string; source_artifact_id: string;
    evidence_block_ids: unknown; memory_key: string | null;
  }>(
    `SELECT memory.artifact_id, document.body, memory.memory_type, memory.source_artifact_id,
       memory.evidence_block_ids, memory.memory_key
     FROM canon.memory_record memory
     JOIN canon.artifact evidence ON evidence.artifact_id = memory.source_artifact_id
     JOIN canon.document_version document ON document.artifact_id = memory.artifact_id
     WHERE memory.creator_principal = $1 AND memory.state = 'active'
       AND ${notDeleted('memory.artifact_id')}
       AND evidence.native_metadata ->> 'content_kind' = 'interaction_evidence'
       AND evidence.native_metadata ->> 'interaction_id' = $2
     ORDER BY memory.created_seq DESC LIMIT 1`,
    [input.actorPrincipal, interactionId],
  )).rows[0];
  const namedTitle = input.title === undefined ? undefined : safeText(input.title, 'memory title', 200);
  if (sameInteraction !== undefined && sameInteraction.body === text
    && sameInteraction.memory_type === input.memoryType
    && input.changeReason === undefined && input.priorArtifactId === undefined
    && (memoryKey === null || memoryKey === sameInteraction.memory_key)) {
    if (!input.requester.allowedActions.includes('add')) throw new Error('The requester cannot write this memory.');
    // A grant of the same principal with a lower clearance reads nothing here (#804).
    await requireReadableMemory(input, sameInteraction.artifact_id, now);
    return {
      artifactId: sameInteraction.artifact_id, state: 'active', memoryType: input.memoryType,
      sourceArtifactId: sameInteraction.source_artifact_id,
      evidenceBlockIds: strings(sameInteraction.evidence_block_ids),
      priorArtifactId: null, memoryKey: sameInteraction.memory_key,
      quality: assessMemoryQuality({ text, title: namedTitle ?? genericTitle(input.memoryType) }),
      interactionEvidenceArtifactId: sameInteraction.source_artifact_id, interactionId,
      projectionState: 'ok', outcome: 'existing',
    };
  }
  if (sameInteraction !== undefined && keyedPrior !== undefined && sameInteraction.artifact_id !== keyedPrior) {
    throw new Error('The memory key and prior memory do not identify the same memory.');
  }
  const revisedPrior = sameInteraction === undefined || input.priorArtifactId !== undefined || keyedPrior !== undefined
    ? undefined : sameInteraction.artifact_id;
  const priorArtifactId = input.priorArtifactId ?? keyedPrior ?? revisedPrior;
  // A revision of the slot stays under the key of the memory it revises when
  // the writer names none: a memory key names one record (issue #307).
  const recordKey = memoryKey ?? (revisedPrior === undefined ? null : sameInteraction?.memory_key ?? null);
  // The taxonomy command always names its key, so an inherited taxonomy key
  // is a public write that the key check upstream never saw (#22).
  if (memoryKey === null && recordKey === ORG_TAXONOMY_MEMORY_KEY) {
    throw new Error('The organization taxonomy is written only by the taxonomy command.');
  }
  const action = priorArtifactId === undefined ? 'add' : 'correct';
  if (!input.requester.allowedActions.includes(action)) throw new Error('The requester cannot write this memory.');
  const changeReason = priorArtifactId === undefined
    ? null : reasonText(input.changeReason ?? (revisedPrior === undefined
      ? 'The stable memory key received a new statement.'
      : 'The statement under this interaction identifier was revised.'), 'memory change reason');
  if (priorArtifactId !== undefined && !/^art_[0-9a-f]{64}$/u.test(priorArtifactId)) {
    throw new Error('The prior memory artifact identifier is not valid.');
  }
  const prior = priorArtifactId === undefined ? null : await requireReadableMemory(input, priorArtifactId, now);
  const collectionIds = [...new Set(input.collectionIds ?? [])].sort();
  // A correction keeps the audience of the record it corrects unless the
  // writer names one (2026-09-12). A memory takes its access scope from the
  // artifact its statement was captured as, so the audience to inherit is that
  // artifact's, not the memory row's, which carries no segments of its own.
  //
  // Without this, a second person correcting a memory the tenant shares gave
  // the new statement their own default audience, and the first writer could
  // no longer read their own key. Nothing told either of them.
  //
  // The prior's audience comes from every place the projection reads one, and
  // a correction that names none never takes the key's default (#803). A
  // prior with no audience a write can name is refused: the default for a
  // learning/ key is the tenant, so the fallback widened a private vault note.
  const inherits = priorArtifactId !== undefined && input.audienceNamed !== true;
  const inherited = inherits ? await memoryAudience(input.database, priorArtifactId) : [];
  if (inherits && inherited.length === 0) throw new Error('The memory audience is not available.');
  const accessSegmentIds = [...new Set(
    inherits ? inherited : (input.accessSegmentIds ?? []),
  )].sort();
  if (!input.requester.authorizedScope.includes('*')
    && accessSegmentIds.some((id) => !input.requester.authorizedScope.includes(id))) {
    throw new Error('The memory access scope is not available.');
  }
  const title = memoryTitle({
    named: namedTitle, memoryType: input.memoryType, text,
    prior: prior === null || priorArtifactId === undefined ? null : {
      title: prior.title,
      readersHoldPrior: inherits || (namedTitle === undefined && readersHoldPrior(
        await memoryAudience(input.database, priorArtifactId), accessSegmentIds, input.actorPrincipal,
      )),
    },
  });
  const quality = assessMemoryQuality({
    text, title,
    activeMemories: await recentActiveMemories(input.database, input.actorPrincipal, priorArtifactId ?? null),
  });
  const memoryTenant = await sessionTenant(input.database);
  const memorySource = registerMemorySource(input.actorPrincipal, memoryTenant);

  const evidenceCanonical = {
    format: 'akh-interaction-evidence-v1', interactionId, text,
    actorPrincipal: input.actorPrincipal, actorAgent: input.actorAgent, observedAt,
  };
  const evidenceBytes = new TextEncoder().encode(JSON.stringify(evidenceCanonical));
  const evidenceDedupe = {
    normalizedText: `interaction-evidence:${interactionId}\n${text}`,
    authorId: input.actorPrincipal,
    createdAt: observedAt,
  };
  const evidenceIdentity = deriveArtifactIdentity({
    blobSha256: sha256Hex(evidenceBytes), bytes: evidenceBytes.byteLength, dedupe: evidenceDedupe,
    // The capture path derives identity v2 from the session tenant; this
    // precomputed evidence id must agree with it.
    tenantId: memoryTenant,
  });
  // One native item for each distinct evidence artifact: the native id and
  // the artifact identity derive from the same bytes, so a revised statement
  // or a re-recorded statement is new evidence, never an identity conflict
  // on an earlier item. The interaction identifier stays in the metadata.
  const evidenceNativeId = `int_${sha256Hex(evidenceBytes).slice(0, 40)}`;
  const evidenceDocument = normalizeDocument({
    artifactId: evidenceIdentity.artifactId, title: `Interaction ${interactionId}`,
    body: text, sourceUrl: `akh://interactions/${encodeURIComponent(interactionId)}`,
    authorId: input.actorPrincipal, authorName: null, createdAt: observedAt,
    language: 'en', links: [],
  });
  const evidenceBlockIds = evidenceBlocksForDocument(evidenceDocument).map((block) => block.blockId);
  if (evidenceBlockIds.length === 0 || evidenceBlockIds.length > 100) {
    throw new Error('The interaction evidence does not have a valid block count.');
  }

  const memoryCanonical = {
    format: 'akh-explicit-memory-v1', memoryType: input.memoryType, text,
    sourceArtifactId: evidenceIdentity.artifactId, evidenceBlockIds,
    observedAt, validFrom: observedAt, validUntil: null,
    priorArtifactId: priorArtifactId ?? null, changeReason,
    ...(recordKey === null ? {} : { memoryKey: recordKey }),
  };
  const memoryBytes = new TextEncoder().encode(JSON.stringify(memoryCanonical));
  const memoryNativeId = `mem_${sha256Hex(memoryBytes).slice(0, 40)}`;
  // The floor comes from code: the writer's request can only raise it, and
  // the statement and its memory carry the same level. A correction keeps at
  // least the label of the record it corrects, or a writer who names no level
  // would lower the key for every later reader.
  const floor = floorLabel({
    sourceLabels: await storedLabels(input.database, [priorArtifactId]),
    ...(input.classification === undefined ? {} : { requested: input.classification }),
  });
  // Restricted stays human-only: never the tenant or an organization node.
  // The caller checks the audience it resolved. A correction that keeps the
  // prior's audience is checked here, because only this code reads that
  // audience. The caller's flag describes the key default, not that audience.
  if (floor.classification === 'restricted'
    && (inherits
      ? await audienceReachesTenantOrOrgNode(input.database, inherited)
      : input.audienceTakesRestricted !== true)) {
    throw new Error('The memory audience is not available.');
  }
  const label = floor.classification === DEFAULT_LABEL ? {} : { label: floor };
  // Design LC, slice LC5: on a hosted runtime each transaction of the write
  // checks the ledger before its commit, so a doubted chain stores nothing.
  const outcomes = await ledgerCheckedWrite(input.database, async () => {
    const memoryConnection = await registerSourceConnection({
      database: input.database, source: memorySource,
      legacySource: registerMemorySource(input.actorPrincipal),
      actorPrincipal: input.actorPrincipal, now,
    });
    await authorizeSourceConnection({
      database: input.database, connectionId: memoryConnection.connectionId,
      actorPrincipal: input.actorPrincipal, now,
    });
    return captureArtifacts({
      database: input.database, blobStore: input.blobStore,
      connectionId: memoryConnection.connectionId, actorPrincipal: input.actorPrincipal,
      actorAgent: input.actorAgent, now,
      artifacts: [{
        nativeId: evidenceNativeId, bytes: evidenceBytes, body: text, dedupe: evidenceDedupe,
        nativeMetadata: { source: 'memory', content_kind: 'interaction_evidence', interaction_id: interactionId },
        documentInput: evidenceDocument, role: 'captured', relations: [], nativeSensitive: false,
        contentType: 'application/vnd.akh.interaction-evidence+json; charset=utf-8',
        maximumBytes: 256 * 1_024, collectionIds, accessSegmentIds,
        securityDisposition: 'reject', ...label,
      }, {
        nativeId: memoryNativeId, bytes: memoryBytes, body: text,
        dedupe: memoryDedupe({
          text, memoryKey: recordKey, sourceArtifactId: evidenceIdentity.artifactId,
          priorArtifactId: priorArtifactId ?? null, authorId: input.actorPrincipal, createdAt: observedAt,
        }),
        nativeMetadata: { source: 'memory', content_kind: 'agent_memory', memory_type: input.memoryType },
        documentInput: {
          title, body: text, sourceUrl: `akh://memories/${memoryNativeId}`,
          authorId: input.actorPrincipal, authorName: null, createdAt: observedAt,
          language: 'en', links: [],
        },
        role: 'captured', relations: [], nativeSensitive: false,
        contentType: 'application/vnd.akh.memory+json; charset=utf-8',
        parentArtifactId: evidenceIdentity.artifactId, maximumBytes: 256 * 1_024,
        securityDisposition: 'reject', ...label,
        memoryRecord: {
          memoryKey: recordKey,
          memoryType: input.memoryType, sourceArtifactId: evidenceIdentity.artifactId,
          evidenceBlockIds, creatorPrincipal: input.actorPrincipal, observedAt,
          validFrom: observedAt, validUntil: null,
          priorArtifactId: priorArtifactId ?? null, changeReason,
        },
      }],
    });
  });
  const evidenceOutcome = outcomes[0];
  const memoryOutcome = outcomes[1];
  if (evidenceOutcome?.artifactId !== evidenceIdentity.artifactId
    || memoryOutcome?.artifactId === null || memoryOutcome?.artifactId === undefined
    || memoryOutcome.outcome === 'identity_conflict') {
    throw new Error('The interaction memory capture produced no usable artifact.');
  }
  // The memory committed above. A post-commit failure must not report the
  // store as failed: the caller would retry a write that already exists.
  let projectionState: 'ok' | 'degraded' | 'deferred' = 'ok';
  try {
    if (input.rebuildProjection === false) {
      // Deferred on purpose. The caller rebuilds once when it is done, so
      // nothing here reads as a failure and no notice is attached.
      projectionState = 'deferred';
    } else {
      if (!await verifyLedgerAfterWrite(input.database)) {
        throw new Error('The event ledger verification failed after memory capture.');
      }
      // The update of the written artifacts, or the full rebuild after it
      // when the update cannot be made (slice W4a).
      requireProjectionUpdated(await updateProjection({
        database: input.database, actorPrincipal: input.actorPrincipal, now,
      }));
    }
  } catch (error) {
    projectionState = 'degraded';
    process.stderr.write(`Mana memory post-commit step degraded: ${
      error instanceof Error ? error.message : String(error)}\n`);
  }
  return {
    artifactId: memoryOutcome.artifactId,
    state: memoryOutcome.outcome === 'quarantined' ? 'quarantined' : 'active',
    memoryType: input.memoryType, sourceArtifactId: evidenceIdentity.artifactId,
    evidenceBlockIds, priorArtifactId: priorArtifactId ?? null,
    memoryKey: recordKey, quality,
    interactionEvidenceArtifactId: evidenceIdentity.artifactId, interactionId,
    projectionState,
    ...(projectionState === 'degraded' ? { notice: degradedWriteNotice({ memoryKey: recordKey, artifactId: memoryOutcome.artifactId }) } : {}),
    outcome: priorArtifactId === undefined ? 'created' : 'corrected',
  };
}
