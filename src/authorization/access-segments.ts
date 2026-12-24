// Mana Memory: this module stands in for a module of the hosted service.
// It keeps the names the open modules import and gives the one-person behavior.
// Mana Memory holds the grants of one person and two audiences: the person's
// private segment and the tenant segment, which reaches the same person.
import type { DatabaseTransaction } from '../storage/database.ts';
import { policyEpochFromCount } from '../audit/event-ledger.ts';
import { sha256Hex } from '../knowledge/artifact-identity.ts';
import type { DatabaseClient } from '../storage/database.ts';
import { appendEvent, lockTenantLedger } from '../storage/repository.ts';
import { DEFAULT_LOCAL_FIELD_CLEARANCE } from './defaults.ts';
import { authorizationFacts, currentPolicyEpoch } from './evaluation.ts';
import { buildAuthorizationPredicate } from './predicate.ts';
import {
  AUTHORIZATION_ACTIONS,
  CLASSIFICATIONS,
  OBLIGATIONS,
  type AuthorizationAction,
  type Classification,
  type Obligation,
} from './vocabulary.ts';
import type { RequesterVector } from './types.ts';
import { refuseRestrictedWidening } from './taxonomy.ts';

// Mana Memory has no organization tree: a scope that names an org: node is refused.
function isOrgNodeReference(scope: string): boolean {
  return scope.startsWith('org:');
}

export type AccessSegment = {
  readonly segmentId: string;
  readonly name: string;
};

export type AccessGrant = {
  readonly grantId: string;
  readonly principalId: string;
  readonly actingAgent: string | null;
  readonly scopes: readonly string[];
  readonly expiresAt: string;
};

export type AccessGrantView = AccessGrant & {
  readonly allowedActions: readonly AuthorizationAction[];
  readonly issuedAt: string | null;
  readonly policyEpoch: string | null;
  readonly revoked: boolean;
  readonly status: 'active' | 'expired' | 'revoked' | 'stale' | 'invalid';
};

export type EffectiveAccessExplanation = {
  readonly grantId: string;
  readonly artifactId: string;
  readonly action: AuthorizationAction;
  readonly decision: 'authorized' | 'denied';
  readonly requiredScopes: readonly string[];
  readonly heldScopes: readonly string[];
  readonly factors: readonly {
    readonly code: string;
    readonly satisfied: boolean;
  }[];
};

type TransactionalDatabase = {
  transaction<T>(callback: (transaction: DatabaseTransaction) => Promise<T>): Promise<T>;
};
type ReadingDatabase = TransactionalDatabase & Pick<DatabaseClient, 'query'>;

const segmentIdPattern = /^seg_[0-9a-f]{24}$/u;
const labelPattern = /^[^\u0000-\u001f\u007f]{1,160}$/u;

function label(value: string, field: string, maximum = 160): string {
  const normalized = value.trim().normalize('NFC');
  if (normalized === '' || normalized.length > maximum || !labelPattern.test(normalized)) {
    throw new Error(`The ${field} must contain safe text.`);
  }
  return normalized;
}

export function instant(value: string, field: string): string {
  const time = Date.parse(value);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u.test(value)
    || !Number.isFinite(time) || new Date(time).toISOString() !== value) {
    throw new Error(`The ${field} must be an RFC 3339 UTC instant.`);
  }
  return value;
}

function uniqueSorted(values: readonly string[], field: string): readonly string[] {
  const normalized = [...new Set(values.map((value) => label(value, field)))].sort();
  if (normalized.length === 0 || normalized.length > 32) {
    throw new Error(`The ${field} must contain from 1 through 32 values.`);
  }
  return normalized;
}

function stringArray(value: unknown): readonly string[] | null {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) return null;
  return value as readonly string[];
}

export function fieldClearance(value: unknown): RequesterVector['fieldClearance'] | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const result: Record<string, { maximumClassification: Classification; breadth: number }> = {};
  for (const [field, held] of Object.entries(value)) {
    if (typeof held !== 'object' || held === null || Array.isArray(held)) return null;
    const record = held as Record<string, unknown>;
    if (typeof record.maximumClassification !== 'string'
      || !CLASSIFICATIONS.includes(record.maximumClassification as Classification)
      || !Number.isInteger(record.breadth) || Number(record.breadth) < 0) return null;
    result[field] = {
      maximumClassification: record.maximumClassification as Classification,
      breadth: Number(record.breadth),
    };
  }
  return Object.keys(result).length === 0 ? null : result;
}

export function accessSegmentId(name: string): string {
  const normalized = label(name, 'access segment name', 120);
  return `seg_${sha256Hex(`akh:access-segment:v1:${normalized}`).slice(0, 24)}`;
}

// ACC-01: every principal holds two segments without a grant row naming
// them. Its private segment carries what it wrote for itself alone; the
// tenant segment carries what the whole tenant may read.
export const TENANT_SEGMENT_NAME = 'tenant';
export const SEGMENT_UNAVAILABLE = 'An access segment is not available.';

const PRIVATE_SEGMENT_PREFIX = 'principal:';

export function privateSegmentName(principalId: string): string {
  return `${PRIVATE_SEGMENT_PREFIX}${principalId}`;
}

export function privateSegmentId(principalId: string): string {
  return accessSegmentId(privateSegmentName(principalId));
}

export function tenantSegmentId(): string {
  return accessSegmentId(TENANT_SEGMENT_NAME);
}

export function implicitScope(principalId: string): readonly string[] {
  return [privateSegmentId(principalId), tenantSegmentId()];
}

export async function createAccessSegment(input: {
  readonly database: ReadingDatabase;
  readonly name: string;
  readonly actorPrincipal: string;
  readonly now: string;
}): Promise<AccessSegment & { readonly created: boolean }> {
  const name = label(input.name, 'access segment name', 120);
  const segmentId = accessSegmentId(name);
  const exists = async (client: Pick<DatabaseClient, 'query'>): Promise<boolean> => (await client.query<{ segment_id: string }>(
    'SELECT segment_id FROM canon.access_segment WHERE segment_id = $1 AND archived_seq IS NULL',
    [segmentId],
  )).rows.length > 0;
  // A segment that exists is the usual case: this read takes no lock, and only an absent row goes on to the lock (issue #67).
  if (await exists(input.database)) return { segmentId, name, created: false };
  return input.database.transaction(async (transaction) => {
    // The read and the insert run under the ledger lock, so a second creator waits and then sees the row (issue #57).
    await lockTenantLedger(transaction);
    if (await exists(transaction)) return { segmentId, name, created: false };
    const policyEpoch = await currentPolicyEpoch(transaction);
    const event = await appendEvent(transaction, {
      type: 'access_segment_created', payload: { segment_id: segmentId, name },
      recordedAt: input.now, validFrom: input.now, actorPrincipal: input.actorPrincipal,
      actorAgent: null, policyEpoch,
    });
    await transaction.query(
      `INSERT INTO canon.access_segment(segment_id, name, created_seq)
       VALUES ($1, $2, $3)`, [segmentId, name, event.sequence],
    );
    return { segmentId, name, created: true };
  });
}

export async function listAccessSegments(database: DatabaseClient): Promise<readonly AccessSegment[]> {
  const result = await database.query<{ segment_id: string; name: string }>(
    `SELECT segment_id, name FROM canon.access_segment
     WHERE archived_seq IS NULL ORDER BY name, segment_id`,
  );
  return result.rows.map((row) => ({ segmentId: row.segment_id, name: row.name }));
}


export async function assignArtifactAccessSegments(input: {
  readonly database: TransactionalDatabase;
  readonly artifactId: string;
  readonly segmentIds: readonly string[];
  readonly actorPrincipal: string;
  readonly now: string;
}): Promise<{ readonly changed: boolean; readonly segmentIds: readonly string[] }> {
  const segmentIds = uniqueSorted(input.segmentIds, 'access segment identifier');
  if (segmentIds.some((value) => !segmentIdPattern.test(value))) {
    throw new Error('An access segment identifier is not valid.');
  }
  return input.database.transaction(async (transaction) => {
    const artifact = await transaction.query<{ artifact_id: string }>(
      `SELECT artifact_id FROM canon.artifact
       WHERE artifact_id = $1 AND deleted_seq IS NULL`, [input.artifactId],
    );
    if (artifact.rows.length === 0) throw new Error('The artifact is not available.');
    const segments = await transaction.query<{ segment_id: string }>(
      `SELECT segment_id FROM canon.access_segment
       WHERE segment_id = ANY($1::text[]) AND archived_seq IS NULL`, [segmentIds],
    );
    if (segments.rows.length !== segmentIds.length) throw new Error(SEGMENT_UNAVAILABLE);
    await refuseRestrictedWidening(transaction, { segmentIds, moved: { artifactId: input.artifactId } });
    const current = await transaction.query<{ segment_id: string }>(
      `SELECT segment_id FROM canon.artifact_access_segment
       WHERE artifact_id = $1 AND replaced_seq IS NULL ORDER BY segment_id`, [input.artifactId],
    );
    const currentIds = current.rows.map((row) => row.segment_id);
    if (currentIds.length === segmentIds.length
      && currentIds.every((value, index) => value === segmentIds[index])) {
      return { changed: false, segmentIds };
    }
    const event = await appendEvent(transaction, {
      type: 'artifact_access_segments_changed',
      payload: {
        artifact_id: input.artifactId,
        previous_segment_ids: currentIds,
        segment_ids: segmentIds,
      },
      recordedAt: input.now, validFrom: input.now, actorPrincipal: input.actorPrincipal,
      actorAgent: null, policyEpoch: 1n,
    });
    await transaction.query(
      `UPDATE canon.artifact_access_segment SET replaced_seq = $2
       WHERE artifact_id = $1 AND replaced_seq IS NULL`, [input.artifactId, event.sequence],
    );
    for (const segmentId of segmentIds) {
      await transaction.query(
        `INSERT INTO canon.artifact_access_segment(artifact_id, segment_id, assigned_seq)
         VALUES ($1, $2, $3)`, [input.artifactId, segmentId, event.sequence],
      );
    }
    await transaction.query(
      `INSERT INTO canon.policy_exposure(artifact_id, policy_version) VALUES ($1, 1)
       ON CONFLICT (artifact_id) DO UPDATE
       SET policy_version = canon.policy_exposure.policy_version + 1`, [input.artifactId],
    );
    return { changed: true, segmentIds };
  });
}

type GrantInput = {
  readonly principalId: string;
  readonly actingAgent?: string;
  readonly scopes: readonly string[];
  readonly expiresAt: string;
  readonly actorPrincipal: string;
  readonly now: string;
  readonly allowedActions?: readonly AuthorizationAction[];
  readonly fieldClearance?: RequesterVector['fieldClearance'];
  readonly obligations?: readonly Obligation[];
  // Issue #477: the grant that a sign-in copied for a client agent. The issue
  // event names it, and a revoke of that grant revokes the copy.
  readonly parentGrantId?: string;
};

export async function grantPrincipalAccess(input: GrantInput & {
  readonly database: TransactionalDatabase;
}): Promise<AccessGrant> {
  return input.database.transaction(grantIssue(input));
}

// The revoke of one grant, for `mana agent remove`. The revoke is an event in
// the ledger, and the grant row points to it. A grant that is already revoked
// gives `{ revoked: false }`. Mana Memory has no grant reissue and no grant
// copies, so the revoke takes the one grant only.
export async function revokeLocalGrant(input: {
  readonly database: TransactionalDatabase; readonly grantId: string;
  readonly actorPrincipal: string; readonly now: string;
}): Promise<{ readonly revoked: boolean }> {
  const now = instant(input.now, 'grant revocation time');
  return input.database.transaction(async (transaction) => {
    await lockTenantLedger(transaction);
    const held = await transaction.query<{ principal_id: string; revoked_seq: number | bigint | null }>(
      'SELECT principal_id, revoked_seq FROM canon.grant_record WHERE grant_id = $1 FOR UPDATE', [input.grantId],
    );
    const grant = held.rows[0];
    if (grant === undefined) throw new Error('The grant is not available.');
    if (grant.revoked_seq !== null) return { revoked: false };
    const event = await appendEvent(transaction, {
      type: 'access_revoked', payload: { grant_id: input.grantId, principal_id: grant.principal_id },
      recordedAt: now, validFrom: now, actorPrincipal: input.actorPrincipal,
      actorAgent: null, policyEpoch: await currentPolicyEpoch(transaction),
    });
    await transaction.query(
      'UPDATE canon.grant_record SET revoked_seq = $2 WHERE grant_id = $1 AND revoked_seq IS NULL',
      [input.grantId, event.sequence],
    );
    return { revoked: true };
  });
}

// The grant insert inside a transaction the caller holds, for a grant
// reissue that decides and writes under one lock (issue #19).
export async function issuePrincipalAccess(transaction: DatabaseTransaction, input: GrantInput): Promise<AccessGrant> {
  return grantIssue(input)(transaction);
}

// The input is checked before any transaction starts.
function grantIssue(input: GrantInput): (transaction: DatabaseTransaction) => Promise<AccessGrant> {
  const principalId = label(input.principalId, 'principal identifier');
  const actingAgent = input.actingAgent === undefined ? null : label(input.actingAgent, 'agent identifier');
  const scopes = uniqueSorted(input.scopes, 'authorized scope');
  const expiresAt = instant(input.expiresAt, 'grant expiry');
  const now = instant(input.now, 'grant issue time');
  if (Date.parse(expiresAt) <= Date.parse(now)) throw new Error('The grant expiry must be after its issue time.');
  const defaultActions: readonly AuthorizationAction[] = ['search', 'get', 'history', 'explain'];
  const allowedActions = [...new Set(input.allowedActions ?? defaultActions)].sort();
  if (allowedActions.length === 0
    || allowedActions.some((value) => !AUTHORIZATION_ACTIONS.includes(value))) {
    throw new Error('The grant has an unknown or empty action set.');
  }
  const clearance = input.fieldClearance ?? DEFAULT_LOCAL_FIELD_CLEARANCE;
  if (fieldClearance(clearance) === null) throw new Error('The grant field clearance is not valid.');
  // Restricted stays human-only (ACC-01): a grant that acts through an agent
  // cannot hold the top level in any field.
  if (actingAgent !== null && Object.values(clearance).some((position) => position.maximumClassification === 'restricted')) {
    throw new Error('An agent grant cannot hold restricted clearance.');
  }
  const obligations = [...new Set(input.obligations ?? [])].sort();
  if (obligations.some((value) => !OBLIGATIONS.includes(value))) {
    throw new Error('The grant has an unknown obligation.');
  }
  const parentGrantId = input.parentGrantId === undefined ? undefined : label(input.parentGrantId, 'parent grant identifier');
  return async (transaction) => {
    // An `org:` node must exist in the current taxonomy; an unknown node is
    // refused with the same message as an unknown segment.
    if (scopes.some(isOrgNodeReference)) throw new Error(SEGMENT_UNAVAILABLE);
    const knownScopes = scopes.filter((scope) => segmentIdPattern.test(scope));
    if (knownScopes.length > 0) {
      const held = await transaction.query<{ segment_id: string; name: string }>(
        `SELECT segment_id, name FROM canon.access_segment
         WHERE segment_id = ANY($1::text[]) AND archived_seq IS NULL`, [knownScopes],
      );
      if (held.rows.length !== knownScopes.length) throw new Error(SEGMENT_UNAVAILABLE);
      // Move 215: a private segment is its principal's alone. A grant that
      // names another principal's private segment would let an admin read
      // what that person kept private, so it is refused the way an unknown
      // segment is, and says nothing about whose it is.
      if (held.rows.some((row) => row.name.startsWith(PRIVATE_SEGMENT_PREFIX) && row.name !== privateSegmentName(principalId))) {
        throw new Error(SEGMENT_UNAVAILABLE);
      }
    }
    const policyEpoch = await currentPolicyEpoch(transaction);
    const event = await appendEvent(transaction, {
      type: 'access_granted',
      // The actions are a controlled value, so the ledger shows a role change.
      payload: {
        principal_id: principalId, acting_agent: actingAgent, scopes, actions: allowedActions, expires_at: expiresAt,
        ...(parentGrantId === undefined ? {} : { parent_grant_id: parentGrantId }),
      },
      recordedAt: now, validFrom: now, actorPrincipal: input.actorPrincipal,
      actorAgent: null, policyEpoch,
    });
    const grantId = `grt_${sha256Hex(`akh:access-grant:v1:${event.hash}`).slice(0, 40)}`;
    await transaction.query(
      `INSERT INTO canon.grant_record(
        grant_id, principal_id, acting_agent, delegation_root, actions, scopes,
        field_clearance, obligations, issued_at, expires_at, policy_epoch, created_seq
      ) VALUES ($1, $2, $3, $2, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [grantId, principalId, actingAgent, allowedActions, scopes, clearance, obligations,
        now, expiresAt, policyEpoch, event.sequence],
    );
    return { grantId, principalId, actingAgent, scopes, expiresAt };
  };
}

// One row of canon.grant_record, as a requester is built from it.
export type GrantRecordRow = {
  readonly grant_id: string; readonly principal_id: string; readonly acting_agent: string | null;
  readonly delegation_root: string | null; readonly actions: unknown; readonly scopes: unknown;
  readonly field_clearance: unknown; readonly obligations: unknown;
  readonly issued_at: Date | string | null; readonly expires_at: Date | string;
  readonly policy_epoch: number | bigint | null; readonly revoked_seq: number | bigint | null;
  readonly tenant_id: string | null;
};

export const GRANT_RECORD_COLUMNS = `grant_id, principal_id, acting_agent, delegation_root, actions, scopes, field_clearance,
        obligations, issued_at, expires_at, policy_epoch, revoked_seq, tenant_id`;

// The requester of one grant row, or null when the row is not a valid grant
// at `now`: revoked, not yet issued, expired, of another policy epoch, with
// no tenant, or with a value outside the vocabulary. Pure: the caller reads
// the row, the current policy epoch, and the organization taxonomy. An
// `org:` node scope expands under that taxonomy (Move 68); a node the
// taxonomy dropped expands to nothing.
export function requesterFromGrantRow(row: GrantRecordRow, input: {
  readonly now: string;
  readonly currentEpoch: bigint;
}): RequesterVector | null {
  const now = instant(input.now, 'request time');
  if (row.revoked_seq !== null || row.delegation_root === null || row.issued_at === null || row.policy_epoch === null
    || row.tenant_id === null || row.tenant_id.trim() === '') return null;
  const issuedAt = row.issued_at instanceof Date ? row.issued_at.toISOString() : new Date(row.issued_at).toISOString();
  const expiresAt = row.expires_at instanceof Date ? row.expires_at.toISOString() : new Date(row.expires_at).toISOString();
  if (Date.parse(issuedAt) > Date.parse(now) || Date.parse(expiresAt) <= Date.parse(now)) return null;
  const actions = stringArray(row.actions);
  const scopes = stringArray(row.scopes);
  const clearance = fieldClearance(row.field_clearance);
  const obligations = stringArray(row.obligations);
  if (actions === null || scopes === null || scopes.length === 0 || clearance === null
    || obligations === null || actions.some((value) => !AUTHORIZATION_ACTIONS.includes(value as AuthorizationAction))
    || obligations.some((value) => !OBLIGATIONS.includes(value as Obligation))) return null;
  if (BigInt(row.policy_epoch) !== input.currentEpoch) return null;
  return {
    identity: {
      principalId: row.principal_id,
      actingAgent: row.acting_agent,
      delegationRoot: row.delegation_root,
      grantId: row.grant_id,
    },
    tenantId: row.tenant_id,
    fieldClearance: clearance,
    allowedActions: actions as readonly AuthorizationAction[],
    authorizedScope: [...new Set([
      ...scopes.filter((scope) => !isOrgNodeReference(scope)),
      ...implicitScope(row.principal_id),
    ])].sort(),
    remainingScopeBudget: { resources: 10_000 },
    exposureState: {
      known: true, projectedCost: { resources: 1 }, combinationGroupsConsumed: {},
    },
    expiresAt,
    policyEpoch: input.currentEpoch,
  };
}

// Mana Memory has no teams, so the scopes of a grant never change in place.
export async function exceedsGrant(_database: DatabaseClient, _requester: RequesterVector, _scopes: unknown): Promise<boolean> {
  return false;
}

export async function requesterFromGrant(input: {
  readonly database: DatabaseClient;
  readonly grantId: string;
  readonly principalId: string;
  readonly actingAgent?: string;
  readonly now: string;
}): Promise<RequesterVector | null> {
  const now = instant(input.now, 'request time');
  const result = await input.database.query<GrantRecordRow>(
    `SELECT ${GRANT_RECORD_COLUMNS} FROM canon.grant_record WHERE grant_id = $1`, [input.grantId],
  );
  const row = result.rows[0];
  if (row === undefined || row.principal_id !== input.principalId
    || row.acting_agent !== (input.actingAgent ?? null)) return null;
  const epochCount = await input.database.query<{ count: number | bigint }>(
    `SELECT count(*) AS count FROM canon.event WHERE type = 'policy_epoch_advanced'`,
  );
  const currentEpoch = policyEpochFromCount(epochCount.rows[0]?.count ?? 0);
  const scopes = stringArray(row.scopes);
  return requesterFromGrantRow({ ...row, grant_id: input.grantId }, { now, currentEpoch });
}

export async function listAccessGrants(input: {
  readonly database: DatabaseClient; readonly now: string; readonly principalId?: string;
}): Promise<readonly AccessGrantView[]> {
  const now = instant(input.now, 'grant evaluation time');
  const principalId = input.principalId === undefined ? undefined : label(input.principalId, 'principal identifier');
  const result = await input.database.query<{
    grant_id: string; principal_id: string; acting_agent: string | null;
    actions: unknown; scopes: unknown; issued_at: Date | string | null;
    expires_at: Date | string; policy_epoch: number | bigint | null;
    revoked_seq: number | bigint | null;
  }>(`SELECT grant_id, principal_id, acting_agent, actions, scopes, issued_at,
        expires_at, policy_epoch, revoked_seq
      FROM canon.grant_record
      WHERE ($1::text IS NULL OR principal_id = $1)
      ORDER BY created_seq DESC, grant_id`, [principalId ?? null]);
  const epochCount = await input.database.query<{ count: number | bigint }>(
    `SELECT count(*) AS count FROM canon.event WHERE type = 'policy_epoch_advanced'`,
  );
  const currentEpoch = policyEpochFromCount(epochCount.rows[0]?.count ?? 0);
  return result.rows.map((row) => {
    const actions = stringArray(row.actions);
    const scopes = stringArray(row.scopes);
    const expiresAt = new Date(row.expires_at).toISOString();
    const issuedAt = row.issued_at === null ? null : new Date(row.issued_at).toISOString();
    const policyEpoch = row.policy_epoch === null ? null : BigInt(row.policy_epoch).toString();
    const invalid = actions === null || scopes === null || scopes.length === 0 || issuedAt === null
      || policyEpoch === null || actions.some((action) => !AUTHORIZATION_ACTIONS.includes(action as AuthorizationAction));
    const status = invalid ? 'invalid' as const
      : row.revoked_seq !== null ? 'revoked' as const
        : BigInt(policyEpoch) !== currentEpoch ? 'stale' as const
          : Date.parse(expiresAt) <= Date.parse(now) ? 'expired' as const
            : 'active' as const;
    return {
      grantId: row.grant_id, principalId: row.principal_id, actingAgent: row.acting_agent,
      scopes: scopes ?? [], expiresAt,
      allowedActions: (actions ?? []).filter((action): action is AuthorizationAction => (
        AUTHORIZATION_ACTIONS.includes(action as AuthorizationAction)
      )),
      issuedAt, policyEpoch, revoked: row.revoked_seq !== null, status,
    };
  });
}
