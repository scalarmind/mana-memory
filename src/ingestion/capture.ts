import { SKILL_MAXIMUM_PARTS, SKILL_PART_MAXIMUM_BYTES, skillPartClass } from '../knowledge/skill-bundle.ts';
import type { DatabaseTransaction } from '../storage/database.ts';
import { deriveArtifactIdentity, sha256Hex } from '../knowledge/artifact-identity.ts';
import { evidenceBlocksForDocument, normalizeDocument } from '../knowledge/document.ts';
import { checkContent, cleanTitle, TITLE_REFUSAL, titleFindings, type SecurityVerdict } from '../security/content-checks.ts';
import type { NormalizedXArtifact } from '../source/x-normalize.ts';
import { removeUnnamedBlobsQuietly, storeBlobs, type CleanupDatabase } from '../storage/blob-cleanup.ts';
import type { BlobStore } from '../storage/blob-store.ts';
import {
  appendEvent, lockTenantLedger, markArtifactsQuarantined, quarantineClosureArtifactIds,
} from '../storage/repository.ts';
import { planMayRefuseMemory, refuseMemoryPastPlan } from '../account/plan.ts';
import { currentPolicyEpoch } from '../authorization/evaluation.ts';
import { refuseRestrictedSourceAudience } from '../authorization/taxonomy.ts';

const DELETED_MATCH = 'The content matches a deleted record; the record stays deleted (Move 214).';

export type CaptureOutcome = {
  readonly nativeId: string;
  readonly outcome: 'captured' | 'duplicate' | 'identity_conflict' | 'quarantined';
  readonly artifactId: string | null;
};

export type NormalizedArtifact = Omit<NormalizedXArtifact, 'role' | 'contentType'> & {
  readonly role: 'bookmarked' | 'expansion_target' | 'captured';
  readonly relations: NormalizedXArtifact['relations'];
  readonly contentType: string;
  readonly parentArtifactId?: string;
  readonly maximumBytes?: number;
  // The full normalized text that the content checks read (front matter,
  // title, and body). Absent means the body.
  readonly checkedText?: string;
  readonly collectionIds?: readonly string[];
  readonly accessSegmentIds?: readonly string[];
  readonly securityDisposition?: 'quarantine' | 'reject';
  // Drift signals the source offered at capture (REV-03 C-5): the HTTP
  // validators and the verified status. Absent means unknown.
  readonly sourceValidators?: {
    readonly etag: string | null;
    readonly lastModified: string | null;
    readonly verifiedAt: string;
  };
  // The sensitivity label computed by code at write time (Move 69). Absent
  // means the default level.
  readonly label?: {
    readonly classification: 'public' | 'internal' | 'confidential' | 'restricted';
    readonly source: 'default' | 'inherited' | 'requested' | 'detector';
  };
  readonly sessionMessageRecord?: {
    readonly sessionId: string;
    readonly ordinal: number;
    readonly role: 'user' | 'assistant' | 'tool_call' | 'tool_result';
    readonly toolName: string | null;
    readonly toolCallId: string | null;
    readonly actorPrincipal: string;
  };
  readonly memoryRecord?: {
    readonly memoryKey: string | null;
    readonly memoryType: 'event' | 'preference' | 'entity_state' | 'case';
    readonly sourceArtifactId: string;
    readonly evidenceBlockIds: readonly string[];
    readonly creatorPrincipal: string;
    readonly observedAt: string;
    readonly validFrom: string;
    readonly validUntil: string | null;
    readonly priorArtifactId: string | null;
    readonly changeReason: string | null;
    readonly initialState?: 'active' | 'proposed';
    readonly extractionModel?: string | null;
    readonly promptVersion?: string | null;
    readonly confidence?: 'explicit' | 'low' | 'medium' | 'high';
  };
  readonly projectRecord?: {
    readonly recordKey: string;
    readonly revisionNumber: number;
    readonly expectedParentRevisionId: string | null;
    readonly commitReason: string;
    readonly creatorPrincipal: string;
  };
  readonly skillRecord?: {
    readonly skillKey: string;
    readonly role: 'reference' | 'adaptation';
    readonly referenceArtifactId: string | null;
    readonly upstreamUrl: string;
    readonly upstreamRevision: string;
    readonly license: string;
    readonly contentSha256: string;
    readonly changeSummary: string | null;
    readonly staticFindings: readonly string[];
    readonly creatorPrincipal: string;
    // The current version that the write was made from; null for a new key.
    readonly priorVersionId?: string | null;
    // The bundle's parts beside the body (Move 187); their bytes are already
    // in the blob store, and contentSha256 is then the manifest digest.
    readonly parts?: readonly {
      readonly path: string; readonly partClass: string;
      readonly contentSha256: string; readonly byteLength: number;
    }[];
  };
};

type Prepared = NormalizedArtifact & {
  readonly blobSha256: string;
  readonly byteCount: number;
  readonly securityVerdict: SecurityVerdict;
};

type ProjectRevisionEvent = {
  readonly event: Awaited<ReturnType<typeof appendEvent>>;
  readonly revisionId: string;
  readonly parentArtifactId: string | null;
};

type SkillVersionEvent = {
  readonly event: Awaited<ReturnType<typeof appendEvent>>;
  readonly skillVersionId: string;
};

async function attachArtifactScope(
  transaction: DatabaseTransaction,
  item: Prepared,
  artifactId: string,
  input: { readonly actorPrincipal: string; readonly actorAgent: string | null; readonly now: string },
): Promise<void> {
  const collectionIds = [...new Set(item.collectionIds ?? [])].sort();
  const segmentIds = [...new Set(item.accessSegmentIds ?? [])].sort();
  if (collectionIds.length > 20 || collectionIds.some((id) => !/^col_[0-9a-f]{24}$/u.test(id))) {
    throw new Error('The artifact collection scope is not valid.');
  }
  if (segmentIds.length > 20 || segmentIds.some((id) => !/^seg_[0-9a-f]{24}$/u.test(id))) {
    throw new Error('The artifact access scope is not valid.');
  }
  if (collectionIds.length > 0) {
    const available = await transaction.query<{ collection_id: string }>(
      'SELECT collection_id FROM canon.collection WHERE collection_id = ANY($1::text[]) AND archived_seq IS NULL',
      [collectionIds],
    );
    if (available.rows.length !== collectionIds.length) throw new Error('The artifact collection scope is not available.');
  }
  if (segmentIds.length > 0) {
    const available = await transaction.query<{ segment_id: string }>(
      'SELECT segment_id FROM canon.access_segment WHERE segment_id = ANY($1::text[]) AND archived_seq IS NULL',
      [segmentIds],
    );
    if (available.rows.length !== segmentIds.length) throw new Error('The artifact access scope is not available.');
  }
  const epoch = await currentPolicyEpoch(transaction);
  for (const collectionId of collectionIds) {
    const event = await appendEvent(transaction, {
      type: 'collection_membership_added',
      payload: { collection_id: collectionId, artifact_id: artifactId },
      recordedAt: input.now, validFrom: input.now, actorPrincipal: input.actorPrincipal,
      actorAgent: input.actorAgent, policyEpoch: epoch,
    });
    await transaction.query(
      `INSERT INTO canon.collection_membership(collection_id, artifact_id, added_seq)
       VALUES ($1, $2, $3)`,
      [collectionId, artifactId, event.sequence],
    );
  }
  if (segmentIds.length > 0) {
    const event = await appendEvent(transaction, {
      type: 'artifact_access_segments_changed',
      payload: { artifact_id: artifactId, segment_ids: segmentIds },
      recordedAt: input.now, validFrom: input.now, actorPrincipal: input.actorPrincipal,
      actorAgent: input.actorAgent, policyEpoch: epoch,
    });
    for (const segmentId of segmentIds) {
      await transaction.query(
        `INSERT INTO canon.artifact_access_segment(artifact_id, segment_id, assigned_seq)
         VALUES ($1, $2, $3)`,
        [artifactId, segmentId, event.sequence],
      );
    }
  }
}

// The agent is the acting agent of the writer's grant, or null for a write
// that no agent made (the local command line).
async function beginSkillVersion(
  transaction: DatabaseTransaction,
  item: Prepared,
  artifactId: string,
  agent: string | null,
  now: string,
): Promise<SkillVersionEvent> {
  const record = item.skillRecord;
  if (record === undefined) throw new Error('The skill version is absent.');
  if (!/^[a-z0-9][a-z0-9/-]{0,159}$/u.test(record.skillKey)
    || record.creatorPrincipal.trim() === ''
    || record.upstreamRevision.trim() !== record.upstreamRevision
    || record.upstreamRevision.length < 1 || record.upstreamRevision.length > 256
    || record.license.trim() !== record.license || record.license.length < 1 || record.license.length > 128
    || !/^[0-9a-f]{64}$/u.test(record.contentSha256)
    || (record.role === 'reference') !== (record.referenceArtifactId === null)
    || (record.role === 'adaptation' && record.changeSummary === null)) {
    throw new Error('The governed skill version is not valid.');
  }
  let upstream: URL;
  try { upstream = new URL(record.upstreamUrl); } catch { throw new Error('The skill upstream URL is not valid.'); }
  if (upstream.protocol !== 'https:') throw new Error('The skill upstream URL must use HTTPS.');
  if (record.changeSummary !== null && (record.changeSummary.trim() !== record.changeSummary
    || record.changeSummary.length < 1 || record.changeSummary.length > 500)) {
    throw new Error('The skill change summary is not valid.');
  }
  const parts = record.parts ?? [];
  if (parts.length > SKILL_MAXIMUM_PARTS || new Set(parts.map((part) => part.path)).size !== parts.length
    || !parts.every((part) => skillPartClass(part.path) === part.partClass
      && /^[0-9a-f]{64}$/u.test(part.contentSha256)
      && Number.isInteger(part.byteLength) && part.byteLength >= 0 && part.byteLength <= SKILL_PART_MAXIMUM_BYTES)) {
    throw new Error('The governed skill parts are not valid.');
  }
  if (record.referenceArtifactId !== null) {
    const reference = await transaction.query<{ artifact_id: string }>(
      `SELECT version.artifact_id FROM canon.skill_version version
       JOIN canon.artifact artifact ON artifact.artifact_id = version.artifact_id
       WHERE version.artifact_id = $1 AND version.role = 'reference'
         AND artifact.lifecycle_state = 'PUBLISHED'
         AND artifact.security_status <> 'QUARANTINED' AND artifact.deleted_seq IS NULL`,
      [record.referenceArtifactId],
    );
    if (reference.rows[0] === undefined || record.referenceArtifactId === artifactId) {
      throw new Error('The governed skill reference is not available.');
    }
  }
  const epoch = await currentPolicyEpoch(transaction);
  const event = await appendEvent(transaction, {
    type: record.role === 'reference' ? 'skill_reference_imported' : 'skill_adaptation_recorded',
    payload: {
      artifact_id: artifactId, skill_key: record.skillKey, role: record.role,
      reference_artifact_id: record.referenceArtifactId, upstream_url: record.upstreamUrl,
      upstream_revision: record.upstreamRevision, license: record.license,
      // The change summary stays out of the ledger; the skill version holds it.
      content_sha256: record.contentSha256, static_findings: record.staticFindings,
      // The manifest is part of the ledger event, so the parts of a version
      // are recorded with the mutation that stored them.
      ...(parts.length === 0 ? {} : {
        parts: parts.map((part) => ({
          path: part.path, part_class: part.partClass, content_sha256: part.contentSha256, byte_length: part.byteLength,
        })),
      }),
    },
    recordedAt: now, validFrom: now, actorPrincipal: record.creatorPrincipal,
    actorAgent: agent, policyEpoch: epoch,
  });
  return {
    event,
    skillVersionId: `skv_${sha256Hex(`akh:skill-version:v1:${event.hash}`).slice(0, 40)}`,
  };
}

async function finishSkillVersion(
  transaction: DatabaseTransaction,
  item: Prepared,
  artifactId: string,
  version: SkillVersionEvent,
  now: string,
): Promise<void> {
  const record = item.skillRecord;
  if (record === undefined) throw new Error('The skill version is absent.');
  await transaction.query(
    `INSERT INTO canon.skill_version(
      skill_version_id, skill_key, role, artifact_id, reference_artifact_id,
      upstream_url, upstream_revision, license, content_sha256, change_summary,
      static_findings, creator_principal, created_seq, created_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
    [version.skillVersionId, record.skillKey, record.role, artifactId,
      record.referenceArtifactId, record.upstreamUrl, record.upstreamRevision,
      record.license, record.contentSha256, record.changeSummary,
      record.staticFindings, record.creatorPrincipal, version.event.sequence, now],
  );
  const parts = record.parts ?? [];
  if (parts.length > 0) {
    await transaction.query(
      `INSERT INTO canon.skill_part(skill_version_id, path, part_class, content_sha256, byte_length)
       SELECT $1, p.path, p.part_class, p.content_sha256, p.byte_length
         FROM jsonb_to_recordset($2::jsonb) AS p(path text, part_class text, content_sha256 text, byte_length integer)`,
      [version.skillVersionId, JSON.stringify(parts.map((part) => ({
        path: part.path, part_class: part.partClass, content_sha256: part.contentSha256, byte_length: part.byteLength,
      })))],
    );
  }
  if (record.referenceArtifactId !== null) {
    await transaction.query(
      `INSERT INTO canon.provenance_edge(
        from_kind, from_id, to_kind, to_id, edge_type, created_seq
      ) VALUES ('artifact', $1, 'artifact', $2, 'adapted_from', $3)
      ON CONFLICT DO NOTHING`,
      [artifactId, record.referenceArtifactId, version.event.sequence],
    );
  }
}

async function currentSkill(transaction: DatabaseTransaction, record: NonNullable<Prepared['skillRecord']>) {
  return (await transaction.query<{ skill_version_id: string; content_sha256: string }>(
    `SELECT skill_version_id, content_sha256 FROM canon.skill_version WHERE skill_key = $1 AND role = $2
     ORDER BY created_seq DESC LIMIT 1`, [record.skillKey, record.role],
  )).rows[0];
}

// Whether a skill write whose bytes are stored already is still a change: a
// later version is current, so the write brings the earlier text back.
async function isEarlierSkillVersion(transaction: DatabaseTransaction, record: NonNullable<Prepared['skillRecord']>): Promise<boolean> {
  const current = await currentSkill(transaction, record);
  return current !== undefined && current.content_sha256 !== record.contentSha256;
}

async function beginProjectRevision(
  transaction: DatabaseTransaction,
  item: Prepared,
  artifactId: string,
  now: string,
): Promise<ProjectRevisionEvent> {
  const record = item.projectRecord;
  if (record === undefined) throw new Error('The project record revision is absent.');
  if (!/^[a-z0-9][a-z0-9/-]{0,159}$/u.test(record.recordKey)
    || !Number.isInteger(record.revisionNumber) || record.revisionNumber < 1
    || record.commitReason.trim() !== record.commitReason || record.commitReason.length < 1
    || record.commitReason.length > 500 || record.creatorPrincipal.trim() === '') {
    throw new Error('The project record revision is not valid.');
  }
  const current = await transaction.query<{
    revision_id: string; revision_number: number; artifact_id: string;
  }>(
    `SELECT revision_id, revision_number, artifact_id
     FROM canon.project_record_revision WHERE record_key = $1
     ORDER BY revision_number DESC LIMIT 1 FOR UPDATE`,
    [record.recordKey],
  );
  const parent = current.rows[0];
  const expectedNumber = parent === undefined ? 1 : Number(parent.revision_number) + 1;
  const actualParent = parent?.revision_id ?? null;
  if (record.revisionNumber !== expectedNumber || record.expectedParentRevisionId !== actualParent) {
    throw new Error('The project record changed after the expected parent revision.');
  }
  const event = await appendEvent(transaction, {
    type: parent === undefined ? 'project_record_created' : 'project_record_rectified',
    // The commit reason stays out of the ledger; the revision row holds it.
    payload: {
      record_key: record.recordKey,
      revision_number: record.revisionNumber,
      artifact_id: artifactId,
      parent_revision_id: actualParent,
    },
    recordedAt: now,
    validFrom: now,
    actorPrincipal: record.creatorPrincipal,
    actorAgent: null,
    policyEpoch: 1n,
  });
  return {
    event,
    revisionId: `prv_${sha256Hex(`akh:project-revision:v1:${event.hash}`).slice(0, 40)}`,
    parentArtifactId: parent?.artifact_id ?? null,
  };
}

async function finishProjectRevision(
  transaction: DatabaseTransaction,
  item: Prepared,
  artifactId: string,
  revision: ProjectRevisionEvent,
  now: string,
): Promise<void> {
  const record = item.projectRecord;
  if (record === undefined) throw new Error('The project record revision is absent.');
  await transaction.query(
    `INSERT INTO canon.project_record_revision(
      revision_id, record_key, revision_number, artifact_id, parent_revision_id,
      commit_reason, creator_principal, created_seq, created_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [revision.revisionId, record.recordKey, record.revisionNumber, artifactId,
      record.expectedParentRevisionId, record.commitReason, record.creatorPrincipal,
      revision.event.sequence, now],
  );
  if (revision.parentArtifactId === null || revision.parentArtifactId === artifactId) return;
  const memberships = await transaction.query<{ collection_id: string }>(
    `SELECT collection_id FROM canon.collection_membership
     WHERE artifact_id = $1 AND removed_seq IS NULL ORDER BY collection_id`,
    [revision.parentArtifactId],
  );
  for (const membership of memberships.rows) {
    const exists = await transaction.query<{ collection_id: string }>(
      `SELECT collection_id FROM canon.collection_membership
       WHERE collection_id = $1 AND artifact_id = $2 AND removed_seq IS NULL`,
      [membership.collection_id, artifactId],
    );
    if (exists.rows[0] !== undefined) continue;
    const event = await appendEvent(transaction, {
      type: 'collection_membership_added',
      payload: {
        collection_id: membership.collection_id,
        artifact_id: artifactId,
        inherited_from_artifact_id: revision.parentArtifactId,
      },
      recordedAt: now,
      validFrom: now,
      actorPrincipal: record.creatorPrincipal,
      actorAgent: null,
      policyEpoch: 1n,
    });
    await transaction.query(
      `INSERT INTO canon.collection_membership(collection_id, artifact_id, added_seq)
       VALUES ($1, $2, $3)`,
      [membership.collection_id, artifactId, event.sequence],
    );
  }
  const priorSegments = await transaction.query<{ segment_id: string }>(
    `SELECT segment_id FROM canon.artifact_access_segment
     WHERE artifact_id = $1 AND replaced_seq IS NULL ORDER BY segment_id`,
    [revision.parentArtifactId],
  );
  if (priorSegments.rows.length === 0) return;
  const currentSegments = await transaction.query<{ segment_id: string }>(
    `SELECT segment_id FROM canon.artifact_access_segment
     WHERE artifact_id = $1 AND replaced_seq IS NULL ORDER BY segment_id`,
    [artifactId],
  );
  const held = new Set(currentSegments.rows.map((row) => row.segment_id));
  const missing = priorSegments.rows.map((row) => row.segment_id).filter((segmentId) => !held.has(segmentId));
  if (missing.length === 0) return;
  const event = await appendEvent(transaction, {
    type: 'artifact_access_segments_changed',
    payload: {
      artifact_id: artifactId,
      segment_ids: priorSegments.rows.map((row) => row.segment_id),
      inherited_from_artifact_id: revision.parentArtifactId,
    },
    recordedAt: now,
    validFrom: now,
    actorPrincipal: record.creatorPrincipal,
    actorAgent: null,
    policyEpoch: 1n,
  });
  for (const segmentId of missing) {
    await transaction.query(
      `INSERT INTO canon.artifact_access_segment(artifact_id, segment_id, assigned_seq)
       VALUES ($1, $2, $3)`,
      [artifactId, segmentId, event.sequence],
    );
  }
}

// Another write came between the read that this write is made from and its
// transaction. This write stored nothing, and the same call can succeed now.
export class ConcurrentWrite extends Error {}
// That other write took the memory key, or superseded the prior.
export class MemoryKeyRace extends ConcurrentWrite {}
// That other write stored a version of the skill key.
export class SkillKeyRace extends ConcurrentWrite {}

export async function captureArtifacts(input: {
  readonly database: CleanupDatabase;
  readonly blobStore: BlobStore;
  readonly connectionId: string;
  readonly artifacts: readonly NormalizedArtifact[];
  readonly actorPrincipal: string;
  readonly actorAgent?: string | null;
  readonly now: string;
  // Files that a row of this write names beside the artifacts: skill parts.
  readonly attachedFiles?: readonly Uint8Array[];
  // The last step of the transaction, under the ledger lock: an error here
  // stores nothing.
  readonly beforeCommit?: (transaction: DatabaseTransaction, outcomes: readonly CaptureOutcome[]) => Promise<void>;
}): Promise<readonly CaptureOutcome[]> {
  // Every artifact is checked before the first byte is stored: a memory that
  // is refused for its title leaves no evidence behind.
  const checked = input.artifacts.map((artifact) => {
    // The title in its stored form. An absent one comes from the body.
    const title = cleanTitle(artifact.documentInput.title ?? '');
    const securityVerdict = checkContent({
      bytes: artifact.bytes,
      text: artifact.checkedText ?? artifact.body,
      title,
      links: artifact.documentInput.links,
      nativeSensitive: artifact.nativeSensitive,
      ...(artifact.maximumBytes === undefined ? {} : { maximumBytes: artifact.maximumBytes }),
    });
    if (securityVerdict.status === 'quarantined' && artifact.securityDisposition === 'reject') {
      throw new Error(titleFindings(title).length > 0 ? TITLE_REFUSAL
        : 'The artifact failed the pre-persistence security check.');
    }
    return { artifact, securityVerdict };
  });
  // The same rule for a memory past the plan: it is refused before its bytes
  // are stored. The check under the ledger lock below decides.
  if (planMayRefuseMemory(input.now) && input.artifacts.some(({ memoryRecord: memory }) => memory !== undefined
    && memory.priorArtifactId === null && (memory.initialState ?? 'active') === 'active')) {
    await input.database.transaction(async (transaction) => refuseMemoryPastPlan(transaction, input.now));
  }
  const files = new Map<string, Uint8Array>();
  const prepared: Prepared[] = checked.map(({ artifact, securityVerdict }) => {
    const blobSha256 = sha256Hex(artifact.bytes);
    files.set(blobSha256, artifact.bytes);
    return { ...artifact, blobSha256, byteCount: artifact.bytes.byteLength, securityVerdict };
  });
  for (const bytes of input.attachedFiles ?? []) files.set(sha256Hex(bytes), bytes);
  // A refused write names none of its files. A write that matched a stored
  // artifact, or that was held, can leave some unnamed too.
  const removeUnnamed = () => removeUnnamedBlobsQuietly({
    database: input.database, blobStore: input.blobStore, hashes: files.keys(),
  });
  let outcomes: readonly CaptureOutcome[];
  try {
    outcomes = await captureInTransaction(input, prepared, files);
  } catch (error) {
    await removeUnnamed();
    throw error;
  }
  if (outcomes.some((one) => one.outcome !== 'captured')) await removeUnnamed();
  return outcomes;
}

async function captureInTransaction(
  input: Parameters<typeof captureArtifacts>[0], prepared: readonly Prepared[], files: ReadonlyMap<string, Uint8Array>,
): Promise<readonly CaptureOutcome[]> {
  return input.database.transaction(async (transaction) => {
    // The session tenant scopes identity v2. The same fail-closed fact
    // feeds the tenant_id column default; an unbound session refuses.
    const boundTenant = await transaction.query<{ tenant: string | null }>(
      "SELECT NULLIF(current_setting('app.tenant_id', true), '') AS tenant",
    );
    const tenantId = boundTenant.rows[0]?.tenant ?? null;
    if (tenantId === null) {
      throw new Error('The capture transaction has no session tenant.');
    }
    // Before the ledger lock, so no other write of the tenant waits on the
    // blob store.
    await storeBlobs(transaction, input.blobStore, files);
    // The ledger lock comes before the session row lock and the project
    // record row lock below, in the order of every writer that appends
    // first (slice X1).
    await lockTenantLedger(transaction);
    const outcomes: CaptureOutcome[] = [];
    const artifactByNativeId = new Map<string, { artifactId: string; createdSeq: bigint }>();
    for (const item of prepared) {
      if (item.projectRecord !== undefined && item.skillRecord !== undefined) {
        throw new Error('An artifact cannot be a project record and a skill version.');
      }
      const identity = deriveArtifactIdentity({
        blobSha256: item.blobSha256,
        bytes: item.byteCount,
        dedupe: item.dedupe,
        tenantId,
      });
      // The v1 form matches rows stored before the multi-tenant key move;
      // new rows always mint v2.
      const legacyIdentity = deriveArtifactIdentity({
        blobSha256: item.blobSha256,
        bytes: item.byteCount,
        dedupe: item.dedupe,
      });
      const verdict = item.securityVerdict;
      const quarantined = verdict.status === 'quarantined';
      const priorSkill = item.skillRecord?.priorVersionId;
      if (item.skillRecord !== undefined && priorSkill !== undefined
        && ((await currentSkill(transaction, item.skillRecord))?.skill_version_id ?? null) !== priorSkill) {
        throw new SkillKeyRace('The skill key holds another current version.');
      }
      if (item.sessionMessageRecord !== undefined) {
        const session = await transaction.query<{ status: string; actor_principal: string }>(
          `SELECT status, actor_principal FROM canon.agent_session
           WHERE session_id = $1 FOR UPDATE`, [item.sessionMessageRecord.sessionId],
        );
        if (session.rows[0]?.status !== 'open'
          || session.rows[0]?.actor_principal !== item.sessionMessageRecord.actorPrincipal) {
          throw new Error('The agent session is not available for a message.');
        }
        const next = await transaction.query<{ ordinal: number | null }>(
          'SELECT max(ordinal) AS ordinal FROM canon.session_message WHERE session_id = $1',
          [item.sessionMessageRecord.sessionId],
        );
        if (Number(next.rows[0]?.ordinal ?? -1) + 1 !== item.sessionMessageRecord.ordinal) {
          throw new ConcurrentWrite('The agent session message order is not valid.');
        }
      }
      const native = await transaction.query<{
        artifact_id: string;
        dedupe_hash: string;
        security_status: 'CLEAN' | 'QUARANTINED';
      }>(
        `SELECT artifact_id, dedupe_hash, security_status FROM canon.source_record
         WHERE connection_id = $1 AND source_native_id = $2`,
        [input.connectionId, item.nativeId],
      );
      const nativeRow = native.rows[0];
      if (nativeRow !== undefined) {
        const outcome = nativeRow.dedupe_hash === identity.dedupeHash
          || nativeRow.dedupe_hash === legacyIdentity.dedupeHash ? 'duplicate' : 'identity_conflict';
        const newlyQuarantined = outcome === 'duplicate' && quarantined
          && nativeRow.security_status !== 'QUARANTINED';
        const existing = await transaction.query<{
          created_seq: number | bigint; security_status: 'CLEAN' | 'QUARANTINED'; deleted: boolean;
        }>(
          `SELECT created_seq, security_status, deleted_seq IS NOT NULL AS deleted
           FROM canon.artifact WHERE artifact_id = $1`,
          [nativeRow.artifact_id],
        );
        // Issue #306: a governed record never reports a version on an artifact
        // that nobody can read.
        const governed = item.skillRecord !== undefined || item.projectRecord !== undefined;
        if (governed && existing.rows[0]?.deleted === true) throw new Error(DELETED_MATCH);
        // A text that the checks hold stays held when it is sent again, also when
        // another version of the same body is readable.
        const unreadable = governed && outcome === 'duplicate'
          && (quarantined || existing.rows[0]?.security_status === 'QUARANTINED');
        outcomes.push({
          nativeId: item.nativeId,
          outcome: newlyQuarantined || unreadable ? 'quarantined' : outcome,
          artifactId: nativeRow.artifact_id,
        });
        artifactByNativeId.set(item.nativeId, {
          artifactId: nativeRow.artifact_id,
          createdSeq: BigInt(existing.rows[0]?.created_seq ?? 1),
        });
        if (outcome === 'identity_conflict' || newlyQuarantined) {
          // The native restriction is a minimum: when no other clean source
          // record backs the artifact, the artifact and its descendants go
          // with the source record, under the same event.
          let affectedArtifactIds: readonly string[] = [];
          if (newlyQuarantined) {
            const otherClean = await transaction.query(
              `SELECT 1 FROM canon.source_record
               WHERE artifact_id = $1 AND security_status = 'CLEAN'
                 AND NOT (connection_id = $2 AND source_native_id = $3) LIMIT 1`,
              [nativeRow.artifact_id, input.connectionId, item.nativeId],
            );
            if (otherClean.rows.length === 0) {
              affectedArtifactIds = await quarantineClosureArtifactIds(transaction, nativeRow.artifact_id);
            }
          }
          const event = await appendEvent(transaction, {
            type: 'resource_quarantined',
            payload: {
              connection_id: input.connectionId, source_native_id: item.nativeId,
              reason: outcome === 'identity_conflict' ? outcome : 'native_sensitive',
              security_findings: verdict.findings.map((finding) => finding.code),
              ...(affectedArtifactIds.length === 0 ? {} : {
                artifact_id: nativeRow.artifact_id, affected_artifact_ids: affectedArtifactIds,
              }),
            },
            recordedAt: input.now,
            validFrom: input.now,
            actorPrincipal: input.actorPrincipal,
            actorAgent: null,
            policyEpoch: 1n,
          });
          if (newlyQuarantined) {
            await transaction.query(
              `UPDATE canon.source_record
               SET security_status = 'QUARANTINED', security_findings = $3, quarantined_seq = $4
               WHERE connection_id = $1 AND source_native_id = $2`,
              [input.connectionId, item.nativeId,
                verdict.findings.map((finding) => finding.code), event.sequence],
            );
            await markArtifactsQuarantined(transaction, affectedArtifactIds, event.sequence);
          }
        }
        // Issue #1409: a new version on the stored artifact, not a silent no-op.
        if (item.skillRecord !== undefined && outcome === 'duplicate' && !unreadable
          && nativeRow.security_status === 'CLEAN' && await isEarlierSkillVersion(transaction, item.skillRecord)) {
          const version = await beginSkillVersion(transaction, item, nativeRow.artifact_id, input.actorAgent ?? null, input.now);
          await finishSkillVersion(transaction, item, nativeRow.artifact_id, version, input.now);
        }
        continue;
      }

      const dedupe = await transaction.query<{
        artifact_id: string; created_seq: number | bigint;
        security_status: 'CLEAN' | 'QUARANTINED'; deleted: boolean;
      }>(
        `SELECT artifact_id, created_seq, security_status, deleted_seq IS NOT NULL AS deleted
         FROM canon.artifact WHERE dedupe_hash IN ($1, $2)`,
        [identity.dedupeHash, legacyIdentity.dedupeHash],
      );
      const dedupeRow = dedupe.rows[0];
      if (dedupeRow !== undefined) {
        // Issue #306: a skill version or a project revision must not name an
        // artifact that nobody can read. A deleted match stays deleted
        // (Move 214); a quarantined match keeps the item quarantined. Other
        // callers, such as the local sync, keep the duplicate outcome.
        const governed = item.skillRecord !== undefined || item.projectRecord !== undefined;
        if (governed && dedupeRow.deleted) throw new Error(DELETED_MATCH);
        // A clean item held only by its quarantined match records no source
        // record: after a release of the match, the next import takes this
        // branch again and stores its version.
        const heldByMatch = governed && verdict.status !== 'quarantined'
          && dedupeRow.security_status === 'QUARANTINED';
        const quarantined = verdict.status === 'quarantined' || heldByMatch;
        // Issue #305: a dedupe match records no memory. A memory write that
        // matches another artifact would be lost and reported as stored, so
        // only the same memory record may take the duplicate outcome.
        if (item.memoryRecord !== undefined) {
          const same = await transaction.query(
            `SELECT 1 FROM canon.memory_record WHERE artifact_id = $1
             AND memory_key IS NOT DISTINCT FROM $2 AND prior_artifact_id IS NOT DISTINCT FROM $3
             AND memory_type = $4 AND evidence_block_ids = $5::jsonb
             AND valid_until IS NOT DISTINCT FROM $6::timestamptz
             AND change_reason IS NOT DISTINCT FROM $7`,
            [dedupeRow.artifact_id, item.memoryRecord.memoryKey, item.memoryRecord.priorArtifactId,
              item.memoryRecord.memoryType, JSON.stringify(item.memoryRecord.evidenceBlockIds),
              item.memoryRecord.validUntil, item.memoryRecord.changeReason],
          );
          if (same.rows.length === 0) {
            throw new Error('The memory matches a stored artifact that is not the same memory record.');
          }
        }
        const projectRevision = quarantined || item.projectRecord === undefined ? null
          : await beginProjectRevision(transaction, item, dedupeRow.artifact_id, input.now);
        const skillVersion = quarantined || item.skillRecord === undefined ? null
          : await beginSkillVersion(transaction, item, dedupeRow.artifact_id, input.actorAgent ?? null, input.now);
        const event = projectRevision?.event ?? skillVersion?.event ?? await appendEvent(transaction, {
          type: quarantined ? 'resource_quarantined' : 'resource_discovered',
          payload: {
            connection_id: input.connectionId, source_native_id: item.nativeId,
            duplicate_of: dedupeRow.artifact_id,
            security_findings: verdict.findings.map((finding) => finding.code),
          },
          recordedAt: input.now, validFrom: input.now, actorPrincipal: input.actorPrincipal,
          actorAgent: null, policyEpoch: 1n,
        });
        if (!heldByMatch) {
          await transaction.query(
            `INSERT INTO canon.source_record(
              connection_id, source_native_id, artifact_id, dedupe_hash, discovered_seq,
              security_status, security_findings, quarantined_seq
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [input.connectionId, item.nativeId, dedupeRow.artifact_id, identity.dedupeHash,
              event.sequence, quarantined ? 'QUARANTINED' : 'CLEAN',
              verdict.findings.map((finding) => finding.code), quarantined ? event.sequence : null],
          );
        }
        if (!quarantined) {
          artifactByNativeId.set(item.nativeId, {
            artifactId: dedupeRow.artifact_id,
            createdSeq: BigInt(dedupeRow.created_seq),
          });
        }
        if (projectRevision !== null) {
          await finishProjectRevision(transaction, item, dedupeRow.artifact_id, projectRevision, input.now);
        }
        if (skillVersion !== null) {
          await finishSkillVersion(transaction, item, dedupeRow.artifact_id, skillVersion, input.now);
        }
        outcomes.push({
          nativeId: item.nativeId, outcome: quarantined ? 'quarantined' : 'duplicate',
          artifactId: dedupeRow.artifact_id,
        });
        continue;
      }

      const projectRevision = !quarantined && item.projectRecord !== undefined
        ? await beginProjectRevision(transaction, item, identity.artifactId, input.now) : null;
      const skillVersion = !quarantined && item.skillRecord !== undefined
        ? await beginSkillVersion(transaction, item, identity.artifactId, input.actorAgent ?? null, input.now) : null;
      const event = projectRevision?.event ?? skillVersion?.event ?? await appendEvent(transaction, {
        type: quarantined ? 'resource_quarantined'
          : item.sessionMessageRecord !== undefined ? 'session_message_recorded'
            : item.memoryRecord === undefined ? 'artifact_published' : 'memory_recorded',
        payload: {
          artifact_id: identity.artifactId,
          connection_id: input.connectionId,
          source_native_id: item.nativeId,
          security_findings: verdict.findings.map((finding) => finding.code),
          ...(item.memoryRecord === undefined ? {} : {
            memory_type: item.memoryRecord.memoryType,
            source_artifact_id: item.memoryRecord.sourceArtifactId,
            evidence_block_ids: item.memoryRecord.evidenceBlockIds,
          }),
          ...(item.sessionMessageRecord === undefined ? {} : {
            session_id: item.sessionMessageRecord.sessionId,
            ordinal: item.sessionMessageRecord.ordinal,
            role: item.sessionMessageRecord.role,
            tool_name: item.sessionMessageRecord.toolName,
            tool_call_id: item.sessionMessageRecord.toolCallId,
          }),
        },
        recordedAt: input.now,
        validFrom: input.now,
        actorPrincipal: input.actorPrincipal,
        // The ledger names the agent of a new memory (Graph v1). A published
        // artifact, a session message, and a quarantine keep no agent here.
        actorAgent: !quarantined && item.sessionMessageRecord === undefined && item.memoryRecord !== undefined
          ? input.actorAgent ?? null : null,
        policyEpoch: 1n,
      });
      const lifecycle = quarantined ? 'QUARANTINED' : 'PUBLISHED';
      const security = quarantined ? 'QUARANTINED' : 'CLEAN';
      await transaction.query(
        `INSERT INTO canon.artifact(
          artifact_id, blob_sha256, bytes, dedupe_hash, connection_id, source_native_id,
          content_type, native_metadata, lifecycle_state, security_status, created_seq
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          identity.artifactId, identity.blobSha256, identity.bytes, identity.dedupeHash,
          input.connectionId, item.nativeId, item.contentType, item.nativeMetadata,
          lifecycle, security, event.sequence,
        ],
      );
      await transaction.query(
        `INSERT INTO canon.source_record(
          connection_id, source_native_id, artifact_id, dedupe_hash, discovered_seq,
          security_status, security_findings, quarantined_seq,
          source_etag, source_last_modified, last_verified_at, source_status
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [input.connectionId, item.nativeId, identity.artifactId, identity.dedupeHash,
          event.sequence, quarantined ? 'QUARANTINED' : 'CLEAN',
          verdict.findings.map((finding) => finding.code), quarantined ? event.sequence : null,
          item.sourceValidators?.etag ?? null, item.sourceValidators?.lastModified ?? null,
          item.sourceValidators?.verifiedAt ?? null,
          item.sourceValidators === undefined ? null : 'available'],
      );
      if (item.label !== undefined) {
        const labeled = await appendEvent(transaction, {
          type: 'artifact_labeled',
          payload: {
            artifact_id: identity.artifactId, classification: item.label.classification, source: item.label.source,
          },
          recordedAt: input.now, validFrom: input.now,
          actorPrincipal: input.actorPrincipal, actorAgent: null, policyEpoch: 1n,
        });
        await transaction.query(
          `INSERT INTO canon.artifact_label(artifact_id, classification, floor_source, labeled_seq)
           VALUES ($1, $2, $3, $4)`,
          [identity.artifactId, item.label.classification, item.label.source, labeled.sequence],
        );
      }
      const document = normalizeDocument({ artifactId: identity.artifactId, ...item.documentInput });
      await transaction.query(
        `INSERT INTO canon.document_version(
          document_id, artifact_id, title, body, source_url, author_id, author_name,
          created_at, language, links, created_seq
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          document.documentId, document.artifactId, document.title, document.body,
          document.sourceUrl, document.authorId, document.authorName, document.createdAt,
          document.language, document.links, event.sequence,
        ],
      );
      for (const block of evidenceBlocksForDocument(document)) {
        await transaction.query(
          `INSERT INTO canon.evidence_block(
            block_id, document_id, ordinal, kind, start_offset, end_offset, text,
            content_sha256, coordinate_unit, parser_version, created_seq
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
          [
            block.blockId, block.documentId, block.ordinal, block.kind,
            block.startOffset, block.endOffset, block.text, block.contentSha256,
            block.coordinateUnit, block.parserVersion, event.sequence,
          ],
        );
      }
      await transaction.query(
        `INSERT INTO canon.provenance_edge(
          from_kind, from_id, to_kind, to_id, edge_type, created_seq
        ) VALUES ('source_connection', $1, 'artifact', $2, $3, $4)`,
        [input.connectionId, identity.artifactId, item.role, event.sequence],
      );
      await transaction.query(
        `INSERT INTO canon.provenance_edge(
          from_kind, from_id, to_kind, to_id, edge_type, created_seq
        ) VALUES ('document_version', $1, 'artifact', $2, 'derives_from', $3)`,
        [document.documentId, identity.artifactId, event.sequence],
      );
      for (const relation of item.relations) {
        let target = artifactByNativeId.get(relation.targetNativeId);
        if (target === undefined) {
          const stored = await transaction.query<{ artifact_id: string; created_seq: number | bigint }>(
            `SELECT a.artifact_id, a.created_seq FROM canon.source_record r
             JOIN canon.artifact a ON a.artifact_id = r.artifact_id
             WHERE r.connection_id = $1 AND r.source_native_id = $2 AND a.deleted_seq IS NULL`,
            [input.connectionId, relation.targetNativeId],
          );
          const row = stored.rows[0];
          if (row !== undefined) target = { artifactId: row.artifact_id, createdSeq: BigInt(row.created_seq) };
        }
        if (target === undefined) {
          throw new Error('The X relation target is absent from the capture transaction.');
        }
        await transaction.query(
          `INSERT INTO canon.provenance_edge(
            from_kind, from_id, to_kind, to_id, edge_type, created_seq
          ) VALUES ('artifact', $1, 'artifact', $2, $3, $4)`,
          [identity.artifactId, target.artifactId, relation.type, event.sequence],
        );
      }
      // A quarantined session message keeps the scope of its session too, so
      // a later release cannot widen it past the segments the writer held.
      if (!quarantined || item.sessionMessageRecord !== undefined) {
        await attachArtifactScope(transaction, item, identity.artifactId, {
          actorPrincipal: input.actorPrincipal,
          actorAgent: input.actorAgent ?? null,
          now: input.now,
        });
      }
      // A quarantined session message keeps its row and its provenance, so
      // the session keeps its order and its tool-result origin. Every read
      // and every memory write refuses the quarantined artifact itself.
      if (item.sessionMessageRecord !== undefined) {
        const messageId = `msg_${sha256Hex(`akh:session-message:v1:${event.hash}`).slice(0, 40)}`;
        const message = item.sessionMessageRecord;
        await transaction.query(
          `INSERT INTO canon.session_message(
            message_id, session_id, ordinal, role, artifact_id, tool_name,
            tool_call_id, created_seq, created_at
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [messageId, message.sessionId, message.ordinal, message.role,
            identity.artifactId, message.toolName, message.toolCallId, event.sequence, input.now],
        );
        await transaction.query(
          `INSERT INTO canon.provenance_edge(
            from_kind, from_id, to_kind, to_id, edge_type, created_seq
          ) VALUES ('session', $1, 'artifact', $2, 'contains', $3)`,
          [message.sessionId, identity.artifactId, event.sequence],
        );
        if (message.role === 'tool_result' && message.toolCallId !== null) {
          await transaction.query(
            `INSERT INTO canon.provenance_edge(
              from_kind, from_id, to_kind, to_id, edge_type, created_seq
            ) VALUES ('tool_call', $1, 'artifact', $2, 'produced_by_tool_call', $3)`,
            [message.toolCallId, identity.artifactId, event.sequence],
          );
        }
      }
      if (item.parentArtifactId !== undefined) {
        const parent = await transaction.query<{ created_seq: number | bigint }>(
          'SELECT created_seq FROM canon.artifact WHERE artifact_id = $1 AND deleted_seq IS NULL',
          [item.parentArtifactId],
        );
        if (parent.rows[0] === undefined) {
          throw new Error('The parent artifact is not available.');
        }
        await transaction.query(
          `INSERT INTO canon.provenance_edge(
            from_kind, from_id, to_kind, to_id, edge_type, created_seq
          ) VALUES ('artifact', $1, 'artifact', $2, 'captured_from', $3)`,
          [identity.artifactId, item.parentArtifactId, event.sequence],
        );
      }
      if (skillVersion !== null) {
        await finishSkillVersion(transaction, item, identity.artifactId, skillVersion, input.now);
      }
      if (!quarantined && item.memoryRecord !== undefined) {
        const memory = item.memoryRecord;
        if (item.parentArtifactId !== memory.sourceArtifactId
          || memory.evidenceBlockIds.length === 0
          || new Set(memory.evidenceBlockIds).size !== memory.evidenceBlockIds.length) {
          throw new Error('The explicit memory evidence is not valid.');
        }
        const evidence = await transaction.query<{ block_id: string }>(
          `SELECT e.block_id FROM canon.evidence_block e
           JOIN canon.document_version d ON d.document_id = e.document_id
           JOIN canon.artifact a ON a.artifact_id = d.artifact_id
           WHERE a.artifact_id = $1 AND a.lifecycle_state = 'PUBLISHED'
             AND a.security_status <> 'QUARANTINED' AND a.deleted_seq IS NULL
             AND e.block_id = ANY($2::text[])`,
          [memory.sourceArtifactId, memory.evidenceBlockIds],
        );
        if (evidence.rows.length !== memory.evidenceBlockIds.length) {
          throw new Error('The explicit memory evidence is not valid.');
        }
        // Issue #139: the memory layer checks the source audience before this
        // transaction, so a source move can come between. Under the ledger
        // lock the move of refuseRestrictedWidening is serialized with this
        // check: restricted never reaches the tenant or an organization node.
        if (item.label?.classification === 'restricted') {
          await refuseRestrictedSourceAudience(transaction, memory.sourceArtifactId);
        }
        const initialState = memory.initialState ?? 'active';
        if (memory.priorArtifactId === null && initialState === 'active') await refuseMemoryPastPlan(transaction, input.now);
        // Issue #500: the memory layer reads the key before this transaction,
        // so another writer can activate the key between. Under the ledger
        // lock the key holds at most the prior this write supersedes.
        if (memory.memoryKey !== null && initialState === 'active') {
          const holder = (await transaction.query<{ artifact_id: string }>(
            `SELECT artifact_id FROM canon.memory_record
             WHERE memory_key = $1 AND state = 'active'`, [memory.memoryKey],
          )).rows[0];
          if (holder !== undefined && holder.artifact_id !== memory.priorArtifactId) {
            throw new MemoryKeyRace('The memory key holds another active record.');
          }
        }
        if (memory.priorArtifactId !== null && initialState === 'active') {
          const prior = await transaction.query<{
            state: string; creator_principal: string; deleted_seq: string | null; memory_key: string | null;
          }>(
            `SELECT memory.state, memory.creator_principal, artifact.deleted_seq, memory.memory_key
             FROM canon.memory_record memory
             JOIN canon.artifact artifact ON artifact.artifact_id = memory.artifact_id
             WHERE memory.artifact_id = $1 FOR UPDATE OF memory`, [memory.priorArtifactId],
          );
          // A memory key names one record for the tenant, so another
          // principal may supersede the prior revision: the memory layer has
          // already required the correct action and an authorized read of the
          // prior. The prior stays as an immutable revision under its creator.
          // A deleted prior is not a prior. The correction would otherwise
          // revive the text of a memory the organization asked us to erase
          // (Move 138).
          // A memory key names one record, so a correction stays under the
          // key of its prior: under another key it would leave the prior key
          // with no active revision (issue #307).
          if (prior.rows[0]?.state !== 'active' || prior.rows[0]?.deleted_seq !== null
            || memory.changeReason === null
            || (prior.rows[0].memory_key !== null && prior.rows[0].memory_key !== memory.memoryKey)) {
            const refusal = 'The prior memory is not available for correction.';
            throw prior.rows[0]?.state === 'superseded' ? new MemoryKeyRace(refusal) : new Error(refusal);
          }
          const superseded = await appendEvent(transaction, {
            type: 'memory_superseded',
            // The change reason stays out of the ledger: the memory record
            // and the state history hold it, and an erasure blanks it there.
            payload: {
              artifact_id: memory.priorArtifactId,
              successor_artifact_id: identity.artifactId,
            },
            recordedAt: input.now,
            validFrom: input.now,
            actorPrincipal: memory.creatorPrincipal,
            actorAgent: null,
            policyEpoch: 1n,
          });
          await transaction.query(
            `UPDATE canon.memory_record SET state = 'superseded'
             WHERE artifact_id = $1 AND state = 'active'`, [memory.priorArtifactId],
          );
          await transaction.query(
            `INSERT INTO canon.memory_state_history(artifact_id, state, event_seq, reason)
             VALUES ($1, 'superseded', $2, $3)`,
            [memory.priorArtifactId, superseded.sequence, memory.changeReason],
          );
        }
        await transaction.query(
          `INSERT INTO canon.memory_record(
            artifact_id, memory_type, state, source_artifact_id, evidence_block_ids,
            extraction_model, prompt_version, creator_principal, observed_at,
            extracted_at, valid_from, valid_until, confidence, prior_artifact_id,
            change_reason, created_seq, memory_key
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
            $13, $14, $15, $16, $17)`,
          [identity.artifactId, memory.memoryType, initialState, memory.sourceArtifactId,
            memory.evidenceBlockIds, memory.extractionModel ?? null, memory.promptVersion ?? null,
            memory.creatorPrincipal, memory.observedAt, input.now, memory.validFrom,
            memory.validUntil, memory.confidence ?? 'explicit', memory.priorArtifactId,
            memory.changeReason, event.sequence, memory.memoryKey],
        );
        await transaction.query(
          `INSERT INTO canon.memory_state_history(artifact_id, state, event_seq)
           VALUES ($1, $2, $3)`, [identity.artifactId, initialState, event.sequence],
        );
        // A correction also keeps the collections of the record it corrects, as
        // a project revision does: without them, a correction written with no
        // collection takes the key out of a bound process for good (#805).
        const memberships = await transaction.query<{ collection_id: string; artifact_id: string }>(
          `SELECT DISTINCT ON (collection_id) collection_id, artifact_id FROM canon.collection_membership
           WHERE artifact_id = ANY($1::text[]) AND removed_seq IS NULL
           ORDER BY collection_id, (artifact_id = $2) DESC`,
          [[memory.sourceArtifactId, ...(memory.priorArtifactId === null ? [] : [memory.priorArtifactId])],
            memory.sourceArtifactId],
        );
        for (const membership of memberships.rows) {
          const membershipEvent = await appendEvent(transaction, {
            type: 'collection_membership_added',
            payload: {
              collection_id: membership.collection_id,
              artifact_id: identity.artifactId,
              inherited_from_artifact_id: membership.artifact_id,
            },
            recordedAt: input.now,
            validFrom: input.now,
            actorPrincipal: memory.creatorPrincipal,
            actorAgent: null,
            policyEpoch: 1n,
          });
          await transaction.query(
            `INSERT INTO canon.collection_membership(collection_id, artifact_id, added_seq)
             VALUES ($1, $2, $3)`,
            [membership.collection_id, identity.artifactId, membershipEvent.sequence],
          );
        }
      }
      if (projectRevision !== null) {
        await finishProjectRevision(transaction, item, identity.artifactId, projectRevision, input.now);
      }
      artifactByNativeId.set(item.nativeId, { artifactId: identity.artifactId, createdSeq: event.sequence });
      outcomes.push({
        nativeId: item.nativeId,
        outcome: quarantined ? 'quarantined' : 'captured',
        artifactId: identity.artifactId,
      });
    }
    await input.beforeCommit?.(transaction, outcomes);
    return outcomes;
  });
}

export async function captureXArtifacts(input: {
  readonly database: { transaction<T>(callback: (transaction: DatabaseTransaction) => Promise<T>): Promise<T> };
  readonly blobStore: BlobStore;
  readonly connectionId: string;
  readonly artifacts: readonly NormalizedXArtifact[];
  readonly actorPrincipal: string;
  readonly now: string;
}): Promise<readonly CaptureOutcome[]> {
  return captureArtifacts(input);
}
