// Mana Memory: the application layer of the one-person edition.
// It serves the MCP tools of Mana Memory from the open modules. A tool that
// needs the hosted service answers with EDITION_GAP_MESSAGE.
import { join } from 'node:path';
import { listCurrentSkillVersions, readCurrentSkillVersion, readSkillParts, skillVersionShaHistory } from './knowledge/skills.ts';
import { effectiveSkillPartClass, SKILL_BODY_PATH, type SkillPartClass, type SkillPartFile } from './knowledge/skill-bundle.ts';
import type { BuiltSkillManifest, SkillBundleFile } from './knowledge/skill-archive.ts';
import { skillDescription, skillHostedAt, skillReferenceCard, type SkillRosterEntry } from './knowledge/skill-roster.ts';
import { heldRuntimeTenant, storeErrorCode } from './storage/database.ts';
import { admitBatch, batchCause, batchReason, batchRefusal } from './memory/batch.ts';
import { DEFAULT_RETRIEVAL_BOUNDS, type RetrievalBounds } from './config/bounds.ts';
import { isOrgAdmin } from './authorization/admin.ts';
import type { RequesterVector } from './authorization/types.ts';
import { audienceReachesTenantOrOrgNode, ORG_TAXONOMY_MEMORY_KEY } from './authorization/taxonomy.ts';
import { DEFAULT_LABEL, isClassification, labelAllowsAudience, readableAtWrite } from './authorization/labels.ts';
import { readStoredActivity, type SessionScope, type StoredActivity } from './memory/stored-activity.ts';
import type { Classification } from './authorization/vocabulary.ts';
import { DEFAULT_LOCAL_FIELD_CLEARANCE } from './authorization/defaults.ts';
import { ADMIN_ACTION } from './authorization/admin.ts';
import { currentPolicyEpoch } from './authorization/evaluation.ts';
import { assignArtifactAccessSegments, createAccessSegment, grantPrincipalAccess, privateSegmentId, privateSegmentName, requesterFromGrant, revokeLocalGrant, TENANT_SEGMENT_NAME, tenantSegmentId, type AccessGrant } from './authorization/access-segments.ts';
import { resolveAudience, type MemoryAudience, type ResolvedAudience } from './authorization/audience.ts';
import { createEmbeddingProvider, createGenerationProvider, type LocalModelOptions } from './model/local-provider.ts';
import { explainArtifactAccess, readArtifact, type ArtifactAccessExplanation, type ArtifactReadResult, readArtifactFamily, readableArtifactIds, readableMemoryCount, readEvidenceBlocks, type ReadLevel } from './search/read.ts';
import { searchSummary, type SearchResult } from './search/search.ts';
import { type DeltaDatabase, type ProjectionUpdate, updateProjection, writeWithProjectionDelta } from './search/projection-delta.ts';
import { writeOperatorLine } from './mcp/log.ts';
import { listContext, readContext, type ContextListing, type ContextReadBoundary, type ContextRepresentation, type ContextRepresentationLevel } from './context/read.ts';
import { registerSkillSource } from './source/registry.ts';
import { sha256Hex } from './knowledge/artifact-identity.ts';
import { addCollectionMember, resolveCollectionScope } from './knowledge/collections.ts';
import { akhProjectMoveReferences, retrievalPlan, type RetrievalPlan } from './search/plan.ts';
import { assembleContextPack, type ContextPack } from './search/context-pack.ts';
import { retrievalTrace, type RetrievalTrace } from './search/trace.ts';
import { admitContext, type AdmissionMode } from './search/admission.ts';
import { createBlobStore, type BlobStore } from './storage/blob-store.ts';
import { afterKeyRace, dismissExplicitMemory, explainExplicitMemory, listAllExplicitMemories, listExplicitMemories, recordExplicitMemory, recordInteractionMemory, type ExplicitMemoryExplanation, type ExplicitMemoryResult, type InteractionMemoryResult, type ExplicitMemoryView, type MemoryState, type MemoryType } from './memory/explicit.ts';
import type { JudgmentDeps } from './judgment/runner.ts';
import type { SearchJudgment } from './search/judged.ts';
import { recordGovernedSkill, SKILL_MAXIMUM_BYTES, type GovernedSkillVersion } from './knowledge/skills.ts';
import { openDatabase, type DatabaseClient, type DatabaseHandle } from './storage/database.ts';
import { authorizeSourceConnection, registerSourceConnection, sessionTenant, walkStoredLedger } from './storage/repository.ts';
import { assertPrivateStateDirectory, initializeStateDirectory, type StatePaths } from './storage/state-directory.ts';
import { notDeleted } from './storage/tombstone.ts';
import { EditionGap } from './mcp/edition-gap.ts';
import { exportNow, noteMemoryChange, type ExportStatus } from './local/export-folder.ts';
import { localJudge } from './local/judge.ts';
import type { ModelName } from './local/meaning-model.ts';
import { askedMeaning, chooseMeaning, meaningView, noteMeaningChange, startMeaning, switchMeaning, useBuiltIn, type AskedMeaning, type MeaningView, type Store as MeaningStore } from './local/meaning.ts';
import { rankedSearch } from './local/ranked-search.ts';
import { readExportMemories, type ExportedMemory } from './local/export-read.ts';
import type { MeteredSurface } from './account/billing.ts';
import type { StandingUsage } from './memory/standing-instructions.ts';

// Move 168: the clearance of each cited artifact, read from the label table
// where an absent row reads as the default. The answer paths that do not come
// from a search result (the standing context and the investigation) carry no
// classification of their own, and a block with none is withheld from every
// service outside the account; this gives them the real value instead of a
// permanent "partial".
async function labelledBlocks<T extends { readonly artifactId: string }>(
  database: DatabaseClient, blocks: readonly T[],
): Promise<readonly (T & { readonly classification: Classification })[]> {
  const ids = [...new Set(blocks.map((block) => block.artifactId))];
  if (ids.length === 0) return [];
  const labels = await database.query<{ artifact_id: string; classification: string }>(
    'SELECT artifact_id, classification FROM canon.artifact_label WHERE artifact_id = ANY($1::text[])', [ids],
  );
  const byArtifact = new Map(labels.rows.map((row) => [row.artifact_id, row.classification]));
  return blocks.map((block) => {
    const held = byArtifact.get(block.artifactId);
    return { ...block, classification: held !== undefined && isClassification(held) ? held : DEFAULT_LABEL };
  });
}

// Move 166: one place where a judgment orders a served result list. The
// caller passes the chain and receives the judgment; with no chain the list
// is returned exactly as the deterministic search produced it.
// It runs after the store is closed, so a slow judge never holds the store.
async function orderByJudgment(
  input: { readonly query: string; readonly judge?: JudgmentDeps | undefined; readonly onJudgment?: ((judgment: SearchJudgment) => void) | undefined },
  results: readonly SearchResult[],
): Promise<readonly SearchResult[]> {
  if (input.judge === undefined || results.length === 0) return results;
  const held = await input.judge.order(input.query, results);
  input.onJudgment?.(held.judgment);
  return held.results;
}

// Mana Memory serves one person. The CLI and every agent grant name the same
// principal, whatever the operating system user is, so a store moves between
// a host and a container unchanged.
export const LOCAL_PERSON = 'person:local';

export function localPrincipal(): string {
  return LOCAL_PERSON;
}

// The tenant of the request's own runtime wins over the process default
// (2026-09-05). `statePaths` reads MANA_TENANT_ID, which names one tenant for
// the whole process; a hosted request serves whichever tenant its token
// names. Without this the database refuses the mismatch fail-closed and every
// tenant but the configured one loses search, memory, and artifact reads,
// and the blob store would address another tenant's prefix.

// The tenant of the request's own runtime wins over the process default
// (2026-09-05). `statePaths` reads MANA_TENANT_ID, which names one tenant for
// the whole process; a hosted request serves whichever tenant its token
// names. Without this the database refuses the mismatch fail-closed and every
// tenant but the configured one loses search, memory, and artifact reads,
// and the blob store would address another tenant's prefix.
function boundToHeldRuntime(paths: StatePaths): StatePaths {
  const held = heldRuntimeTenant(paths.database);
  return held === undefined || held === paths.tenant ? paths : { ...paths, tenant: held };
}

async function withDatabase<T>(
  state: string | StatePaths,
  action: (database: Awaited<ReturnType<typeof openDatabase>>, paths: StatePaths) => Promise<T>,
): Promise<T> {
  const resolved = typeof state === 'string' ? await assertPrivateStateDirectory(state) : state;
  const paths = boundToHeldRuntime(resolved);
  const database = await openDatabase(paths.database, paths.tenant);
  try {
    return await action(database, paths);
  } finally {
    await database.close();
  }
}
// The export folder follows each committed change of a memory. The person's
// own folder is written with the person's own authority, whichever agent made
// the change.
function exportReader(stateDirectory: string) {
  return async (last?: ReadonlyMap<string, ExportedMemory>) => withDatabase(stateDirectory, async (database) => {
    const now = new Date().toISOString();
    return readExportMemories({ database, now, ...(last === undefined ? {} : { last }), requester: await operationRequester(database, undefined, now) });
  });
}

export async function memoryChangedMana(stateDirectory: string): Promise<void> {
  const paths = await assertPrivateStateDirectory(stateDirectory);
  noteMemoryChange(paths.root, exportReader(stateDirectory));
  await noteMeaningChange(paths.root, meaningStore(paths));
}

function meaningStore(paths: StatePaths): MeaningStore {
  return { open: async (action) => withDatabase(paths, action), held: heldRuntimeTenant(paths.database) !== undefined };
}

// The state of the search by meaning, after an optional switch.
export async function meaningMana(input: { readonly stateDirectory: string; readonly on?: boolean; readonly use?: ModelName }): Promise<MeaningView> {
  const paths = await assertPrivateStateDirectory(input.stateDirectory);
  const store = meaningStore(paths);
  if (input.use !== undefined) await useBuiltIn(paths.root, input.use, store);
  if (input.on !== undefined) await switchMeaning(paths.root, input.on, store);
  return meaningView(paths.root, store);
}

// Which built-in model this store has. A new store chooses here, at its first agent
// or its first use, so the opening of a session does not have to open the store for it.
export async function chooseMeaningMana(stateDirectory: string): Promise<ModelName> {
  const paths = await assertPrivateStateDirectory(stateDirectory);
  return chooseMeaning(paths.root, meaningStore(paths));
}

export async function exportMemoriesMana(input: { readonly stateDirectory: string }): Promise<ExportStatus | null> {
  return exportNow((await assertPrivateStateDirectory(input.stateDirectory)).root, exportReader(input.stateDirectory), true);
}

export async function requesterForGrantMana(input: {
  readonly stateDirectory: string; readonly grantId: string; readonly principalId: string;
  readonly actingAgent?: string; readonly now?: string;
}): Promise<RequesterVector | null> {
  return withDatabase(input.stateDirectory, async (database, paths) => {
    return await requesterFromGrant({
      database, grantId: input.grantId, principalId: input.principalId,
      now: input.now ?? new Date().toISOString(),
      ...(input.actingAgent === undefined ? {} : { actingAgent: input.actingAgent }),
    });
  });
}

export async function resolveCollectionScopeMana(input: {
  readonly stateDirectory: string; readonly collectionIds: readonly string[];
}): Promise<readonly string[]> {
  return withDatabase(input.stateDirectory, async (database, paths) => {
    return await resolveCollectionScope(database, input.collectionIds);
  });
}

// True when each artifact holds a current membership in the collections or
// their descendants, with one open of the store for any number of artifacts.

// True when each artifact holds a current membership in the collections or
// their descendants, with one open of the store for any number of artifacts.
export async function artifactsWithinCollectionScopeMana(input: {
  readonly stateDirectory: string; readonly artifactIds: readonly string[];
  readonly collectionIds: readonly string[];
}): Promise<boolean> {
  return withDatabase(input.stateDirectory, async (database, paths) => {
    const scope = await resolveCollectionScope(database, input.collectionIds);
    const artifactIds = [...new Set(input.artifactIds)];
    const held = await database.query<{ held: number }>(
      `SELECT count(DISTINCT artifact_id)::integer AS held FROM canon.collection_membership
       WHERE artifact_id = ANY($1::text[]) AND collection_id = ANY($2::text[])
         AND removed_seq IS NULL`, [artifactIds, scope],
    );
    return (held.rows[0]?.held ?? 0) === artifactIds.length;
  });
}

// The steps of a skill write after its capture commits (slice W5b): the
// collection memberships and the segments of a stored version, then the
// projection update; it returns the active search generation. A quarantined
// version takes no membership and no segment. The segment assignment can
// narrow an artifact that the active generation already projects (the same
// bytes imported again with other segments), so it runs the update in its
// canonical transaction, as assignArtifactAccessSegmentsMana does (slice
// W5a), and that update also applies the events of the capture and of the
// memberships before it. The capture committed before, so a failed update
// does not refuse the assignment: the assignment then commits alone and the
// update runs after it. Without segments the update runs after the commits.
// The full rebuild runs only when the update cannot be made, after the
// commit.
export async function settleSkillVersion(database: DeltaDatabase, input: {
  readonly version: GovernedSkillVersion;
  readonly collectionIds: readonly string[];
  readonly segmentIds: readonly string[];
  readonly actorPrincipal: string;
  readonly now: string;
}): Promise<string> {
  const stored = input.version.state === 'stored';
  for (const collectionId of stored ? input.collectionIds : []) {
    const existing = await database.query<{ collection_id: string }>(
      `SELECT collection_id FROM canon.collection_membership
       WHERE collection_id = $1 AND artifact_id = $2 AND removed_seq IS NULL`,
      [collectionId, input.version.artifactId],
    );
    if (existing.rows[0] === undefined) {
      await addCollectionMember({
        database, collectionId, artifactId: input.version.artifactId, actorPrincipal: input.actorPrincipal, now: input.now,
      });
    }
  }
  if (stored && input.segmentIds.length > 0) {
    const assign = async (target: DeltaDatabase): Promise<void> => {
      await assignArtifactAccessSegments({
        database: target, artifactId: input.version.artifactId, segmentIds: input.segmentIds,
        actorPrincipal: input.actorPrincipal, now: input.now,
      });
    };
    let assigned = false;
    let written: { readonly update: ProjectionUpdate | null } | null = null;
    try {
      written = await writeWithProjectionDelta({
        database, actorPrincipal: input.actorPrincipal, now: input.now,
        write: async (target) => assign({
          query: target.query, exec: target.exec,
          transaction: async (callback) => target.transaction(async (transaction) => {
            const result = await callback(transaction);
            assigned = true;
            return result;
          }),
        }),
      });
    } catch (error) {
      // The capture committed before this transaction, so a refused write
      // here would leave a stored version without its segments. When the
      // assignment itself succeeded and the update after it failed (a
      // statement timeout, a database error), the assignment commits alone
      // and the update after the commit follows, as before slice W5b.
      if (!assigned) throw error;
      writeOperatorLine('projection update after commit', {
        writer: 'skill_segments', artifact: input.version.artifactId, reason: 'failed',
      });
      await assign(database);
    }
    if (written?.update?.state === 'degraded') throw written.update.error;
    if (written !== null && written.update !== null) return written.update.generationId;
  }
  const update = await updateProjection({ database, actorPrincipal: input.actorPrincipal, now: input.now });
  if (update.state === 'degraded') throw update.error;
  return update.generationId;
}

// The local requester is the human at the terminal with full access; it
// reads every level, including restricted, which no agent grant may hold.
const LOCAL_FULL_CLEARANCE: RequesterVector['fieldClearance'] = Object.freeze(Object.fromEntries(
  Object.entries(DEFAULT_LOCAL_FIELD_CLEARANCE).map(([field, position]) => [
    field, Object.freeze({ ...position, maximumClassification: 'restricted' as const }),
  ]),
));

export function localRequester(now: string, policyEpoch = 1n, tenantId = 'tenant:local'): RequesterVector {
  const expiresAt = new Date(Date.parse(now) + 60 * 60_000).toISOString();
  return {
    identity: { principalId: localPrincipal(), actingAgent: null, delegationRoot: localPrincipal() },
    // The tenant the session binds: the local tenant for a PGlite store, the
    // configured tenant for a hosted database. A fixed local tenant here made
    // every hosted CLI read return nothing.
    tenantId,
    fieldClearance: LOCAL_FULL_CLEARANCE,
    allowedActions: ['search', 'get', 'add', 'update', 'correct', 'history', 'explain', 'review_access'],
    authorizedScope: ['*'],
    remainingScopeBudget: { resources: 10_000 },
    exposureState: {
      known: true,
      projectedCost: { resources: 1 },
      combinationGroupsConsumed: {},
    },
    expiresAt,
    policyEpoch,
  };
}

async function operationRequester(
  database: DatabaseClient,
  requester: RequesterVector | undefined,
  now: string,
): Promise<RequesterVector> {
  return requester ?? localRequester(now, await currentPolicyEpoch(database), await sessionTenant(database));
}

// Resolves the write audience and makes sure its implicit segments exist as
// rows before the capture references them. Segment creation is idempotent
// and writes one ledger event the first time.

// Resolves the write audience and makes sure its implicit segments exist as
// rows before the capture references them. Segment creation is idempotent
// and writes one ledger event the first time.
async function ensureAudience(input: {
  readonly database: DatabaseHandle;
  readonly requester: RequesterVector;
  readonly now: string;
  readonly audience?: MemoryAudience;
  readonly memoryKey?: string;
}): Promise<ResolvedAudience> {
  const resolved = resolveAudience({
    requester: input.requester,
    ...(input.audience === undefined ? {} : { audience: input.audience }),
    ...(input.memoryKey === undefined ? {} : { memoryKey: input.memoryKey }),
  });
  for (const segment of resolved.ensureSegments) {
    await createAccessSegment({
      database: input.database, name: segment.name,
      actorPrincipal: input.requester.identity.principalId, now: input.now,
    });
  }
  return resolved;
}

// The organization taxonomy decides who an `org:` grant reaches (Move 68),
// so only applyOrgTaxonomyMana writes it (#22). Every public memory write
// refuses its key, and a correction that names the taxonomy record as prior.
// A dismissal or a deletion of the record is refused too: either one leaves
// no active taxonomy, and every `org:` grant loses its reach (#661).

// The organization taxonomy decides who an `org:` grant reaches (Move 68),
// so only applyOrgTaxonomyMana writes it (#22). Every public memory write
// refuses its key, and a correction that names the taxonomy record as prior.
// A dismissal or a deletion of the record is refused too: either one leaves
// no active taxonomy, and every `org:` grant loses its reach (#661).
async function refuseOrgTaxonomyWrite(database: DatabaseHandle, input: {
  readonly memoryKey?: string;
  readonly priorArtifactId?: string;
}): Promise<void> {
  const refusal = 'The organization taxonomy is written only by the taxonomy command.';
  if (input.memoryKey?.trim().normalize('NFC') === ORG_TAXONOMY_MEMORY_KEY) throw new Error(refusal);
  if (input.priorArtifactId === undefined) return;
  const prior = await database.query<{ memory_key: string | null }>(
    'SELECT memory_key FROM canon.memory_record WHERE artifact_id = $1',
    [input.priorArtifactId],
  );
  if (prior.rows.some((row) => row.memory_key === ORG_TAXONOMY_MEMORY_KEY)) throw new Error(refusal);
}

export async function rememberEvidenceMana(input: {
  readonly stateDirectory: string;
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
  readonly classification?: Classification;
  readonly requester?: RequesterVector;
  readonly now?: string;
}): Promise<ExplicitMemoryResult> {
  const stored = await afterKeyRace(input, () => withDatabase(input.stateDirectory, async (database, paths) => {
    const now = input.now ?? new Date().toISOString();
    const requester = await operationRequester(database, input.requester, now);
    await refuseOrgTaxonomyWrite(database, input);
    return await recordExplicitMemory({
      database,
      blobStore: await createBlobStore(paths),
      requester,
      actorPrincipal: requester.identity.principalId,
      memoryType: input.memoryType,
      text: input.text,
      sourceArtifactId: input.sourceArtifactId,
      evidenceBlockIds: input.evidenceBlockIds,
      now,
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(input.priorArtifactId === undefined ? {} : { priorArtifactId: input.priorArtifactId }),
      ...(input.memoryKey === undefined ? {} : { memoryKey: input.memoryKey }),
      ...(input.changeReason === undefined ? {} : { changeReason: input.changeReason }),
      ...(input.observedAt === undefined ? {} : { observedAt: input.observedAt }),
      ...(input.validFrom === undefined ? {} : { validFrom: input.validFrom }),
      ...(input.validUntil === undefined ? {} : { validUntil: input.validUntil }),
      ...(input.classification === undefined ? {} : { classification: input.classification }),
    });
  }));
  await memoryChangedMana(input.stateDirectory);
  return stored;
}

export type RememberInteractionInput = {
  readonly interactionId: string;
  readonly memoryType: MemoryType;
  readonly text: string;
  readonly title?: string;
  readonly collectionIds?: readonly string[];
  readonly memoryKey?: string;
  readonly priorArtifactId?: string;
  readonly changeReason?: string;
  // ACC-01: the audience chosen at write time; the default is the writer
  // alone, or the tenant for the config, highlight, and glossary keys.
  readonly audience?: MemoryAudience;
  // Move 69: the sensitivity level, raised above the default by the writer.
  readonly classification?: Classification;
  readonly requester?: RequesterVector;
  // False leaves the derived views for the caller to update once, which is
  // what a batch does (Move 133). A single call leaves it alone.
  readonly rebuildProjection?: boolean;
  // When the statement was observed, if before the write: a record import
  // keeps the time of the store it came from. Absent is the write time.
  readonly observedAt?: string;
  readonly now?: string;
};

export async function rememberInteractionMana(
  input: RememberInteractionInput & { readonly stateDirectory: string },
): Promise<InteractionMemoryResult> {
  const stored = await afterKeyRace(input, () => rememberInteractionOn((write) => withDatabase(input.stateDirectory, write), input));
  // A batch updates the search index once, after its last entry.
  if (input.rebuildProjection !== false) await memoryChangedMana(input.stateDirectory);
  return stored;
}

// Issue #176: the same write inside a transaction that the caller holds, so
// several writes and the caller's own statements commit or roll back as one.
// The derived views wait for the caller, who updates them after its commit.
// The requester is required: an absent one would fall back to the local admin.

async function rememberInteractionOn(
  open: (write: (database: DatabaseHandle, paths: StatePaths) => Promise<InteractionMemoryResult>) => Promise<InteractionMemoryResult>,
  input: RememberInteractionInput,
): Promise<InteractionMemoryResult> {
  return open(async (database, paths) => {
    const now = input.now ?? new Date().toISOString();
    const requester = await operationRequester(database, input.requester, now);
    await refuseOrgTaxonomyWrite(database, input);
    const blobStore = await createBlobStore(paths);
    const audience = await ensureAudience({
      database, requester, now,
      ...(input.audience === undefined ? {} : { audience: input.audience }),
      ...(input.memoryKey === undefined ? {} : { memoryKey: input.memoryKey }),
    });
    // Restricted stays human-only: only named readers, never the tenant or
    // an organization node. The refusal reads like every audience refusal.
    // The decision reads the resolved ids, so a raw tenant or node id counts.
    const reachesTenantOrOrgNode = await audienceReachesTenantOrOrgNode(database, audience.segmentIds);
    if (!labelAllowsAudience(input.classification ?? DEFAULT_LABEL, audience.kind, reachesTenantOrOrgNode)) {
      throw new Error('The memory audience is not available.');
    }
    // Move 171: refuse a label nobody holding this grant could read back. On
    // the hosted store every grant is agent-bound and an agent grant cannot
    // hold restricted, so without this the write succeeded and the record was
    // unreadable by anyone, with nothing said at the time.
    if (!readableAtWrite(requester.fieldClearance, input.classification ?? DEFAULT_LABEL)) {
      throw new Error('The memory classification is above this grant\'s clearance.');
    }
    return await recordInteractionMemory({
      database, blobStore, requester,
      actorPrincipal: requester.identity.principalId,
      actorAgent: requester.identity.actingAgent,
      interactionId: input.interactionId, memoryType: input.memoryType,
      // A correction inherits the prior's audience when the writer names none.
      audienceNamed: input.audience !== undefined,
      audienceTakesRestricted: labelAllowsAudience('restricted', audience.kind, reachesTenantOrOrgNode),
      ...(input.rebuildProjection === undefined ? {} : { rebuildProjection: input.rebuildProjection }),
      text: input.text, now,
      accessSegmentIds: audience.segmentIds,
      ...(input.classification === undefined ? {} : { classification: input.classification }),
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(input.collectionIds === undefined ? {} : { collectionIds: input.collectionIds }),
      ...(input.memoryKey === undefined ? {} : { memoryKey: input.memoryKey }),
      ...(input.priorArtifactId === undefined ? {} : { priorArtifactId: input.priorArtifactId }),
      ...(input.changeReason === undefined ? {} : { changeReason: input.changeReason }),
      ...(input.observedAt === undefined ? {} : { observedAt: input.observedAt }),
    });
  });
}

// Many memories in one call (Move 133). The reason it exists is not speed: it
// is that every write is one MCP call and some clients ask a person to approve
// each one, so a 1,252-record load became 1,252 taps and stalled at 39.
//
// Authorization does not change. Each entry is written by the same function a
// single call uses, under the same requester and the same grant; the batch
// decides only what order they go in and what happens when one refuses.
//
// The index is updated once at the end rather than once per entry. That made
// a hundred entries possible at all when each write rebuilt the whole corpus
// (about six hundred database round trips, nine tenths of them the rebuild);
// since slice W4a the end of a batch updates only the rows its events name.
export type BatchMemoryOutcome = {
  readonly index: number;
  readonly interactionId: string;
  readonly memoryKey: string | null;
  readonly outcome: 'created' | 'corrected' | 'existing' | 'refused' | 'unprocessed';
  readonly artifactId: string | null;
  readonly reason: string | null;
};

export type BatchMemoryResult = {
  readonly written: number;
  readonly refused: number;
  readonly unprocessed: number;
  readonly entries: readonly BatchMemoryOutcome[];
  readonly projectionState: 'ok' | 'degraded';
  readonly generationId: string | null;
};

export async function rememberBatchMana(input: {
  readonly stateDirectory: string;
  readonly entries: readonly {
    readonly interactionId: string;
    readonly memoryType: MemoryType;
    readonly text: string;
    readonly title?: string;
    readonly collectionIds?: readonly string[];
    readonly memoryKey?: string;
    readonly changeReason?: string;
    readonly audience?: MemoryAudience;
    readonly classification?: Classification;
  }[];
  readonly requester?: RequesterVector;
  readonly bounds?: Pick<RetrievalBounds, 'batchMemoryEntries' | 'batchMemoryBytes' | 'batchDeadlineMs'>;
  readonly now?: string;
}): Promise<BatchMemoryResult> {
  const bounds = input.bounds ?? DEFAULT_RETRIEVAL_BOUNDS;
  // A call past its bounds is refused whole: no part of it is worth starting.
  const refusal = batchRefusal(input.entries, bounds);
  if (refusal !== null) throw new Error(refusal);
  const admission = admitBatch(input.entries);
  const startedAt = Date.now();

  const outcomes = new Map<number, BatchMemoryOutcome>();
  for (const refused of admission.refused) {
    outcomes.set(refused.index, {
      index: refused.index, interactionId: refused.interactionId,
      memoryKey: input.entries[refused.index]?.memoryKey ?? null,
      outcome: 'refused', artifactId: null, reason: refused.reason,
    });
  }

  let deadlineReached = false;
  const noted = new Set<string>();
  for (const index of admission.admitted) {
    const entry = input.entries[index];
    if (entry === undefined) continue;
    const shared = {
      index, interactionId: entry.interactionId, memoryKey: entry.memoryKey ?? null,
    };
    // Stop cleanly rather than be killed by the function timeout with a
    // committed prefix and nothing to say about it.
    if (deadlineReached || Date.now() - startedAt >= bounds.batchDeadlineMs) {
      deadlineReached = true;
      outcomes.set(index, { ...shared, outcome: 'unprocessed', artifactId: null, reason: null });
      continue;
    }
    try {
      const stored = await rememberInteractionMana({
        stateDirectory: input.stateDirectory,
        interactionId: entry.interactionId, memoryType: entry.memoryType, text: entry.text,
        rebuildProjection: false,
        ...(input.requester === undefined ? {} : { requester: input.requester }),
        ...(input.now === undefined ? {} : { now: input.now }),
        ...(entry.title === undefined ? {} : { title: entry.title }),
        ...(entry.collectionIds === undefined ? {} : { collectionIds: entry.collectionIds }),
        ...(entry.memoryKey === undefined ? {} : { memoryKey: entry.memoryKey }),
        ...(entry.changeReason === undefined ? {} : { changeReason: entry.changeReason }),
        ...(entry.audience === undefined ? {} : { audience: entry.audience }),
        ...(entry.classification === undefined ? {} : { classification: entry.classification }),
      });
      outcomes.set(index, {
        ...shared, outcome: stored.outcome, artifactId: stored.artifactId, reason: null,
      });
    } catch (error) {
      // One entry the store will not take does not stop the rest (owner,
      // 2026-09-13). The reason is our own words, never the entry's text.
      outcomes.set(index, { ...shared, outcome: 'refused', artifactId: null, reason: batchReason(error) });
      // The answer names no code of the store, so the operator reads it here.
      const code = storeErrorCode(error);
      if (code !== null && !noted.has(code)) process.stderr.write(`Mana batch entry failed: code=${code}\n`);
      if (code !== null) noted.add(code);
    }
  }

  // One projection step for the whole call, and only when something was
  // written: the update of the written artifacts, which reads every event of
  // the batch, or the full rebuild after it (slice W4a).
  const written = [...outcomes.values()].filter((one) => one.outcome === 'created' || one.outcome === 'corrected');
  let projectionState: 'ok' | 'degraded' = 'ok';
  let generationId: string | null = null;
  if (written.length > 0) {
    const update = await withDatabase(input.stateDirectory, async (database) => updateProjection({
      database, actorPrincipal: localPrincipal(), now: input.now ?? new Date().toISOString(),
    })).catch((error: unknown) => ({ state: 'degraded' as const, error }));
    if (update.state === 'ok') {
      generationId = update.generationId;
    } else {
      // The memories are stored; only the derived view lags, and the caller is
      // told so rather than being invited to write them again.
      projectionState = 'degraded';
      process.stderr.write(`Mana batch rebuild degraded: ${batchCause(update.error)}\n`);
    }
    await memoryChangedMana(input.stateDirectory);
  }

  const entries = [...outcomes.values()].sort((left, right) => left.index - right.index);
  return {
    written: written.length,
    refused: entries.filter((one) => one.outcome === 'refused').length,
    unprocessed: entries.filter((one) => one.outcome === 'unprocessed').length,
    entries, projectionState, generationId,
  };
}

export async function listMemoriesMana(input: {
  readonly stateDirectory: string;
  readonly requester?: RequesterVector;
  readonly memoryType?: MemoryType;
  readonly state?: MemoryState;
  readonly memoryKey?: string;
  readonly memoryKeyPrefix?: string;
  readonly boundToSkillKey?: string;
  readonly boundToSkillRole?: string;
  readonly limit?: number;
  readonly now?: string;
  readonly collectionIds?: readonly string[];
  readonly after?: string;
  readonly changedSince?: string;
  // One person reads this store, so no answer names the readers.
  readonly readers?: Map<string, string>;
}): Promise<readonly ExplicitMemoryView[]> {
  return withDatabase(input.stateDirectory, async (database, paths) => {
    const now = input.now ?? new Date().toISOString();
    return await listExplicitMemories({
      database,
      blobStore: await createBlobStore(paths),
      requester: await operationRequester(database, input.requester, now),
      now,
      ...(input.memoryType === undefined ? {} : { memoryType: input.memoryType }),
      ...(input.state === undefined ? {} : { state: input.state }),
      ...(input.memoryKey === undefined ? {} : { memoryKey: input.memoryKey }),
      ...(input.memoryKeyPrefix === undefined ? {} : { memoryKeyPrefix: input.memoryKeyPrefix }),
      ...(input.boundToSkillKey === undefined ? {} : { boundToSkillKey: input.boundToSkillKey }),
      ...(input.boundToSkillRole === undefined ? {} : { boundToSkillRole: input.boundToSkillRole }),
      ...(input.limit === undefined ? {} : { limit: input.limit }),
      ...(input.collectionIds === undefined ? {} : { collectionIds: input.collectionIds }),
      ...(input.after === undefined ? {} : { after: input.after }),
      ...(input.changedSince === undefined ? {} : { changedSince: input.changedSince }),
    });
  });
}

// How many active learnings the requester may read, the glossary not counted.
// One person has no team, so the start text names none.
export async function teamNamesMana(_input: { readonly stateDirectory: string; readonly requester: RequesterVector }): Promise<readonly string[]> {
  return [];
}

export async function learningCountMana(input: {
  readonly stateDirectory: string; readonly requester: RequesterVector; readonly now: string;
  readonly collectionIds?: readonly string[];
}): Promise<number> {
  return withDatabase(input.stateDirectory, async (database) => readableMemoryCount({
    database, requester: input.requester, evaluatedAt: input.now, prefix: 'learning/', except: 'learning/glossary',
    ...(input.collectionIds === undefined ? {} : { collectionIds: input.collectionIds }),
  }));
}

// Every active memory of one key or key prefix, through the paged scan, so a
// standing family past one list page is read whole. `complete` is false when
// the scan stops at its page limit.
export async function listAllMemoriesMana(input: {
  readonly stateDirectory: string;
  readonly requester?: RequesterVector;
  readonly memoryKey?: string;
  readonly memoryKeyPrefix?: string;
  readonly now?: string;
  readonly collectionIds?: readonly string[];
}): ReturnType<typeof listAllExplicitMemories> {
  return withDatabase(input.stateDirectory, async (database, paths) => {
    const now = input.now ?? new Date().toISOString();
    return await listAllExplicitMemories({
      database,
      blobStore: await createBlobStore(paths),
      requester: await operationRequester(database, input.requester, now),
      now,
      ...(input.memoryKey === undefined ? {} : { memoryKey: input.memoryKey }),
      ...(input.memoryKeyPrefix === undefined ? {} : { memoryKeyPrefix: input.memoryKeyPrefix }),
      ...(input.collectionIds === undefined ? {} : { collectionIds: input.collectionIds }),
    });
  });
}

export async function explainMemoryMana(input: {
  readonly stateDirectory: string;
  readonly artifactId: string;
  readonly requester?: RequesterVector;
  readonly now?: string;
  readonly collectionIds?: readonly string[];
  readonly readers?: Map<string, string>;
}): Promise<ExplicitMemoryExplanation | null> {
  return withDatabase(input.stateDirectory, async (database, paths) => {
    const now = input.now ?? new Date().toISOString();
    return await explainExplicitMemory({
      database,
      blobStore: await createBlobStore(paths),
      artifactId: input.artifactId,
      requester: await operationRequester(database, input.requester, now),
      now,
      ...(input.collectionIds === undefined ? {} : { collectionIds: input.collectionIds }),
    });
  });
}

// Move 119: every active memory the requester may see, with the lifecycle
// facts the store already keeps, so a review can keep, merge, or retire.

export async function dismissMemoryMana(input: {
  readonly stateDirectory: string;
  readonly artifactId: string;
  readonly reason: string;
  readonly requester?: RequesterVector;
  readonly now?: string;
}): Promise<{ readonly dismissed: boolean }> {
  const dismissed = await withDatabase(input.stateDirectory, async (database, paths) => {
    const now = input.now ?? new Date().toISOString();
    const requester = await operationRequester(database, input.requester, now);
    await refuseOrgTaxonomyWrite(database, { priorArtifactId: input.artifactId });
    return await dismissExplicitMemory({
      database,
      blobStore: await createBlobStore(paths),
      artifactId: input.artifactId,
      reason: input.reason,
      requester,
      actorPrincipal: requester.identity.principalId,
      now,
    });
  });
  await memoryChangedMana(input.stateDirectory);
  return dismissed;
}

export async function getArtifactMana(input: {
  readonly stateDirectory: string;
  readonly artifactId: string;
  readonly level: ReadLevel;
  readonly requester?: RequesterVector;
  readonly now?: string;
  // Mana Memory keeps no link index, so a read carries no links.
  readonly links?: boolean;
}): Promise<ArtifactReadResult | null> {
  return withDatabase(input.stateDirectory, async (database, paths) => {
    const now = input.now ?? new Date().toISOString();
    const requester = await operationRequester(database, input.requester, now);
    const read = await readArtifact({
      database,
      blobStore: await createBlobStore(paths),
      artifactId: input.artifactId,
      level: input.level,
      requester,
      evaluatedAt: now,
    });
    return read;
  });
}

export async function explainArtifactMana(input: {
  readonly stateDirectory: string;
  readonly artifactId: string;
  readonly requester?: RequesterVector;
  readonly now?: string;
}): Promise<ArtifactAccessExplanation | null> {
  return withDatabase(input.stateDirectory, async (database, paths) => {
    const now = input.now ?? new Date().toISOString();
    return await explainArtifactAccess({
      database,
      artifactId: input.artifactId,
      requester: await operationRequester(database, input.requester, now),
      evaluatedAt: now,
    });
  });
}

export async function searchMana(input: {
  readonly stateDirectory: string;
  readonly query: string;
  readonly requester?: RequesterVector;
  readonly now?: string;
  readonly collectionIds?: readonly string[];
  // Move 119: an agent surface asks for a trace so the results it was handed
  // count as returned; the trace names artifacts, never text, and stays in
  // shadow mode like every other trace. The CLI and tests leave it unset.
  readonly trace?: { readonly selectedLimit: number };
  // Move 166: with a judgment chain the served window is ordered by judged
  // relevance; without one, or when nothing answers, the lexical order
  // stands. The judgment reaches the caller through onJudgment.
  readonly judge?: JudgmentDeps | undefined;
  readonly onJudgment?: ((judgment: SearchJudgment) => void) | undefined;
  // The question as numbers, from a caller that has them already.
  readonly meaning?: AskedMeaning;
  // Hears why the words decided alone, unless the person turned the meaning off.
  readonly onWordsAlone?: (why: string) => void;
  // Hears, in one sentence, how many memories the model has not read.
  readonly onUnread?: (line: string) => void;
  readonly readers?: { readonly limit: number; readonly words: Map<string, string> };
}): Promise<readonly SearchResult[]> {
  // Before the store opens: the model never holds it.
  const paths = await assertPrivateStateDirectory(input.stateDirectory);
  const meaning = input.meaning ?? await askedMeaning(paths.root, input.query, input.onWordsAlone, meaningStore(paths));
  const found = await withDatabase(input.stateDirectory, async (database) => {
    const now = input.now ?? new Date().toISOString();
    const requester = await operationRequester(database, input.requester, now);
    return await rankedSearch({
      database,
      query: input.query,
      requester,
      evaluatedAt: now,
      meaning,
      onReading: () => input.onWordsAlone?.('the model has not read all your memories yet'),
      onUnread: (count) => input.onUnread?.(`Memories that the model has not read, so only their own words find them: ${count}.`),
      ...(input.collectionIds === undefined ? {} : { collectionIds: input.collectionIds }),
    });
  });
  await startMeaning(paths.root, meaningStore(paths));
  return orderByJudgment(input, found);
}

// The Library (FRONT-02 §7.3): every keyed item the requester may read, as one
// tree. Memories come from the authorized list; records and skills enter as
// records/<key> and skills/<key> after an authorized read of their artifact.
// The walk behind the tree is the expensive half: one authorization check per
// memory, per record, and per skill. The rail asks for several levels while a
// person browses, and every level walks the same store, so the walk is held
// per requester and per store head: any write moves the head and the next
// read walks again. Per container, like the standing instructions.

// Moves 177 and 189: every current skill whose body the requester may read,
// with its description and its parts by path, for the roster an agent
// receives at connect. The body read is the authorization; a skill the
// requester cannot read is absent, not refused.
export async function skillRosterMana(input: {
  readonly stateDirectory: string;
  readonly requester?: RequesterVector;
  readonly now?: string;
}): Promise<readonly SkillRosterEntry[]> {
  return withDatabase(input.stateDirectory, async (database, paths) => {
    const now = input.now ?? new Date().toISOString();
    const requester = await operationRequester(database, input.requester, now);
    const blobStore = await createBlobStore(paths);
    const entries: SkillRosterEntry[] = [];
    for (const { version } of await listCurrentSkillVersions(database)) {
      if (version.skillVersionId === null) continue;
      const read = await readArtifact({ database, blobStore, artifactId: version.artifactId, level: 3, requester, evaluatedAt: now });
      if (read?.document == null) continue;
      const hostedAt = skillHostedAt(read.document.body);
      entries.push({
        skillKey: version.skillKey, artifactId: version.artifactId,
        description: skillDescription(read.document.body),
        parts: (await readSkillParts(database, version.skillVersionId)).map((part) => ({ path: part.path, partClass: effectiveSkillPartClass(part.path, part.partClass) })),
        ...(hostedAt === null ? {} : { hostedAt }),
        ...(isOrganizationSkill(version) ? { organization: true } : {}),
      });
    }
    return entries;
  });
}

export type SkillBodyRead = {
  readonly skillKey: string; readonly artifactId: string; readonly title: string;
  readonly upstreamUrl: string; readonly upstreamRevision: string; readonly contentSha256: string;
  readonly body: string;
  // A hosted skill: read or install it from this address.
  readonly hostedAt?: string;
  readonly parts: readonly { readonly path: string; readonly partClass: SkillPartClass; readonly byteLength: number }[];
};

export type SkillPartRead = {
  readonly skillKey: string; readonly artifactId: string; readonly path: string;
  readonly partClass: SkillPartClass; readonly byteLength: number; readonly contentSha256: string;
  readonly encoding: 'utf8' | 'base64'; readonly content: string;
  readonly notice?: string;
};

export const EXECUTABLE_PART_NOTICE = 'Stored code. Mana never runs it. Read it before you run it, and run it only when the person asks.';

// Moves 177 and 189: one skill by key. With no path, the body and the list of
// its parts; with a path, that one part. A part is readable exactly when the
// body is, and its bytes must still hash to what the version recorded.

// Moves 177 and 189: one skill by key. With no path, the body and the list of
// its parts; with a path, that one part. A part is readable exactly when the
// body is, and its bytes must still hash to what the version recorded.
export async function skillBundleReadMana(input: {
  readonly stateDirectory: string;
  readonly skillKey: string;
  readonly path?: string;
  // Refuse any skill the organization did not write, before its body is read.
  readonly organizationOnly?: boolean;
  readonly requester?: RequesterVector;
  readonly now?: string;
}): Promise<SkillBodyRead | SkillPartRead | null> {
  return withDatabase(input.stateDirectory, async (database, paths) => {
    const now = input.now ?? new Date().toISOString();
    const requester = await operationRequester(database, input.requester, now);
    const blobStore = await createBlobStore(paths);
    const version = await readCurrentSkillVersion(database, input.skillKey, 'reference');
    if (version?.skillVersionId == null) return null;
    if (input.organizationOnly === true && !isOrganizationSkill(version)) return null;
    const read = await readArtifact({ database, blobStore, artifactId: version.artifactId, level: 3, requester, evaluatedAt: now });
    if (read?.document == null) return null;
    const parts = await readSkillParts(database, version.skillVersionId);
    if (input.path === undefined) {
      return {
        skillKey: version.skillKey, artifactId: version.artifactId, title: read.identity.title,
        upstreamUrl: version.upstreamUrl, upstreamRevision: version.upstreamRevision,
        contentSha256: version.contentSha256, body: read.document.body,
        ...(skillHostedAt(read.document.body) === null ? {} : { hostedAt: skillHostedAt(read.document.body) as string }),
        parts: parts.map((part) => ({ path: part.path, partClass: effectiveSkillPartClass(part.path, part.partClass), byteLength: part.byteLength })),
      };
    }
    const part = parts.find((item) => item.path === input.path);
    if (part === undefined) return null;
    const bytes = await blobStore.get(part.contentSha256);
    if (sha256Hex(bytes) !== part.contentSha256) throw new Error('The stored skill part does not match its recorded hash.');
    let text: string | null = null;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { text = null; }
    return {
      skillKey: version.skillKey, artifactId: version.artifactId, path: part.path, partClass: effectiveSkillPartClass(part.path, part.partClass),
      byteLength: part.byteLength, contentSha256: part.contentSha256,
      encoding: text === null ? 'base64' : 'utf8',
      content: text ?? Buffer.from(bytes).toString('base64'),
      ...(effectiveSkillPartClass(part.path, part.partClass) === 'executable' ? { notice: EXECUTABLE_PART_NOTICE } : {}),
    };
  });
}

export type SkillMaterialization = {
  readonly skillKey: string;
  readonly directory: string;
  readonly written: readonly { readonly path: string; readonly contentSha256: string }[];
  // Code parts the walk left out because nobody named them.
  readonly withheldCode: readonly string[];
  // The written tree re-read and hashed: true when every written file matches
  // the version, and, when nothing was withheld, when the whole tree yields
  // the version's digest.
  readonly verified: boolean;
};

// Move 196: lay one stored skill out as a directory a host can load. The
// body is written as its original bytes, and every reference and asset part
// beside it; a code part is written only when its path is named in
// includeCode, never by the default walk. Nothing here runs a part. The
// written files are read back and hashed against the stored version.

// The keys an organization writes a skill under (2026-09-23): any lowercase
// name path but the family of the retired repository import, whose records
// the owner quarantined. `team/<name>` is the family for the team's own.
export const WRITABLE_SKILL_KEY = /^(?!akh2\/)[a-z0-9][a-z0-9-]{0,60}(?:\/[a-z0-9][a-z0-9-]{0,60}){0,2}$/u;

export const TEAM_SKILL_LICENSE = 'Organization-owned, authored in Mana';

export const HOSTED_SKILL_LICENSE = 'As published at its hosted address';

// A skill the organization wrote through Mana, stored in full or as a hosted
// reference. An imported public skill, and any other license, is not one. Pure.
export function isOrganizationSkill(version: { readonly license: string }): boolean {
  return version.license === TEAM_SKILL_LICENSE || version.license === HOSTED_SKILL_LICENSE;
}

export type SkillAuthoring = {
  readonly skillKey: string;
  readonly skillVersionId: string | null;
  readonly artifactId: string;
  readonly revision: string;
  readonly state: 'stored' | 'quarantined';
  readonly staticFindings: readonly string[];
  readonly hostedAt?: string;
};

// What an admin's agent writes (owner, 2026-09-23): a skill that lives
// nowhere else is stored in full, its body and its parts; a skill hosted
// somewhere (the docs site, a repository) is stored as a reference to that
// address, so the store never holds a copy that goes stale.
export type SkillContent =
  | { readonly kind: 'stored'; readonly body: string; readonly parts?: readonly { readonly path: string; readonly text: string }[] }
  | { readonly kind: 'hosted'; readonly hostedAt: string; readonly description: string };

// Move 178, moved to the agent over MCP on 2026-09-23: an admin writes a
// skill for the organization, or revises one. Creating refuses a key that
// exists and revising refuses one that does not, so neither silently does the
// other. The organization reads the result (the tenant segment); the static
// checks still quarantine an unsafe body; nothing executes it. The MCP tool
// registers only for an admin grant, and this checks again.

// Move 178, moved to the agent over MCP on 2026-09-23: an admin writes a
// skill for the organization, or revises one. Creating refuses a key that
// exists and revising refuses one that does not, so neither silently does the
// other. The organization reads the result (the tenant segment); the static
// checks still quarantine an unsafe body; nothing executes it. The MCP tool
// registers only for an admin grant, and this checks again.
export async function authorSkillMana(input: {
  readonly stateDirectory: string;
  readonly requester: RequesterVector;
  readonly skillKey: string;
  readonly content: SkillContent;
  readonly mode: 'create' | 'revise';
  readonly reason?: string;
  // Where the organization reads a stored skill: its Library.
  readonly libraryOrigin: string;
  readonly now?: string;
}): Promise<SkillAuthoring> {
  if (!isOrgAdmin(input.requester)) throw new Error('The requester cannot author a skill.');
  if (!WRITABLE_SKILL_KEY.test(input.skillKey)) throw new Error('A skill key is a lowercase name path, such as team/release-notes.');
  const reason = input.reason?.trim() ?? '';
  if (input.mode === 'revise' && reason === '') throw new Error('A revision needs a reason.');
  let body: string;
  let parts: SkillPartFile[] = [];
  let upstreamUrl: string;
  let hostedAt: string | undefined;
  if (input.content.kind === 'hosted') {
    let url: URL;
    try { url = new URL(input.content.hostedAt); } catch { throw new Error('A hosted skill needs an https address.'); }
    if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') throw new Error('A hosted skill needs an https address.');
    const description = input.content.description.trim();
    if (description === '' || description.length > 500) throw new Error('A hosted skill needs a one-sentence description.');
    hostedAt = url.href;
    upstreamUrl = url.href;
    body = skillReferenceCard({ name: input.skillKey.split('/').at(-1) ?? input.skillKey, description, hostedAt });
  } else {
    body = input.content.body.normalize('NFC');
    parts = (input.content.parts ?? []).map((part) => ({ path: part.path, bytes: new TextEncoder().encode(part.text) }));
    upstreamUrl = `${new URL(input.libraryOrigin).origin}/app/library/skills/${input.skillKey}`;
  }
  if (body.trim() === '' || Buffer.byteLength(body, 'utf8') > SKILL_MAXIMUM_BYTES) {
    throw new Error('A skill body is text of at most 1 MiB.');
  }
  return withDatabase(input.stateDirectory, async (database, paths) => {
    const now = input.now ?? new Date().toISOString();
    const actor = input.requester.identity.principalId;
    const current = await readCurrentSkillVersion(database, input.skillKey, 'reference');
    if (input.mode === 'create' && current !== null) throw new Error('A skill with this key exists; revise it instead.');
    if (input.mode === 'revise' && current === null) throw new Error('No skill has this key.');
    const history = await skillVersionShaHistory(database, input.skillKey, 'reference');
    const revision = `r${history.length + 1}`;
    const connected = await registerSourceConnection({
      database, source: registerSkillSource(actor, paths.tenant), actorPrincipal: actor, now,
    });
    await authorizeSourceConnection({ database, connectionId: connected.connectionId, actorPrincipal: actor, now });
    const version = await recordGovernedSkill({
      database, blobStore: await createBlobStore(paths), connectionId: connected.connectionId,
      skillKey: input.skillKey, role: 'reference', fileName: SKILL_BODY_PATH,
      bytes: new TextEncoder().encode(body), parts, upstreamUrl, upstreamRevision: revision,
      license: hostedAt === undefined ? TEAM_SKILL_LICENSE : HOSTED_SKILL_LICENSE, actorPrincipal: actor,
      actorAgent: input.requester.identity.actingAgent, now,
    });
    if (version.state === 'stored') {
      await createAccessSegment({ database, name: TENANT_SEGMENT_NAME, actorPrincipal: actor, now });
      // Slice W5b: the tenant segment and the projection update in one
      // transaction, as an import with segments.
      await settleSkillVersion(database, {
        version, collectionIds: [], segmentIds: [tenantSegmentId()], actorPrincipal: actor, now,
      });
    }
    return {
      skillKey: version.skillKey, skillVersionId: version.skillVersionId, artifactId: version.artifactId,
      revision, state: version.state, staticFindings: version.staticFindings,
      ...(hostedAt === undefined ? {} : { hostedAt }),
    };
  });
}

// The front summary (FRONT-02 §7.2): the matched artifacts the requester may
// read, sliced, handed to the configured light model once per (tenant, store
// head, query, authorized list). Not metered: nothing here appends an
// answer_metered event. A missing provider is a result, not an error.

// Mana Memory orders search results by their words (local/ranked-search.ts). The
// server tries this path only when the process names a model provider, and
// then serves the lexical order after this refusal.
export async function smartSearchMana(_input: {
  readonly stateDirectory: string;
  readonly query: string;
  readonly requester?: RequesterVector;
  readonly ollamaUrl?: string | undefined;
  readonly lmStudioUrl?: string | undefined;
  readonly modelProvider?: LocalModelOptions['modelProvider'];
  readonly embedModel?: string | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly now?: string;
  readonly collectionIds?: readonly string[];
  readonly judge?: JudgmentDeps | undefined;
  readonly onJudgment?: ((judgment: SearchJudgment) => void) | undefined;
  readonly readers?: { readonly limit: number; readonly words: Map<string, string> };
}): Promise<readonly SearchResult[]> {
  throw new Error('Mana Memory orders search results by their words.');
}

function contextBoundary(input: {
  readonly database: Awaited<ReturnType<typeof openDatabase>>;
  readonly blobStore: BlobStore;
  readonly requester: RequesterVector;
  readonly now: string;
  readonly chatModel?: string | undefined;
  readonly modelProvider?: LocalModelOptions['modelProvider']; readonly lmStudioUrl?: string | undefined;
}): ContextReadBoundary {
  const artifact = async (artifactId: string, level: ReadLevel) => readArtifact({
    database: input.database, blobStore: input.blobStore, artifactId, level,
    requester: input.requester, evaluatedAt: input.now,
  });
  return {
    artifact,
    readable: async (artifactIds) => readableArtifactIds({
      database: input.database, artifactIds, requester: input.requester, evaluatedAt: input.now,
    }),
    // Mana Memory writes no model summaries.
    summary: async () => null,
  };
}

async function withContext<T>(input: {
  readonly stateDirectory: string; readonly requester?: RequesterVector;
  readonly now?: string; readonly chatModel?: string | undefined;
  readonly modelProvider?: LocalModelOptions['modelProvider']; readonly lmStudioUrl?: string | undefined;
}, operation: (database: Awaited<ReturnType<typeof openDatabase>>, boundary: ContextReadBoundary) => Promise<T>): Promise<T> {
  return withDatabase(input.stateDirectory, async (database, paths) => {
    const now = input.now ?? new Date().toISOString();
    return await operation(database, contextBoundary({
      database, blobStore: await createBlobStore(paths),
      requester: await operationRequester(database, input.requester, now), now,
      ...(input.chatModel === undefined ? {} : { chatModel: input.chatModel }),
      ...(input.modelProvider === undefined ? {} : { modelProvider: input.modelProvider }),
      ...(input.lmStudioUrl === undefined ? {} : { lmStudioUrl: input.lmStudioUrl }),
    }));
  });
}

export async function listContextMana(input: {
  readonly stateDirectory: string; readonly uri: string; readonly requester?: RequesterVector;
  readonly now?: string; readonly chatModel?: string | undefined;
  readonly modelProvider?: LocalModelOptions['modelProvider']; readonly lmStudioUrl?: string | undefined;
}): Promise<ContextListing | null> {
  return withContext(input, async (database, boundary) => listContext({ database, uri: input.uri, boundary }));
}

export async function readContextMana(input: {
  readonly stateDirectory: string; readonly uri: string; readonly level: ContextRepresentationLevel;
  readonly requester?: RequesterVector; readonly now?: string; readonly chatModel?: string | undefined;
  readonly modelProvider?: LocalModelOptions['modelProvider']; readonly lmStudioUrl?: string | undefined;
}): Promise<ContextRepresentation | null> {
  return withContext(input, async (database, boundary) => readContext({
    database, uri: input.uri, level: input.level, boundary,
  }));
}

function hitWithinRoots(hit: SearchResult, roots: readonly string[]): boolean {
  if (roots.length === 0) return false;
  if (roots.some((root) => root.startsWith('akh://collections/'))) return true;
  const path = `akh://resources/${hit.source.type}/${hit.source.connectionId}/artifacts/${hit.artifactId}`;
  return roots.some((root) => path.startsWith(root)
    || root === `akh://families/${hit.artifactId}/`);
}

function explicitManaMoveUrl(query: string): string | null {
  const match = /^AKH project Move (\d{1,3})$/u.exec(query);
  if (match?.[1] === undefined) return null;
  return `akh-project://akh-project/move-${String(Number(match[1])).padStart(2, '0')}`;
}

function retrievalKnowledgeRole(sourceType: string): SearchResult['knowledgeRole'] {
  return sourceType === 'memory' ? 'memory' : sourceType === 'project' ? 'project'
    : sourceType === 'skill' ? 'skill' : 'resource';
}

export async function retrieveContextMana(input: {
  readonly stateDirectory: string;
  readonly query: string;
  readonly requestId?: string;
  readonly mode?: 'basic' | 'planned';
  readonly proposedPlan?: unknown;
  readonly admissionMode?: AdmissionMode;
  readonly requester?: RequesterVector;
  readonly now?: string;
  readonly collectionIds?: readonly string[];
  readonly tokenBudget?: number;
  readonly latencyBudgetMs?: number;
  // The same local model options the answer path already carries. With an
  // embedding provider the candidates come from hybrid search, as they do for
  // `mana_search`; without one, or when the provider fails, the lexical path
  // answers and the pack is what it was. Measured 2026-09-22 on 40 known-item
  // questions: lexical candidates put the right record in the pack for 10 of
  // 40, hybrid candidates for 33 of 40.
  readonly modelProvider?: LocalModelOptions['modelProvider'];
  readonly ollamaUrl?: string | undefined;
  readonly lmStudioUrl?: string | undefined;
  readonly embedModel?: string | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  // Move 167: with a judgment chain the candidates are ordered by judged
  // relevance before the pack spends its token budget on them. Measured
  // 2026-09-22: the pack held the record a question was written from for 4 of
  // 40 questions, because the budget was spent on whatever lexical rank put
  // first. Without a chain, or when nothing answers, the deterministic order
  // stands and the pack is exactly what it was.
  readonly judge?: JudgmentDeps | undefined;
  readonly onJudgment?: ((judgment: SearchJudgment) => void) | undefined;
}): Promise<{
  readonly plan: RetrievalPlan; readonly fallbackReason: string | null;
  readonly pack: ContextPack; readonly trace: RetrievalTrace;
  readonly consolidatedProjectRecords: null;
}> {
  const paths = await assertPrivateStateDirectory(input.stateDirectory);
  if (input.admissionMode === 'enforce') {
    throw new Error('Context admission enforcement is not available before the shadow gate passes.');
  }
  // Before the store opens: a store with no choice yet makes it, and a question does not.
  await chooseMeaning(paths.root, meaningStore(paths)).catch(() => undefined);
  return withDatabase(paths, async (database) => {
    const blobStore = await createBlobStore(paths);
    const now = input.now ?? new Date().toISOString();
    const requester = await operationRequester(database, input.requester, now);
    const requestId = input.requestId ?? `req_${sha256Hex(`akh:retrieval-request:v1:${now}:${input.query}`).slice(0, 32)}`;
    const collectionScope = input.collectionIds === undefined
      ? undefined : await resolveCollectionScope(database, input.collectionIds);
    const permittedRoots = input.collectionIds === undefined
      ? ['akh://resources/', 'akh://families/', 'akh://collections/']
      : input.collectionIds.map((id) => `akh://collections/${id}/`);
    const planned = retrievalPlan({
      requestId, requester, query: input.query, mode: input.mode ?? 'basic',
      permittedRoots,
      ...(input.latencyBudgetMs === undefined ? {} : { latencyBudgetMs: input.latencyBudgetMs }),
      ...(input.tokenBudget === undefined ? {} : { tokenBudget: input.tokenBudget }),
      ...(input.proposedPlan === undefined ? {} : { proposedPlan: input.proposedPlan }),
    });
    const authorizedReads = new Map<string, ArtifactReadResult>();
    const artifactRead = async (artifactId: string, level: ReadLevel) => {
      const result = await readArtifact({
        database, blobStore, artifactId, level, requester, evaluatedAt: now,
      });
      if (result !== null && result.document !== null) authorizedReads.set(artifactId, result);
      return result;
    };
    const held: { trace?: RetrievalTrace } = {};
    const pack = await assembleContextPack({
      plan: planned.plan, fallbackReason: planned.fallbackReason,
      admissionMode: input.admissionMode ?? 'shadow',
      search: async (query) => {
        const explicitUrl = explicitManaMoveUrl(query);
        // The same order as `mana_search`.
        const candidates = async (): Promise<readonly SearchResult[]> => rankedSearch({
          database, query, requester, evaluatedAt: now, meaning: await askedMeaning(paths.root, query),
          ...(input.collectionIds === undefined ? {} : { collectionIds: input.collectionIds }),
        });
        const found = (await candidates()).filter((hit) => hitWithinRoots(hit, planned.plan.allowedRoots)
          && (explicitUrl === null || (hit.source.type === 'project' && hit.sourceUrl === explicitUrl)));
        // The judgment orders what authorization already admitted. It adds no
        // candidate and removes none, so the pack can only spend its budget
        // in a different order.
        return found;
      },
      ...(planned.plan.allowedContextTypes.includes('source_family') ? { expand: async (seed: SearchResult) => {
        const family = await readArtifactFamily({
          database, artifactId: seed.artifactId, requester, evaluatedAt: now,
        });
        if (family === null || family.members.length < 2) return [];
        const results: SearchResult[] = [];
        for (const member of family.members) {
          if (member.artifactId === seed.artifactId) {
            results.push({
              ...seed,
              family: {
                rootArtifactId: family.rootArtifactId, label: member.label, relation: member.relation,
              },
            });
            continue;
          }
          const artifact = await artifactRead(member.artifactId, 4);
          if (artifact?.context === null || artifact?.context === undefined || artifact.evidence === null) continue;
          if (collectionScope !== undefined) {
            const membership = await database.query<{ artifact_id: string }>(
              `SELECT artifact_id FROM canon.collection_membership
               WHERE artifact_id = $1 AND removed_seq IS NULL
                 AND collection_id = ANY($2::text[]) LIMIT 1`, [member.artifactId, collectionScope],
            );
            if (membership.rows.length === 0) continue;
          }
          const summary = null;
          const candidate: SearchResult = {
            artifactId: member.artifactId, documentId: artifact.identity.documentId,
            title: member.title, excerpt: member.preview, sourceUrl: member.sourceUrl,
            contentKind: member.contentKind,
            knowledgeRole: retrievalKnowledgeRole(artifact.identity.sourceType), summary,
            source: {
              type: artifact.identity.sourceType, connectionId: artifact.context.connectionId,
              nativeUserId: artifact.context.nativeUserId,
            },
            provenance: artifact.evidence.provenance,
            family: {
              rootArtifactId: family.rootArtifactId, label: member.label, relation: member.relation,
            },
          };
          if (hitWithinRoots(candidate, planned.plan.allowedRoots)
            || planned.plan.allowedRoots.some((root) => root === `akh://families/${seed.artifactId}/`)) results.push(candidate);
        }
        return results;
      } } : {}),
      read: async (artifactId) => artifactRead(artifactId, 4),
      readBlocks: async (artifactIds) => readEvidenceBlocks({ database, artifactIds, requester, evaluatedAt: now }),
      // Mana Memory keeps no evidence feedback and stores no trace.
      usefulness: async () => new Map(),
      storeTrace: async (facts) => (held.trace = retrievalTrace({
        requestId: planned.plan.requestId,
        actorPrincipal: planned.plan.actorPrincipal,
        policyEpoch: planned.plan.policyEpoch,
        plan: planned.plan,
        fallbackReason: planned.fallbackReason,
        admissionMode: input.admissionMode ?? 'shadow',
        ...facts,
        createdAt: now,
      })).traceId,
    });
    const trace = held.trace;
    if (trace === undefined) throw new Error('The retrieval trace is not available.');
    // Mana Memory does not consolidate project records.
    const consolidatedProjectRecords = null;
    // Move 168: every item carries its stored label, including the family
    // members this function builds itself, because an answer written from
    // the pack sends nothing out when any item may not leave the account, and
    // an item without a label reads as one that may not.
    const unlabelled = pack.items.filter((item) => item.classification === undefined);
    const labels = new Map((await labelledBlocks(database, unlabelled)).map((item) => [item.artifactId, item.classification]));
    const labelledPack: ContextPack = unlabelled.length === 0 ? pack : {
      ...pack,
      items: pack.items.map((item) => {
        const classification = labels.get(item.artifactId);
        return item.classification !== undefined || classification === undefined ? item : { ...item, classification };
      }),
    };
    return {
      plan: planned.plan, fallbackReason: planned.fallbackReason, pack: labelledPack, trace,
      consolidatedProjectRecords,
    };
  });
}

// The texts of Mana Memory are for one person already (src/account/alone.ts).
// It has no organization and no switch: its own rules say when to store.
export async function servedRulesMana(_input: { readonly stateDirectory: string }): Promise<{ readonly alone: boolean; readonly unasked: boolean }> {
  return { alone: false, unasked: true };
}

// Storing fix S2 (2026-09-30): when the requester's principal last stored a
// memory that the requester may read, and how many it stored in the window,
// by agent. The collection envelope of a grant bounds it as it bounds a read.
export async function storedActivityMana(input: {
  readonly stateDirectory: string;
  readonly requester?: RequesterVector;
  readonly now: string;
  readonly collectionIds?: readonly string[];
  readonly windowDays?: number;
  readonly sessions: SessionScope;
}): Promise<StoredActivity> {
  return withDatabase(input.stateDirectory, async (database) => readStoredActivity(database, {
    requester: await operationRequester(database, input.requester, input.now), now: input.now, sessions: input.sessions,
    ...(input.collectionIds === undefined ? {} : { collectionIds: input.collectionIds }),
    ...(input.windowDays === undefined ? {} : { windowDays: input.windowDays }),
  }));
}

// The plan's meter (owner, 2026-09-23; one counter per surface since Move
// 206): one ledger event for one call that sent at least one model request.
// It names the surface, how many requests it sent, and whether the call
// failed, never the query. A failed call is recorded and counts nothing
// against the allowance (owner, 2026-09-24).

// The Mana plugin, slice C1 (2026-09-30): one MCP session opened by a grant,
// at most one for the grant in 10 minutes (src/mcp/session-opened.ts). The
// gate calls this only after it resolved the grant for the request.
const caughtUp = new Set<string>();

export async function recordMcpSessionOpenedMana(input: {
  readonly stateDirectory: string;
  readonly grantId: string;
  readonly principalId: string;
  readonly actingAgent: string;
  readonly now: string;
}): Promise<{ readonly recorded: boolean; readonly skipped?: 'lock timeout' }> {
  // Mana Memory sends no counts anywhere, so it keeps no session count.
  // The first session of a process brings the export folder up to date: the
  // process before it can have stopped between a change and its export. Over
  // HTTP each request opens a session, so the later ones export nothing.
  if (!caughtUp.has(input.stateDirectory)) {
    caughtUp.add(input.stateDirectory);
    await memoryChangedMana(input.stateDirectory);
  }
  return { recorded: false };
}

// One metered call on any surface (Move 206): refused at the plan's limit
// before it runs, then recorded when it sent a model request, as counted or
// as failed. A call fails when it throws, or when the surface reads its own
// result as a failure (a summary or an answer that reports the model
// unavailable or malformed). The meter never takes a result away: a write
// that fails is dropped. The caller decides what a refusal means.

// The tools that Mana Memory does not serve (docs/LOCAL-EDITION.md): each
// answers with its typed gap and makes no network request.
const gap = (tool: string) => async (_input: object): Promise<never> => {
  throw new EditionGap(tool);
};
export const recordEvidenceFeedbackMana = gap('mana_evidence_feedback');
// A skill bundle travels between a client and Mana Cloud only (#1129).
export async function skillBundlePullMana(_input: object): Promise<{
  readonly skillKey: string; readonly artifactId: string; readonly hostedAt?: string;
  readonly hostedPin?: { readonly revision: string; readonly digest: string } | null;
  readonly bundle?: BuiltSkillManifest & {
    readonly archive: Uint8Array; readonly files: readonly SkillBundleFile[]; readonly classes: ReadonlyMap<string, SkillPartClass>;
  };
} | null> {
  throw new EditionGap('mana_skill_pull');
}
export const uploadSkillArchiveMana = gap('mana_skill_upload');

export async function answerMana(_input: object): Promise<{ readonly model: string | null }> {
  throw new EditionGap('mana_answer');
}

// Mana Memory has no plan and no meter: a call runs as it is.
export async function meteredModelCallMana<T>(input: {
  readonly stateDirectory: string;
  readonly surface: MeteredSurface;
  readonly principalId: string;
  readonly actingAgent: string;
  readonly now: () => string;
  readonly action: () => Promise<T>;
  readonly failed?: (result: T) => boolean;
}): Promise<{ readonly status: 'ran'; readonly result: T } | { readonly status: 'limit'; readonly message?: string }> {
  return { status: 'ran', result: await input.action() };
}

export async function usageMeterMana(_input: {
  readonly stateDirectory: string;
  readonly now?: string;
}): Promise<StandingUsage | undefined> {
  return undefined;
}

// The judge of the person's own token, or none (local/judge.ts).
export async function judgeForTenantMana(input: {
  readonly stateDirectory: string;
  readonly chain: JudgmentDeps | undefined;
}): Promise<JudgmentDeps | undefined> {
  return localJudge(input.stateDirectory);
}

// Mana Memory has no plan and no memory ceiling: a write adds no line.
export async function memoryCeilingLineMana(_input: {
  readonly stateDirectory: string;
  readonly now?: string;
  readonly upgradeUrl?: string;
}): Promise<string | null> {
  return null;
}

// Creates the store and the two audiences of the person: the private segment
// and the tenant segment. A second run changes nothing.
export async function initializeMana(stateDirectory: string, now: string = new Date().toISOString()): Promise<StatePaths> {
  const paths = await initializeStateDirectory(stateDirectory);
  await withDatabase(paths, async (database) => {
    await createAccessSegment({ database, name: privateSegmentName(LOCAL_PERSON), actorPrincipal: LOCAL_PERSON, now });
    await createAccessSegment({ database, name: TENANT_SEGMENT_NAME, actorPrincipal: LOCAL_PERSON, now });
  });
  return paths;
}

// The actions of an agent of the person: read, store, correct, and write a
// skill, because the one person is the admin of the store.
export const LOCAL_AGENT_ACTIONS = ['search', 'get', 'history', 'explain', 'add', 'correct', ADMIN_ACTION] as const;
const LOCAL_AGENT_GRANT_YEARS = 5;

// One grant for one agent of the person. The agent reads both audiences up to
// confidential; restricted stays with the person (ACC-01).
// `mana agent remove` revokes the agent's grant, so the ledger shows the
// access ended (CLAUDE.md: record each mutation of canonical data).
export async function revokeLocalAgentMana(input: {
  readonly stateDirectory: string; readonly grantId: string; readonly now?: string;
}): Promise<{ readonly revoked: boolean }> {
  return withDatabase(input.stateDirectory, async (database) => revokeLocalGrant({
    database, grantId: input.grantId, actorPrincipal: LOCAL_PERSON, now: input.now ?? new Date().toISOString(),
  }));
}

export async function grantLocalAgentMana(input: {
  readonly stateDirectory: string; readonly actingAgent: string; readonly now?: string;
}): Promise<AccessGrant> {
  return withDatabase(input.stateDirectory, async (database) => {
    const now = input.now ?? new Date().toISOString();
    const expiresAt = new Date(Date.parse(now) + LOCAL_AGENT_GRANT_YEARS * 365 * 24 * 60 * 60_000).toISOString();
    return await grantPrincipalAccess({
      database, principalId: LOCAL_PERSON, actingAgent: input.actingAgent,
      scopes: [privateSegmentId(LOCAL_PERSON), tenantSegmentId()],
      expiresAt, actorPrincipal: LOCAL_PERSON, now, allowedActions: LOCAL_AGENT_ACTIONS,
      fieldClearance: Object.fromEntries(Object.entries(DEFAULT_LOCAL_FIELD_CLEARANCE).map(([field, position]) => [
        field, { ...position, maximumClassification: 'confidential' as const },
      ])),
    });
  });
}

// The whole walk of the event ledger. A write walks only the events after
// its checkpoint; this walk also covers the events before it.
export async function verifyLedgerMana(input: { readonly stateDirectory: string }): Promise<ReturnType<typeof walkStoredLedger>> {
  return withDatabase(input.stateDirectory, async (database) => walkStoredLedger(database));
}
