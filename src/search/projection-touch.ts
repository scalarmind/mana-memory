// The class of each ledger event for the search and context projections
// (slice W3, 2026-10-03, design W.2). One vocabulary serves the rebuild,
// which keeps a build that only neutral and state events followed and
// replaces in it the rows that other events name (slice W9), and the update
// of some artifacts, which re-projects the artifacts that an event names. A type that this table does not hold is `full`. A payload
// that is not an object, or an identifier that is absent or not in its
// form, makes an event that must name its rows `full`. The caller then
// rebuilds the whole projection. No function here reads a database, a
// clock, or a file.

export type ProjectionClass =
  | 'neutral' | 'state' | 'artifact' | 'artifact_other' | 'connection' | 'collection' | 'full';

export type SourceRecordKey = { readonly connectionId: string; readonly nativeId: string };

export type ProjectionTouch =
  // The event changes no canonical row that a projection reads.
  | { readonly kind: 'neutral' }
  // The event changes only a memory state, which search, retrieve and the
  // standing pack read at query time. No projected row changes.
  | { readonly kind: 'state' }
  // The projected rows of these artifacts can change. A source record key
  // names its artifact through canon.source_record.
  | { readonly kind: 'artifacts'; readonly artifactIds: readonly string[]; readonly sourceRecords: readonly SourceRecordKey[] }
  // The projected rows of every artifact of this connection can change.
  | { readonly kind: 'connection'; readonly connectionId: string }
  // The context directories of this collection can change.
  | { readonly kind: 'collection'; readonly collectionId: string }
  // Only the full rebuild is correct: the type is in the full class, the
  // table does not hold the type, or the payload does not name its rows.
  | { readonly kind: 'full'; readonly reason: 'class' | 'unclassified' | 'payload' };

export type ProjectionEvent = { readonly type: string; readonly payload: unknown };

// Each catalog type in one class. tests/projection-touch.test.ts walks the
// event catalog and fails when a type has no class here. Move a type out of
// `full` only with a test operation that exercises it (design W, W.2).
export const PROJECTION_CLASSES: Readonly<Record<ProjectionClass, readonly string[]>> = {
  // A grant, a token, a session record, a meter, feedback, a plan, a source
  // connection or its status, a new segment, and the epoch. Authorization
  // reads a grant and the epoch at query time; no projected row reads them.
  // A missing local file changes only the local inventory, which no
  // projected row reads; the archive of its revision is an `object_archived`
  // event of its own (slice W5c, with the local sync of the property test).
  neutral: [
    'index_rebuilt', 'mcp_session_opened', 'model_call_metered', 'answer_metered', 'model_content_sent',
    'token_issued', 'token_revoked',
    'oauth_client_registered', 'oauth_code_issued', 'oauth_refresh_issued', 'oauth_refresh_rotated',
    'oauth_refresh_reaccepted', 'oauth_refresh_reaccept_undone',
    'oauth_refresh_reuse_revoked', 'oauth_refresh_revoked', 'oauth_subject_binding_created',
    'oauth_subject_binding_revoked', 'oauth_subject_binding_rebound', 'oauth_subject_binding_role_event', 'oauth_subject_binding_scim_id',
    'oauth_client_approved',
    'oauth_client_approval_revoked', 'oauth_client_pruned',
    // Issue #1401: a sign-in refused because the plan is full, once a day.
    'access_denied',
    'terms_accepted', 'tenant_plan_set', 'graph_visited', 'graph_topics_set',
    'evidence_feedback_recorded', 'retrieval_feedback_recorded', 'interest_reviewed',
    'source_verified', 'vault_synchronized', 'session_started', 'session_committed',
    'access_segment_created', 'access_granted', 'access_revoked', 'access_narrowed', 'access_team_given',
    'policy_epoch_advanced', 'source_connected', 'native_policy_changed', 'resource_missing',
    // The two meter events of the links (migration 064) change no projected
    // row, so a Library view that records one never makes the next update
    // or activation build the whole tenant again.
    'link_shown', 'link_followed',
    // A ledger hold (migration 065) stops writes and changes no projected
    // row (design LC, section 3).
    'ledger_hold_placed', 'ledger_hold_released',
    // A keep of a review queue row (migration 070) changes no memory row;
    // the queue reads it at query time.
    'memory_review_kept',
    // These stand in the ledger of the administrative tenant, not of the
    // closed one (migrations 072 and 096), and change no projected row there.
    'tenant_closed', 'tenant_reopened', 'tenant_erase_started', 'tenant_erased',
    // The answer check mode (migration 076) changes no projected row.
    'tenant_judgment_set',
    // The yes before the checkout of Solo (migration 097) changes no projected row.
    'professional_purchase_stated',
    // A setting for the start text of the agents (migration 100) changes no projected row.
    'unasked_saving_set',
  ],
  state: ['memory_dismissed', 'memory_superseded', 'inferred_memory_reviewed'],
  // payload.artifact_id names the artifact.
  artifact: [
    'artifact_published', 'memory_recorded', 'session_message_recorded',
    'project_record_created', 'project_record_rectified',
    'skill_reference_imported', 'skill_adaptation_recorded',
    'artifact_access_segments_changed', 'artifact_labeled',
    'object_deleted', 'object_restored', 'object_erased', 'object_archived',
    'resource_restored', 'quarantine_released',
    'collection_membership_added', 'collection_membership_removed',
  ],
  // affected_artifact_ids (a closure quarantine), artifact_id, or
  // duplicate_of name the artifacts; with none of them, the capture's
  // connection_id and source_native_id name one source record.
  artifact_other: ['resource_quarantined', 'resource_discovered'],
  // payload.connection_id names the connection.
  connection: ['source_audience_changed'],
  // payload.collection_id names the collection.
  collection: ['collection_created'],
  // The rare and the unclear types, on purpose.
  full: [
    'policy_changed', 'rollback_activated', 'source_disconnected', 'source_revoked',
    'memory_demoted',
    'artifact_added', 'owner_assigned', 'document_parsed', 'claim_proposed', 'claim_verified',
    'claim_disputed', 'access_requested', 'partial_view_created',
    'evidence_retrieved', 'exposure_charged', 'profile_created', 'security_checks_recorded',
    // Issue #176: one reset of the demo tenant, once a day.
    'demo_reset',
  ],
};

const CLASS_OF: ReadonlyMap<string, ProjectionClass> = new Map(
  (Object.entries(PROJECTION_CLASSES) as [ProjectionClass, readonly string[]][])
    .flatMap(([projectionClass, types]) => types.map((type) => [type, projectionClass] as const)),
);

const ARTIFACT_ID = /^art_[0-9a-f]{64}$/u;
const CONNECTION_ID = /^src_[a-z]+_[0-9a-f]{24}$/u;
const COLLECTION_ID = /^col_[0-9a-f]{24}$/u;

const NEUTRAL: ProjectionTouch = Object.freeze({ kind: 'neutral' });
const STATE: ProjectionTouch = Object.freeze({ kind: 'state' });
const FULL_CLASS: ProjectionTouch = Object.freeze({ kind: 'full', reason: 'class' });
const UNCLASSIFIED: ProjectionTouch = Object.freeze({ kind: 'full', reason: 'unclassified' });
const MALFORMED: ProjectionTouch = Object.freeze({ kind: 'full', reason: 'payload' });

// The class of one event type, or null when the table does not hold it.
export function projectionClass(type: string): ProjectionClass | null {
  return CLASS_OF.get(type) ?? null;
}

function isArtifactId(value: unknown): value is string {
  return typeof value === 'string' && ARTIFACT_ID.test(value);
}

function fieldsOf(payload: unknown): Readonly<Record<string, unknown>> | null {
  return typeof payload === 'object' && payload !== null && !Array.isArray(payload)
    ? payload as Readonly<Record<string, unknown>> : null;
}

function artifacts(artifactIds: readonly string[], sourceRecords: readonly SourceRecordKey[]): ProjectionTouch {
  return { kind: 'artifacts', artifactIds: [...new Set(artifactIds)].sort(), sourceRecords };
}

// The artifacts of a quarantine or a discovery. Each field that is present
// must be in its form; an absent field is skipped.
function otherFieldTouch(fields: Readonly<Record<string, unknown>>): ProjectionTouch {
  const ids: string[] = [];
  for (const name of ['artifact_id', 'duplicate_of']) {
    const value = fields[name];
    if (value === undefined) continue;
    if (!isArtifactId(value)) return MALFORMED;
    ids.push(value);
  }
  const affected = fields['affected_artifact_ids'];
  if (affected !== undefined) {
    if (!Array.isArray(affected) || affected.length === 0 || !affected.every(isArtifactId)) return MALFORMED;
    ids.push(...affected);
  }
  if (ids.length > 0) return artifacts(ids, []);
  const connectionId = fields['connection_id'];
  const nativeId = fields['source_native_id'];
  if (typeof connectionId !== 'string' || !CONNECTION_ID.test(connectionId)
    || typeof nativeId !== 'string' || nativeId === '') return MALFORMED;
  return artifacts([], [{ connectionId, nativeId }]);
}

// What one event can change in the projections. A neutral or a state event
// does not read its payload.
export function projectionTouch(event: ProjectionEvent): ProjectionTouch {
  const projectionClassOfType = projectionClass(event.type);
  if (projectionClassOfType === null) return UNCLASSIFIED;
  if (projectionClassOfType === 'neutral') return NEUTRAL;
  if (projectionClassOfType === 'state') {
    // A take-back refuses the search row of each version, also of one whose
    // readers do not change, so each needs a new row.
    const versions = fieldsOf(event.payload)?.['versions'];
    if (versions === undefined) return STATE;
    return Array.isArray(versions) && versions.every(isArtifactId) ? artifacts(versions, []) : MALFORMED;
  }
  if (projectionClassOfType === 'full') return FULL_CLASS;
  const fields = fieldsOf(event.payload);
  if (fields === null) return MALFORMED;
  switch (projectionClassOfType) {
    case 'artifact': {
      const artifactId = fields['artifact_id'];
      return isArtifactId(artifactId) ? artifacts([artifactId], []) : MALFORMED;
    }
    case 'artifact_other':
      return otherFieldTouch(fields);
    case 'connection': {
      const connectionId = fields['connection_id'];
      return typeof connectionId === 'string' && CONNECTION_ID.test(connectionId)
        ? { kind: 'connection', connectionId } : MALFORMED;
    }
    case 'collection': {
      const collectionId = fields['collection_id'];
      return typeof collectionId === 'string' && COLLECTION_ID.test(collectionId)
        ? { kind: 'collection', collectionId } : MALFORMED;
    }
  }
}
