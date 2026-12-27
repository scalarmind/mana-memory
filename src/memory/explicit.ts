import type { DatabaseClient, DatabaseHandle } from '../storage/database.ts';
import { privateSegmentId, tenantSegmentId } from '../authorization/access-segments.ts';
import { isOrgAdmin } from '../authorization/admin.ts';
import { tenantIsAlone } from '../account/alone.ts';
import { audienceChange, type AudienceChange, readersInWords, takesReadersAway } from '../authorization/audience.ts';
import { learningFormHints } from './learning-form.ts';
import { readTeamNames } from './team-names.ts';
import { DEFAULT_LABEL, floorLabel, labelRank, readableAtWrite } from '../authorization/labels.ts';
import { WILDCARD_SCOPE } from '../authorization/predicate.ts';
import type { Classification } from '../authorization/vocabulary.ts';
import type { RequesterVector } from '../authorization/types.ts';
import { deriveArtifactIdentity, sha256Hex } from '../knowledge/artifact-identity.ts';
import { evidenceBlocksForDocument, firstLineTitle, normalizeDocument } from '../knowledge/document.ts';
import { captureArtifacts, MemoryKeyRace, SkillKeyRace } from '../ingestion/capture.ts';
import { cleanTitle, credentialCandidateCount, keptTitle, MEMORY_CREDENTIAL_REFUSAL, shownTitle, uncontainedHighEntropyTokenCount, WITHHELD_TITLE } from '../security/content-checks.ts';
import { readableArtifactIds, readArtifact } from '../search/read.ts';
import { resolveCollectionScope } from '../knowledge/collections.ts';
import { reviewSignals, type ReviewSignal } from './queue.ts';
import { isStandingRecordKey } from './standing-instructions.ts';
import { refuseMemoryPastPlan } from '../account/plan.ts';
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
import { mintedGrantEnded } from '../account/agent-tokens.ts';
import { authorizationFacts, currentPolicyEpoch } from '../authorization/evaluation.ts';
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

// Issue #982 (owner, option a, 2026-12-19): the refusal of a standing record
// write by a grant with no admin action. It tells the agent what to do, and it
// fits the reason of a batch entry (BATCH_REASON_MAXIMUM).
export const STANDING_WRITE_MESSAGE =
  'Only an admin changes config/, highlight/ or learning/glossary for the organization: store a private or team record under note/, or ask an admin.';

// The same rule for a record that is bound to a source (2026-12-24).
export const STANDING_SOURCE_MESSAGE =
  'Only an admin binds a config/, highlight/ or learning/glossary record to a source: store it as a private or team statement, or ask an admin.';

// Issue #1470: a repeat of a readable record under another audience, by a
// grant with no correct action. It fits the reason of a batch entry too.
export const AUDIENCE_CHANGE_MESSAGE =
  'Only an admin changes who reads this record; its readers stay. To open it to more people, use a new key. To take back your own record, dismiss it.';

// Issue #1482: a private note under a key of the organization hid its record
// from everybody else. The way to do it on purpose is a write that changes the
// readers alone. Said only after the read of the record is authorized.
export const NARROWING_MESSAGE =
  'Others read the record of this key and would lose it. Store your own note under another key. To hide the record, first store its same text with this audience.';

// The refusal of a new text that takes a record away from its readers (#1482),
// for the writer who may take that record back. It starts as the other one
// does, which the skills of Mana quote, and it fits the reason of a batch entry.
export const NARROWING_OWN_MESSAGE =
  'Others read the record of this key and would lose it. Store your own note under another key. The record is yours: to take it back, dismiss it.';

export const DAY_REFUSAL = 'The day must be a day of the calendar, such as 2026-12-26.';

// A memory has no readers of its own: it reads the audience of its statement.
// So a record that cites one inherits nothing, and its writer could not open it.
// Only the person of a local store, who reads everything, can cite one. Said only after the read of the source is authorized.
export const NO_READER_MESSAGE =
  'You could not read this memory back: its source has no readers to give it. Cite the original source and not a memory, or store the statement with mana_remember_interaction.';

// The same refusal names the record, so that the hosted service can name the
// take-back to the person who may do it (NARROWING_OWN_MESSAGE, take-back.ts).
export class NarrowingRefusal extends Error {
  override readonly name = 'NarrowingRefusal';
  readonly priorArtifactId: string;
  constructor(priorArtifactId: string) {
    super(NARROWING_MESSAGE);
    this.priorArtifactId = priorArtifactId;
  }
}

// 2026-12-25: a member was told only that they "cannot write this memory", also
// for their own private note. Said only after the read of the record under the
// key is authorized, so it tells nothing about a key that they cannot read. It
// starts with the general refusal, which the skills of Mana quote.
export const RECORD_CHANGE_MESSAGE =
  'The requester cannot write this memory. You change only your own statement, for the same readers and level, and no setting. Else ask an admin.';

// A member who learns that a fact changed cannot revise the record of a
// colleague. In a test of 26 December 2026, 9 of 36 facts that another team
// needed were lost at that refusal: the agent stored them privately or not at
// all. So the refusal names the step that works. Said only for a record that
// the whole organization reads, and not to a writer who names other readers,
// so that no fact of a team or of one person spreads by it.
export const COLLEAGUE_RECORD_MESSAGE =
  'The requester cannot write this memory. A colleague wrote it: store what changed now, as a new learning/ record that cites this one as [[key]].';

// The same key can come twice for two subjects, and the skills of Mana send no
// changeReason with a new record. So a member's change says that it is one.
// In that test 25 of 25 changes did.
export const OWN_RECORD_MESSAGE =
  'The requester cannot write this memory. Your own record holds this key: to change it, send a changeReason. For another subject, take another key.';

export class StandingWriteRefusal extends Error {
  override readonly name = 'StandingWriteRefusal';
  constructor(message: string = STANDING_WRITE_MESSAGE) {
    super(message);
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
  // interaction identifier or memory key, for the readers it already has:
  // nothing new is stored, and the caller can tell the user the memory is
  // recorded. 'corrected' reports a new revision, also when only the named
  // audience differs (#1470).
  readonly outcome: 'created' | 'corrected' | 'existing';
  // Present when a correction named another audience than its prior has.
  readonly audienceChange?: AudienceChange;
  // 'degraded' marks a post-commit failure (ledger verification or search
  // projection rebuild) after the memory committed. The memory is stored;
  // the derived view repairs on the next rebuild.
  // `deferred` means the caller asked to rebuild later and will; `degraded`
  // means a rebuild was tried and failed. A reader must not confuse the two.
  readonly projectionState: 'ok' | 'degraded' | 'deferred';
  // Present when degraded (weekend C8): what no read returns until the
  // repair, and the repair command, so the writer is not left to guess.
  readonly notice?: string;
  // Who reads the record now, in the words that an agent tells a person.
  readonly readers: string;
  // What the form of a learning lacks (learning-form.ts). The record is stored.
  readonly hints?: readonly string[];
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
  stored_at?: Date | string;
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
       memory.created_seq,
       (SELECT event.recorded_at FROM canon.event event WHERE event.seq = memory.created_seq) AS stored_at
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
export function memoryPreview(body: string): string {
  const text = body.replace(/\s+/gu, ' ').trim();
  return text.length <= 480 ? text : `${text.slice(0, 477).trimEnd()}…`;
}

export type AlsoRead = (transaction: DatabaseClient, artifactIds: readonly string[]) => Promise<void>;

// The views of one list, in its order. One candidate query authorizes them
// all, and one more reads the canonical title and body of the admitted ones, so
// a list costs the same few statements for one memory or a hundred. A memory
// the requester may not read is absent.
async function authorizedMemoryViews(input: {
  readonly database: DatabaseHandle; readonly rows: readonly MemoryRow[];
  readonly requester: RequesterVector; readonly now: string;
  readonly collectionIds?: readonly string[];
  // Runs in the transaction that reads the texts, for the memories that this
  // requester may read, so what an answer adds to them opens no other one.
  readonly alsoRead?: AlsoRead;
}): Promise<readonly { readonly view: ExplicitMemoryView; readonly text: string }[]> {
  const readable = [...await readableArtifactIds({
    database: input.database, artifactIds: input.rows.map((row) => row.artifact_id),
    requester: input.requester, evaluatedAt: input.now,
    // The listing, the review queue and the explanation read a memory in
    // each state, and decide the state and window themselves. The read holds
    // a superseded version to the authorization of its current head (#1425).
    memoryStates: MEMORY_STATES,
  })];
  if (readable.length === 0) return [];
  const readTexts = async (database: DatabaseClient) => database.query<{ artifact_id: string; title: string; body: string }>(
    'SELECT artifact_id, title, body FROM canon.document_version WHERE artifact_id = ANY($1::text[])', [readable]);
  const { alsoRead } = input;
  const found = alsoRead === undefined ? await readTexts(input.database) : await input.database.transaction(async (transaction) => {
    const held = await readTexts(transaction);
    await alsoRead(transaction, readable);
    return held;
  });
  const texts = new Map(found.rows.map((row) => [row.artifact_id, row]));
  const members = input.collectionIds === undefined ? null : new Set((await input.database.query<{ artifact_id: string }>(
    `SELECT artifact_id FROM canon.collection_membership
     WHERE artifact_id = ANY($1::text[]) AND removed_seq IS NULL AND collection_id = ANY($2::text[])`,
    [readable, input.collectionIds],
  )).rows.map((row) => row.artifact_id));
  return input.rows.flatMap((row) => {
    const held = texts.get(row.artifact_id);
    if (held === undefined || (members !== null && !members.has(row.artifact_id))) return [];
    return [{ text: held.body, view: {
      artifactId: row.artifact_id, memoryType: row.memory_type, state: row.state,
      title: shownTitle(held.title), preview: memoryPreview(held.body),
      sourceArtifactId: row.source_artifact_id,
      evidenceBlockIds: strings(row.evidence_block_ids),
      creatorPrincipal: row.creator_principal,
      observedAt: storedInstant(row.observed_at), validFrom: storedInstant(row.valid_from),
      validUntil: row.valid_until === null ? null : storedInstant(row.valid_until),
      // The prior revision and the change reason are history: a requester
      // without the history action reads neither.
      priorArtifactId: holdsHistory(input.requester) ? row.prior_artifact_id : null,
      changeReason: holdsHistory(input.requester) ? row.change_reason : null,
      memoryKey: row.memory_key,
    } }];
  });
}

// The memories whose cited blocks are all present, as the explanation of one
// memory requires, in one statement.
async function withWholeEvidence(database: DatabaseHandle, views: readonly ExplicitMemoryView[]): Promise<ReadonlySet<string>> {
  if (views.length === 0) return new Set();
  const found = await database.query<{ artifact_id: string; block_id: string }>(
    `SELECT document.artifact_id, block.block_id FROM canon.evidence_block block
     JOIN canon.document_version document ON document.document_id = block.document_id
     WHERE document.artifact_id = ANY($1::text[]) AND block.block_id = ANY($2::text[])`,
    [views.map((view) => view.sourceArtifactId), views.flatMap((view) => view.evidenceBlockIds)],
  );
  const held = new Set(found.rows.map((row) => `${row.artifact_id} ${row.block_id}`));
  return new Set(views.filter((view) => view.evidenceBlockIds.every((id) => held.has(`${view.sourceArtifactId} ${id}`)))
    .map((view) => view.artifactId));
}

function holdsHistory(requester: RequesterVector): boolean {
  return requester.allowedActions.includes('history');
}

// Where a list goes on. A memory that the requester may not read answers as one
// that does not exist.
async function placeInList(input: {
  readonly database: DatabaseHandle; readonly blobStore: BlobStore;
  readonly requester: RequesterVector; readonly now: string; readonly artifactId: string;
}): Promise<{ readonly createdSeq: bigint; readonly artifactId: string }> {
  const { rows } = await input.database.query<{ created_seq: number | bigint }>(
    'SELECT created_seq FROM canon.memory_record WHERE artifact_id = $1', [input.artifactId],
  );
  const readable = await readArtifact({
    database: input.database, blobStore: input.blobStore, artifactId: input.artifactId, level: 0,
    requester: input.requester, evaluatedAt: input.now, memoryStates: MEMORY_STATES,
  });
  if (rows[0] === undefined || readable === null) throw new Error('The requested Mana knowledge is not available.');
  return { createdSeq: BigInt(rows[0].created_seq), artifactId: input.artifactId };
}

function inWindow(row: MemoryRow, now: string): boolean {
  return Date.parse(storedInstant(row.valid_from)) <= Date.parse(now)
    && (row.valid_until === null || Date.parse(storedInstant(row.valid_until)) > Date.parse(now));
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
  // The artifact id of a memory of an earlier page: the list goes on after it.
  readonly after?: string;
  // Only what was stored or corrected since this day (UTC). The list is in the
  // order of the ledger, so the first page that ends before the day is the last.
  readonly changedSince?: string;
  readonly alsoRead?: AlsoRead;
}): Promise<readonly ExplicitMemoryView[]> {
  const now = instant(input.now, 'memory list time');
  const since = input.changedSince === undefined ? null : Date.parse(`${input.changedSince}T00:00:00.000Z`);
  // Date.parse rolls 30 February over to March, and the list would leave out what lies between.
  if (since !== null && (!Number.isFinite(since) || !new Date(since).toISOString().startsWith(`${input.changedSince}T`))) throw new Error(DAY_REFUSAL);
  const old = (row: MemoryRow): boolean => since !== null
    && (row.stored_at === undefined || Date.parse(storedInstant(row.stored_at)) < since);
  const limit = input.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error('The memory list limit must be an integer from 1 through 100.');
  }
  const memoryKey = stableMemoryKey(input.memoryKey);
  const memoryKeyPrefix = stableMemoryKey(input.memoryKeyPrefix);
  const visible: ExplicitMemoryView[] = [];
  let after = input.after === undefined ? undefined
    : await placeInList({ database: input.database, blobStore: input.blobStore, requester: input.requester, now, artifactId: input.after });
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
    const open = rows.filter((row) => !old(row) && (row.state !== 'active' || inWindow(row, now)));
    // A chunk is what the list still needs, so a short list reads few bodies.
    // It is never under 25: a row the requester may not read costs no round.
    for (let start = 0; start < open.length;) {
      const chunk = open.slice(start, start + Math.max(25, limit - visible.length));
      start += chunk.length;
      visible.push(...(await authorizedMemoryViews({
        database: input.database, rows: chunk, requester: input.requester, now,
        ...(input.collectionIds === undefined ? {} : { collectionIds: input.collectionIds }),
        ...(input.alsoRead === undefined ? {} : { alsoRead: input.alsoRead }),
      })).map((item) => item.view));
      if (visible.length >= limit) return visible.slice(0, limit);
    }
    const last = rows.at(-1);
    if (last === undefined || rows.length < 100 || old(last)) return visible;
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
}): Promise<{
  readonly memories: readonly ExplicitMemoryView[]; readonly complete: boolean;
  // The body of each memory whose cited evidence is whole.
  readonly texts: ReadonlyMap<string, string>;
}> {
  const now = instant(input.now, 'memory report time');
  const memoryKey = stableMemoryKey(input.memoryKey);
  const memoryKeyPrefix = stableMemoryKey(input.memoryKeyPrefix);
  const visible: ExplicitMemoryView[] = [];
  const texts = new Map<string, string>();
  let after: { readonly createdSeq: bigint; readonly artifactId: string } | undefined;
  for (let page = 0; page < MEMORY_LIST_MAXIMUM_PAGES; page += 1) {
    const rows = await memoryRows({
      database: input.database, limit: 100, state: 'active',
      ...(memoryKey === null ? {} : { memoryKey }),
      ...(memoryKeyPrefix === null ? {} : { memoryKeyPrefix }),
      ...(after === undefined ? {} : { after }),
    });
    const items = await authorizedMemoryViews({
      database: input.database, rows: rows.filter((row) => inWindow(row, now)), requester: input.requester, now,
      ...(input.collectionIds === undefined ? {} : { collectionIds: input.collectionIds }),
    });
    const whole = await withWholeEvidence(input.database, items.map((item) => item.view));
    for (const { view, text } of items) {
      visible.push(view);
      if (whole.has(view.artifactId)) texts.set(view.artifactId, text);
    }
    const last = rows.at(-1);
    if (last === undefined || rows.length < 100) return { memories: visible, complete: true, texts };
    after = { createdSeq: BigInt(last.created_seq), artifactId: last.artifact_id };
  }
  return { memories: visible, complete: false, texts };
}

export async function explainExplicitMemory(input: {
  readonly database: DatabaseHandle; readonly blobStore: BlobStore;
  readonly artifactId: string; readonly requester: RequesterVector; readonly now: string;
  readonly alsoRead?: AlsoRead;
}): Promise<ExplicitMemoryExplanation | null> {
  const now = instant(input.now, 'memory read time');
  const row = (await input.database.query<MemoryRow>(
    `SELECT artifact_id, memory_type, state, source_artifact_id, evidence_block_ids,
       creator_principal, observed_at, valid_from, valid_until, prior_artifact_id, change_reason, memory_key,
       created_seq
     FROM canon.memory_record WHERE artifact_id = $1`, [input.artifactId],
  )).rows[0];
  if (row === undefined) return null;
  const item = (await authorizedMemoryViews({
    database: input.database, rows: [row], requester: input.requester, now,
    ...(input.alsoRead === undefined ? {} : { alsoRead: input.alsoRead }),
  }))[0];
  if (item === undefined) return null;
  const { view, text } = item;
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
  const history = !holdsHistory(input.requester) ? { rows: [] } : await input.database.query<{
    state: MemoryState; event_seq: number | bigint; recorded_at: Date | string; reason: string | null;
  }>(`SELECT history.state, history.event_seq, event.recorded_at, history.reason
      FROM canon.memory_state_history history
      JOIN canon.event event ON event.seq = history.event_seq
      WHERE history.artifact_id = $1 ORDER BY history.event_seq`, [input.artifactId]);
  return {
    ...view, text,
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
export const NOT_DISMISSIBLE =
  'The memory is not available for dismissal. You take back only your own record that no colleague corrected and that cites no source; else ask an admin.';

// Issue #1287 (owner, 2026-12-22): a person closes a memory without the
// correct action when they wrote it and nobody else can read it. The rule
// holds for each version of the record, so nobody closes the work of another
// person by a correction of it. It reads the author, the audience and the
// state in the transaction of the write, under the ledger lock that a change
// of the audience takes too. A key of a standing record keeps the correct
// action, also when its writer stored it private; another learning/ key does
// not (2026-12-25). A version whose audience is not known refuses. A
// record that other people read goes through take-back.ts.
export async function requireOwnPrivateMemory(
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
      && (version.memory_key === null || !isStandingRecordKey(version.memory_key));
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
    // A dismissal retires the record for every reader (issue #982).
    await requireStandingWriter(transaction, { requester: input.requester, priorArtifactId: input.artifactId });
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
    memoryKey: row.memory_key, title: shownTitle(document.title), preview: memoryPreview(document.body), now,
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
export async function memoryAudience(database: DatabaseClient, memoryArtifactId: string): Promise<readonly string[]> {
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

// Issue #982 (inject kit F1): a standing record goes whole into the
// instructions of every agent that it reaches. When it reaches the tenant or
// an organization node, only a grant with the admin action writes, corrects,
// accepts or dismisses it (owner, option a, 2026-12-19); a private and a team
// record stay open. An audience with no segment fails closed.
//
// A correction replaces the prior for every reader of the prior, so the
// audience of the prior counts too, whatever audience the new version names
// (security review of #1088). Call this after the authorized read of the
// prior: the refusal tells that the prior is a standing record.
//
// A record that is bound to a source has no readers of its own: it is read by
// the readers that the source has at that moment. An admin who later shares an
// import would publish the record to every agent without knowing it. So only an
// admin binds a standing record to a source, whatever its readers are today
// (2026-12-24). A statement keeps the audience that its writer names.
const FOLLOWS_SOURCE = 'source';

async function requireStandingWriter(database: DatabaseClient, input: {
  readonly requester: RequesterVector;
  readonly priorArtifactId: string | undefined;
  readonly next?: { readonly memoryKey: string | null; readonly audience: readonly string[] | typeof FOLLOWS_SOURCE };
}): Promise<void> {
  if (isOrgAdmin(input.requester)) return;
  const refuse = async (memoryKey: string | null, audience: () => Promise<readonly string[]>): Promise<void> => {
    if (memoryKey === null || !isStandingRecordKey(memoryKey)) return;
    const segmentIds = await audience();
    if (segmentIds.length === 0 || await audienceReachesTenantOrOrgNode(database, segmentIds)) throw new StandingWriteRefusal();
  };
  const { priorArtifactId, next } = input;
  let priorKey: string | null = null;
  if (priorArtifactId !== undefined) {
    priorKey = (await database.query<{ memory_key: string | null }>(
      'SELECT memory_key FROM canon.memory_record WHERE artifact_id = $1', [priorArtifactId],
    )).rows[0]?.memory_key ?? null;
    await refuse(priorKey, async () => memoryAudience(database, priorArtifactId));
  }
  if (next === undefined) return;
  // A correction that names no key stays under the key of its prior.
  const memoryKey = next.memoryKey ?? priorKey;
  const { audience } = next;
  if (audience !== FOLLOWS_SOURCE) {
    await refuse(memoryKey, async () => audience);
  } else if (memoryKey !== null && isStandingRecordKey(memoryKey)) {
    throw new StandingWriteRefusal(STANDING_SOURCE_MESSAGE);
  }
}

// Whether this requester may correct a record that they read. The write decides
// again.
export async function mayCorrect(database: DatabaseClient, input: {
  readonly requester: RequesterVector; readonly artifactId: string;
}): Promise<boolean> {
  if (!input.requester.allowedActions.includes('correct')) return false;
  try {
    await requireStandingWriter(database, { requester: input.requester, priorArtifactId: input.artifactId });
    return true;
  } catch (error) {
    if (error instanceof StandingWriteRefusal) return false;
    throw error;
  }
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

// Whether the requester reads what only the connection of an artifact opens.
async function holdsConnectionOf(database: DatabaseHandle, artifactId: string, requester: RequesterVector): Promise<boolean> {
  if (requester.authorizedScope.includes(WILDCARD_SCOPE)) return true;
  const row = (await database.query<{ connection_id: string }>('SELECT connection_id FROM canon.artifact WHERE artifact_id = $1', [artifactId])).rows[0];
  return row !== undefined && requester.authorizedScope.includes(row.connection_id);
}

// The stored labels of the given artifacts. An artifact with no label row
// holds the default, so it adds nothing to a floor.
async function storedLabels(
  database: Pick<DatabaseHandle, 'query'>,
  artifactIds: readonly (string | undefined)[],
): Promise<readonly Classification[]> {
  const ids = artifactIds.filter((id): id is string => id !== undefined);
  if (ids.length === 0) return [];
  return (await database.query<{ classification: string }>(
    'SELECT classification FROM canon.artifact_label WHERE artifact_id = ANY($1::text[])', [ids],
  )).rows.map((row) => row.classification as Classification);
}

// Whether this person may revise the record without the correct action
// (2026-12-26): they wrote every version of it, each as a statement of their
// own, and it is no standing record (#982). An admin who corrected the record of
// a colleague, or closed it and stored another one under its key, has no right to
// it as a member (review of #1553). So one version of anybody else is enough to
// refuse, also a closed or an erased one, and one that cannot be read. A record
// that is bound to a source or was accepted from a proposal follows that source
// and its review, and an import names its importer and not its author: an admin
// changes those. The caller holds the rest: an authorized read of the record, the
// same readers, no higher level.
export async function mayReviseOwn(database: DatabaseClient, input: { readonly requester: RequesterVector; readonly artifactId: string }): Promise<boolean> {
  if (!input.requester.allowedActions.includes('add')) return false;
  const versions = (await database.query<{ memory_key: string | null; own: boolean | null }>(
    `WITH RECURSIVE head AS (
       SELECT artifact_id, memory_key FROM canon.memory_record WHERE artifact_id = $1 AND tenant_id = $3 AND state = 'active'
     ), version AS (
       SELECT artifact_id FROM head
       UNION
       SELECT held.artifact_id FROM head JOIN canon.memory_record held ON held.memory_key = head.memory_key AND held.tenant_id = $3
        WHERE EXISTS (SELECT 1 FROM canon.memory_state_history was WHERE was.artifact_id = held.artifact_id AND was.state = 'active')
       UNION
       SELECT later.prior_artifact_id FROM version JOIN canon.memory_record later ON later.artifact_id = version.artifact_id
        WHERE later.prior_artifact_id IS NOT NULL
     )
     SELECT memory.memory_key,
            (memory.creator_principal = $2 AND document.author_id = $2 AND statement.connection_id = held.connection_id
              AND statement.native_metadata ->> 'content_kind' = 'interaction_evidence'
              AND statement.native_metadata ->> 'interaction_id' NOT LIKE 'import:%') AS own
       FROM version
       LEFT JOIN canon.memory_record memory ON memory.artifact_id = version.artifact_id
       LEFT JOIN canon.artifact held ON held.artifact_id = version.artifact_id
       LEFT JOIN canon.artifact statement ON statement.artifact_id = memory.source_artifact_id
       LEFT JOIN canon.document_version document ON document.artifact_id = statement.artifact_id`,
    [input.artifactId, input.requester.identity.principalId, input.requester.tenantId],
  )).rows;
  return versions.length > 0 && versions.every((version) => version.own === true && version.memory_key !== null && !isStandingRecordKey(version.memory_key));
}

// A record of another person that the whole organization reads. A setting is
// not one: what an admin decides changes by an admin, not by a note beside it.
async function sharedByColleague(database: DatabaseHandle, artifactId: string, principalId: string): Promise<boolean> {
  const row = (await database.query<{ creator_principal: string; memory_key: string | null }>(
    'SELECT creator_principal, memory_key FROM canon.memory_record WHERE artifact_id = $1', [artifactId],
  )).rows[0];
  if (row === undefined || row.creator_principal === principalId || (row.memory_key !== null && isStandingRecordKey(row.memory_key))) return false;
  const audience = await memoryAudience(database, artifactId);
  return audience.length === 1 && audience[0] === tenantSegmentId();
}

export async function readersOf(database: DatabaseHandle, artifactId: string, requester: RequesterVector): Promise<string> {
  const [label = DEFAULT_LABEL] = await storedLabels(database, [artifactId]);
  const audience = await memoryAudience(database, artifactId);
  return readersInWords(audience, requester.identity.principalId, label, await readTeamNames(database, audience, requester), await tenantIsAlone(database));
}

function safeText(value: string, field: string, maximum: number): string {
  const normalized = value.trim().normalize('NFC');
  if (normalized === '' || normalized.length > maximum || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(normalized)) {
    throw new Error(`The ${field} must contain safe text.`);
  }
  return normalized;
}

// The two refusals that a person meets when they bring a folder of notes say
// what is wrong with the note.
function memoryText(value: string): string {
  const length = value.trim().normalize('NFC').length;
  if (length === 0) throw new Error('The memory text is empty.');
  if (length > 20_000) throw new Error('The memory text is longer than 20,000 characters.');
  return safeText(value, 'memory text', 20_000);
}

// A reason is kept in a mutable row, which an erasure blanks, and never in
// the ledger. It holds no credential, as the memory text does not.
export function reasonText(value: string, field: string): string {
  const reason = safeText(value, field, 1_000);
  if (credentialCandidateCount(reason) > 0) throw new Error(`The ${field} contains a credential candidate.`);
  return reason;
}

function genericTitle(memoryType: MemoryType): string {
  return `${memoryType.replace('_', ' ')} memory`;
}

// A title that a writer names: one line, and refused when it is too long.
function namedMemoryTitle(value: string): string {
  return safeText(cleanTitle(safeText(value, 'memory title', 4_000), false), 'memory title', 200);
}

// The title of a memory write. A correction that names none keeps the title
// of the record it corrects (2026-12-23: it became "case memory"). A new record
// that names none, and a prior title that is generic, withheld, or that a new
// reader may not see, takes the first line of the text, as a document without a
// title does. The standing instructions carry the title of each learning to every
// agent, and "event memory" told them nothing (2026-12-25).
export function memoryTitle(input: {
  readonly named: string | undefined;
  readonly memoryType: MemoryType;
  readonly text: string;
  readonly prior: { readonly title: string; readonly readersHoldPrior: boolean } | null;
}): string {
  if (input.named !== undefined) return namedMemoryTitle(input.named);
  if (input.prior === null) return firstLineTitle(input.text);
  const generic = input.prior.title === WITHHELD_TITLE || MEMORY_TYPES.some((type) => genericTitle(type) === input.prior?.title);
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
  // A key is shown in every list, so it holds no password or key, as the text does not.
  if (key !== null && credentialCandidateCount(key) > 0) throw new Error(MEMORY_CREDENTIAL_REFUSAL);
  return key;
}

// An MCP collection binding is a maximum retrieval envelope (#805). A prior
// that the write resolved by key, by interaction slot, or by identifier must
// hold a current membership in it, or the write refuses as it does for a
// prior the requester cannot read. No binding leaves the write unchanged.
async function requirePriorInEnvelope(
  database: DatabaseHandle,
  artifactId: string,
  collectionEnvelope: readonly string[] | undefined,
): Promise<void> {
  if (collectionEnvelope === undefined) return;
  let inside = false;
  try {
    const scope = await resolveCollectionScope(database, collectionEnvelope);
    const held = await database.query<{ artifact_id: string }>(
      `SELECT artifact_id FROM canon.collection_membership
       WHERE artifact_id = $1 AND collection_id = ANY($2::text[]) AND removed_seq IS NULL
       LIMIT 1`, [artifactId, scope as string[]],
    );
    inside = held.rows.length > 0;
  } catch {
    inside = false;
  }
  if (!inside) throw new Error('The requester cannot write this memory.');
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
  // The MCP collection binding; absent for a write with no binding.
  readonly collectionEnvelope?: readonly string[];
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
  const text = memoryText(input.text);
  if (credentialCandidateCount(text) > 0) {
    throw new Error(MEMORY_CREDENTIAL_REFUSAL);
  }
  if (input.title !== undefined) namedMemoryTitle(input.title);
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
  // The record gets the readers of its source, and else the connection of the
  // source, as projectedRowsSql gives them.
  const sourceReaders = await audienceUnderSource(input.database, input.sourceArtifactId, null);
  if (sourceReaders.length === 0 && !await holdsConnectionOf(input.database, input.sourceArtifactId, input.requester)) {
    throw new Error(NO_READER_MESSAGE);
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
    await requirePriorInEnvelope(input.database, priorArtifactId, input.collectionEnvelope);
    prior = {
      title: await storedTitle(input.database, priorArtifactId),
      readersHoldPrior: input.title === undefined && await sourceReadersHoldPrior(
        input.database, input.sourceArtifactId, priorArtifactId, input.actorPrincipal,
      ),
    };
  }
  await requireStandingWriter(input.database, {
    requester: input.requester, priorArtifactId,
    next: { memoryKey, audience: FOLLOWS_SOURCE },
  });
  // A proposal changes nothing before a person accepts it. A source with no
  // segments is open to the holders of its connection only, so it takes a
  // shared record from its readers too. A prior with no segments has no reader
  // that Mana can name.
  if (inference === null && priorArtifactId !== undefined) {
    const held = await memoryAudience(input.database, priorArtifactId);
    if (held.length > 0 && takesReadersAway(held, sourceReaders, input.actorPrincipal)) throw new NarrowingRefusal(priorArtifactId);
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
    // The acceptance activates the record, so it is the write (issue #982). A
    // proposal is always bound to a source.
    if (input.decision === 'accept') {
      await requireStandingWriter(transaction, {
        requester: input.requester, priorArtifactId: held.prior_artifact_id ?? undefined,
        next: { memoryKey: held.memory_key, audience: FOLLOWS_SOURCE },
      });
    }
    // An accepted proposal is one more active memory, under the same limit.
    if (state === 'active' && held.prior_artifact_id === null) await refuseMemoryPastPlan(transaction, now);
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
  const read = () => readArtifact({
    database: input.database, blobStore: input.blobStore, artifactId, level: 0,
    requester: input.requester, evaluatedAt: now, memoryStates: MEMORY_STATES,
  });
  let prior = await read();
  if (prior === null) {
    // The read authorizes from the search projection, which follows the commit
    // of a write. A record that another call stored a moment ago is absent
    // there, so the refusal stands only after the projection caught up.
    await updateProjection({ database: input.database, actorPrincipal: input.requester.identity.principalId, now });
    prior = await read();
  }
  if (prior === null) throw new Error('The requester cannot write this memory.');
  return { title: await storedTitle(input.database, artifactId) };
}

// The title that a correction keeps. A read gives the shown title, where
// List<User> is List(User), so the caller authorizes that read first.
async function storedTitle(database: DatabaseHandle, artifactId: string): Promise<string> {
  const row = (await database.query<{ title: string }>(
    'SELECT title FROM canon.document_version WHERE artifact_id = $1', [artifactId],
  )).rows[0];
  if (row === undefined) throw new Error('The requester cannot write this memory.');
  return keptTitle(row.title);
}

// Whether the record holds this statement. The caller authorizes its read first.
async function holdsText(database: DatabaseHandle, artifactId: string, text: string): Promise<boolean> {
  const held = await database.query('SELECT 1 FROM canon.document_version WHERE artifact_id = $1 AND body = $2', [artifactId, text]);
  return held.rows.length > 0;
}

// Two writes of one memory key at the same moment: the one that lost reads the
// store again, with every check, and then answers as if it had come second. The
// statement that is there already is "existing", and another statement
// corrects it. A writer that names the prior itself gets the refusal, because
// that prior is no longer the current one. A skill write reads again too: a
// create then finds the key and is refused, and a revision takes the next
// number. Only for a write that owns its transactions: the lost attempt must
// have rolled back.
const KEY_RACE_ATTEMPTS = 5;
export async function afterKeyRace<T>(
  input: { readonly priorArtifactId?: string }, write: () => Promise<T>,
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await write();
    } catch (error) {
      if (!(error instanceof MemoryKeyRace || error instanceof SkillKeyRace) || input.priorArtifactId !== undefined
        || attempt === KEY_RACE_ATTEMPTS) throw error;
    }
  }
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
  // The import of a record export repeats the revisions that another store
  // holds, with the readers of each. A refusal in the middle would leave an
  // older revision open to more people than the last one. No tool sets it.
  readonly replaysChain?: boolean;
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
  // The MCP collection binding; absent for a write with no binding.
  readonly collectionEnvelope?: readonly string[];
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
  const text = memoryText(input.text);
  if (credentialCandidateCount(text) > 0 || credentialCandidateCount(interactionId) > 0) {
    throw new Error(MEMORY_CREDENTIAL_REFUSAL);
  }
  const keyedActive = memoryKey === null ? undefined : (await input.database.query<{
    artifact_id: string; body: string; title: string; memory_type: string; creator_principal: string; source_artifact_id: string; evidence_block_ids: unknown;
  }>(
    `SELECT memory.artifact_id, document.body, document.title, memory.memory_type, memory.creator_principal,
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
  // A repeat that names another audience than the record has is a correction,
  // never "existing": the writer would believe that the readers changed
  // (#1470). A repeat that names none keeps the readers.
  const namesOtherAudience = async (artifactId: string): Promise<boolean> => input.audienceNamed === true
    && audienceChange(
      await memoryAudience(input.database, artifactId), input.accessSegmentIds ?? [], input.actorPrincipal,
    ) !== null;
  // The writer can only raise the level, so a repeat that names a higher one
  // is a correction too (#1508). A repeat with the same level or a lower one
  // changes nothing.
  const raisesLevel = async (artifactId: string): Promise<boolean> => input.classification !== undefined
    && labelRank(input.classification) > labelRank(floorLabel({ sourceLabels: await storedLabels(input.database, [artifactId]) }).classification);
  let onlyAudienceChanges = false;
  let onlyLevelRises = false;
  let revisesOwn = false;
  // A correction whose statement equals the active revision under the key
  // changes no knowledge, so it opens no revision (2026-09-22: 27 of the 71
  // revisions on the dev store were such rewrites, and a judgment model was
  // not needed to see it). The write reports the record that already holds
  // the statement.
  // A correction that names a new title is a change too (2026-09-23: a title
  // carrying a stray tag could not be fixed, because the no-op ignored it).
  // A correction that names no title keeps the one the record has.
  const sameTitle = input.title === undefined
    || keyedActive?.title === namedMemoryTitle(input.title);
  if (keyedActive !== undefined && keyedActive.body === text && keyedActive.memory_type === input.memoryType && sameTitle) {
    // The answer names the record and confirms its statement (#804).
    await requireReadableMemory(input, keyedActive.artifact_id, now);
    await requirePriorInEnvelope(input.database, keyedActive.artifact_id, input.collectionEnvelope);
    onlyAudienceChanges = await namesOtherAudience(keyedActive.artifact_id);
    onlyLevelRises = !onlyAudienceChanges && await raisesLevel(keyedActive.artifact_id);
    if (!input.requester.allowedActions.includes('correct')) {
      if (onlyAudienceChanges) throw new Error(AUDIENCE_CHANGE_MESSAGE);
      // The writer sends their own statement again, as after an answer that got
      // lost (#1560). It changes nothing, so it needs no more than the first write.
      if (keyedActive.creator_principal !== input.actorPrincipal || !input.requester.allowedActions.includes('add')) {
        throw new Error('The requester cannot write this memory.');
      }
      if (onlyLevelRises) throw new Error(RECORD_CHANGE_MESSAGE);
    }
    if (!onlyAudienceChanges && !onlyLevelRises) return {
      artifactId: keyedActive.artifact_id, state: 'active', memoryType: input.memoryType,
      sourceArtifactId: keyedActive.source_artifact_id,
      evidenceBlockIds: strings(keyedActive.evidence_block_ids),
      priorArtifactId: null, memoryKey,
      quality: assessMemoryQuality({ text, title: keyedActive.title }),
      interactionEvidenceArtifactId: keyedActive.source_artifact_id, interactionId,
      projectionState: 'ok', outcome: 'existing',
      readers: await readersOf(input.database, keyedActive.artifact_id, input.requester),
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
  const namedTitle = input.title === undefined ? undefined : namedMemoryTitle(input.title);
  if (sameInteraction !== undefined && sameInteraction.body === text
    && sameInteraction.memory_type === input.memoryType
    && input.changeReason === undefined && input.priorArtifactId === undefined
    && (memoryKey === null || memoryKey === sameInteraction.memory_key)) {
    // A grant of the same principal with a lower clearance reads nothing here (#804).
    await requireReadableMemory(input, sameInteraction.artifact_id, now);
    await requirePriorInEnvelope(input.database, sameInteraction.artifact_id, input.collectionEnvelope);
    onlyAudienceChanges = await namesOtherAudience(sameInteraction.artifact_id);
    onlyLevelRises = !onlyAudienceChanges && await raisesLevel(sameInteraction.artifact_id);
    if (!input.requester.allowedActions.includes(onlyAudienceChanges || onlyLevelRises ? 'correct' : 'add')) {
      throw new Error(onlyAudienceChanges ? AUDIENCE_CHANGE_MESSAGE : onlyLevelRises ? RECORD_CHANGE_MESSAGE : 'The requester cannot write this memory.');
    }
    if (!onlyAudienceChanges && !onlyLevelRises) return {
      artifactId: sameInteraction.artifact_id, state: 'active', memoryType: input.memoryType,
      sourceArtifactId: sameInteraction.source_artifact_id,
      evidenceBlockIds: strings(sameInteraction.evidence_block_ids),
      priorArtifactId: null, memoryKey: sameInteraction.memory_key,
      quality: assessMemoryQuality({ text, title: namedTitle ?? firstLineTitle(text) }),
      interactionEvidenceArtifactId: sameInteraction.source_artifact_id, interactionId,
      projectionState: 'ok', outcome: 'existing',
      readers: await readersOf(input.database, sameInteraction.artifact_id, input.requester),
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
  // The read of keyedPrior is authorized above; the read of any other prior is not. A record outside the
  // collections of the process gets the general refusal.
  if (!input.requester.allowedActions.includes(action)) {
    if (keyedPrior === undefined || !input.requester.allowedActions.includes('add')) throw new Error('The requester cannot write this memory.');
    await requirePriorInEnvelope(input.database, keyedPrior, input.collectionEnvelope);
    // The writer of every version revises it for the same readers: they could
    // already take it back and store it again, and lost the history.
    const own = await mayReviseOwn(input.database, { requester: input.requester, artifactId: keyedPrior });
    if (await namesOtherAudience(keyedPrior)) throw new Error(own ? AUDIENCE_CHANGE_MESSAGE : RECORD_CHANGE_MESSAGE);
    if (!own && await sharedByColleague(input.database, keyedPrior, input.actorPrincipal)) throw new Error(COLLEAGUE_RECORD_MESSAGE);
    if (!own || await raisesLevel(keyedPrior)) throw new Error(RECORD_CHANGE_MESSAGE);
    if (input.changeReason === undefined) throw new Error(OWN_RECORD_MESSAGE);
    revisesOwn = true;
  }
  const changeReason = priorArtifactId === undefined
    ? null : reasonText(input.changeReason ?? (onlyAudienceChanges
      ? 'The audience of the record changed.'
      : onlyLevelRises ? 'The sensitivity of the record was raised.'
      : revisedPrior === undefined
        ? 'The stable memory key received a new statement.'
        : 'The statement under this interaction identifier was revised.'), 'memory change reason');
  if (priorArtifactId !== undefined && !/^art_[0-9a-f]{64}$/u.test(priorArtifactId)) {
    throw new Error('The prior memory artifact identifier is not valid.');
  }
  const prior = priorArtifactId === undefined ? null : await requireReadableMemory(input, priorArtifactId, now);
  if (priorArtifactId !== undefined) await requirePriorInEnvelope(input.database, priorArtifactId, input.collectionEnvelope);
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
  const priorAudience = priorArtifactId === undefined ? [] : await memoryAudience(input.database, priorArtifactId);
  const inherited = inherits ? priorAudience : [];
  if (inherits && inherited.length === 0) throw new Error('The memory audience is not available.');
  const accessSegmentIds = [...new Set(
    inherits ? inherited : (input.accessSegmentIds ?? []),
  )].sort();
  const changedAudience = priorArtifactId === undefined
    ? null : audienceChange(priorAudience, accessSegmentIds, input.actorPrincipal);
  if (!input.requester.authorizedScope.includes('*')
    && accessSegmentIds.some((id) => !input.requester.authorizedScope.includes(id))) {
    throw new Error('The memory access scope is not available.');
  }
  // Read before the write: a failure here stores nothing.
  const namesOfTeams = await readTeamNames(input.database, accessSegmentIds, input.requester);
  await requireStandingWriter(input.database, {
    requester: input.requester, priorArtifactId, next: { memoryKey: recordKey, audience: accessSegmentIds },
  });
  // The refusal is for a new text. The same text with another audience hides
  // the record on purpose, also when it names another title or type.
  const mayNarrow = priorArtifactId === undefined || input.replaysChain === true
    || await holdsText(input.database, priorArtifactId, text);
  if (priorArtifactId !== undefined && !mayNarrow && takesReadersAway(priorAudience, accessSegmentIds, input.actorPrincipal)) {
    throw new NarrowingRefusal(priorArtifactId);
  }
  const title = memoryTitle({
    named: namedTitle, memoryType: input.memoryType, text,
    prior: prior === null || priorArtifactId === undefined ? null : {
      title: prior.title,
      readersHoldPrior: inherits || (namedTitle === undefined && readersHoldPrior(
        priorAudience, accessSegmentIds, input.actorPrincipal,
      )),
    },
  });
  const quality = assessMemoryQuality({
    text, title,
    activeMemories: await recentActiveMemories(input.database, input.actorPrincipal, priorArtifactId ?? null),
  });
  // Each writer can act on them: a record of their own takes a new text.
  const hints = learningFormHints(recordKey, text);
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
      // The check above reads the audience that the writer names. A concurrent
      // write can have stored the same statement for the tenant, so that this
      // record takes those readers, and an admin can widen the prior. So the
      // stored audiences are read again under the ledger lock.
      beforeCommit: async (transaction, outcomes) => {
        for (const artifactId of [priorArtifactId, outcomes[1]?.artifactId]) {
          await requireStandingWriter(transaction, { requester: input.requester, priorArtifactId: artifactId ?? undefined });
        }
        // An admin can have ended the grant, or taken a team from it, since the
        // call read it: a batch goes on for seconds after that. Not for the
        // taxonomy: that write itself changes what the scopes of a grant mean.
        // An agent token also ends with the grant of the person who minted it.
        const { grantId, principalId } = input.requester.identity;
        if (recordKey !== ORG_TAXONOMY_MEMORY_KEY && ((await authorizationFacts(transaction, input.requester)).grantRevoked
          || (grantId !== undefined && await mintedGrantEnded(transaction, { grantId, principalId, now })))) {
          throw new Error('The requester cannot write this memory.');
        }
        // The same call twice at once, as a client sends it again after a lost
        // answer: the second one reads the store again and finds the first. A
        // write that no retry may make is refused above.
        if (priorArtifactId === undefined && (await transaction.query(
          `SELECT 1 FROM canon.memory_record memory
             JOIN canon.artifact evidence ON evidence.artifact_id = memory.source_artifact_id
            WHERE memory.creator_principal = $1 AND memory.state = 'active' AND memory.artifact_id <> $3
              AND ${notDeleted('memory.artifact_id')}
              AND evidence.native_metadata ->> 'content_kind' = 'interaction_evidence'
              AND evidence.native_metadata ->> 'interaction_id' = $2 LIMIT 1`,
          [input.actorPrincipal, interactionId, outcomes[1]?.artifactId ?? ''],
        )).rows.length > 0) throw new MemoryKeyRace('The interaction holds another active record.');
        // A repeat at the instant of its prior finds the evidence that is
        // there, with the readers that it has, also when its record was
        // dismissed since. It cannot take the audience that the writer names,
        // so it is refused, not reported as done.
        const written = outcomes[1]?.artifactId;
        if (input.audienceNamed === true && typeof written === 'string'
          && audienceChange(await memoryAudience(transaction, written), accessSegmentIds, input.actorPrincipal) !== null) {
          throw new Error('The memory audience is not available.');
        }
        // The same for the level: the evidence that is there keeps its own.
        if (onlyLevelRises) for (const { artifactId } of outcomes) {
          const held = floorLabel({ sourceLabels: await storedLabels(transaction, [artifactId ?? undefined]) });
          if (labelRank(held.classification) < labelRank(floor.classification)) throw new Error('The requester cannot write this memory.');
        }
        // An admin can have changed the readers of the prior since. The text goes
        // to nobody then, and the next try takes the readers of that moment.
        if (revisesOwn && priorArtifactId !== undefined
          && audienceChange(await memoryAudience(transaction, priorArtifactId), accessSegmentIds, input.actorPrincipal) !== null) {
          throw new Error(AUDIENCE_CHANGE_MESSAGE);
        }
        // Another write can have opened the prior to more people since.
        if (priorArtifactId !== undefined && !inherits && !mayNarrow
          && takesReadersAway(await memoryAudience(transaction, priorArtifactId), accessSegmentIds, input.actorPrincipal)) {
          throw new NarrowingRefusal(priorArtifactId);
        }
      },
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
    ...(changedAudience === null ? {} : { audienceChange: changedAudience }),
    readers: readersInWords(accessSegmentIds, input.actorPrincipal, floor.classification, namesOfTeams, await tenantIsAlone(input.database)),
    ...(hints.length === 0 ? {} : { hints }),
  };
}
