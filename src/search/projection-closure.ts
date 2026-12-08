// The artifacts whose projected search rows a run of ledger events can change
// (design W, "The reverse rules"; slices W4a and W9). The update of a write
// replaces the rows of these artifacts in the active search generation, and
// the activation of a full rebuild replaces them in its build, which it read
// before these events. The drift check skips them, because their update has
// not run yet (slice W8). Nothing here imports the projection modules, so the
// rebuild and the update both use it.
import type { DatabaseClient } from '../storage/database.ts';
import { projectionTouch, type ProjectionEvent, type SourceRecordKey } from './projection-touch.ts';

// First values of the bounds (design W.1 step 5). Past either one the update
// writes nothing and the full build runs instead. The slice measured the
// update against the full rebuild at these sizes; the roadmap entry holds
// the figures.
export const DELTA_EVENT_LIMIT = 10_000;
export const DELTA_ARTIFACT_LIMIT = 5_000;

export type ClosureLimits = { readonly events: number; readonly artifacts: number };

export const CLOSURE_LIMITS: ClosureLimits = Object.freeze({ events: DELTA_EVENT_LIMIT, artifacts: DELTA_ARTIFACT_LIMIT });

export type DeltaPlan =
  | { readonly kind: 'full'; readonly reason: 'full_event' | 'event_bound' }
  | {
    readonly kind: 'delta';
    readonly artifactIds: readonly string[];
    readonly sourceRecords: readonly SourceRecordKey[];
    readonly connectionIds: readonly string[];
    readonly collectionIds: readonly string[];
  };

// What the events after the applied sequence ask of the update. Pure: the
// class of each event comes from projectionTouch (slice W3). A neutral or a
// state event names no row; any event of the full class makes the plan full.
export function planProjectionDelta(
  events: readonly ProjectionEvent[],
  eventLimit: number = DELTA_EVENT_LIMIT,
): DeltaPlan {
  if (events.length > eventLimit) return { kind: 'full', reason: 'event_bound' };
  const artifactIds = new Set<string>();
  const sourceRecords = new Map<string, SourceRecordKey>();
  const connectionIds = new Set<string>();
  const collectionIds = new Set<string>();
  for (const event of events) {
    const touch = projectionTouch(event);
    switch (touch.kind) {
      case 'neutral':
      case 'state':
        break;
      case 'full':
        return { kind: 'full', reason: 'full_event' };
      case 'artifacts':
        for (const artifactId of touch.artifactIds) artifactIds.add(artifactId);
        for (const record of touch.sourceRecords) {
          sourceRecords.set(JSON.stringify([record.connectionId, record.nativeId]), record);
        }
        break;
      case 'connection':
        connectionIds.add(touch.connectionId);
        break;
      case 'collection':
        collectionIds.add(touch.collectionId);
        break;
    }
  }
  return {
    kind: 'delta',
    artifactIds: [...artifactIds].sort(),
    sourceRecords: [...sourceRecords.values()],
    connectionIds: [...connectionIds].sort(),
    collectionIds: [...collectionIds].sort(),
  };
}

// One statement: the artifacts named by the events, then the artifacts whose
// rows read them (design W, "The reverse rules"): each memory whose source
// is named, and each revision of each project record key that has a named
// revision. One level is enough, because no projected row reads the source
// of a source. Every table read names the session tenant, so a session that
// row-level security does not bind still reads one tenant. $1 holds artifact
// ids, $2 and $3 the connection and native id of each source record, $4
// connection ids whose every artifact is named, and $5 the row limit. The
// two reverse rules read the named ids as one array, so each takes its
// index (migration 058) whatever the planner estimates for the named set:
// a local store has no statistics, and a join there chose a scan of every
// memory for each named artifact (3.9 s for 1,000 ids at 20,000 elements).
const CLOSURE_SQL = `WITH named AS MATERIALIZED (
    SELECT artifact.artifact_id FROM canon.artifact artifact
     WHERE artifact.artifact_id = ANY($1::text[])
       AND artifact.tenant_id = current_setting('app.tenant_id', true)
    UNION
    SELECT record.artifact_id FROM canon.source_record record
      JOIN unnest($2::text[], $3::text[]) AS named_record(connection_id, native_id)
        ON record.connection_id = named_record.connection_id AND record.source_native_id = named_record.native_id
     WHERE record.tenant_id = current_setting('app.tenant_id', true)
    UNION
    SELECT artifact.artifact_id FROM canon.artifact artifact
     WHERE artifact.connection_id = ANY($4::text[])
       AND artifact.tenant_id = current_setting('app.tenant_id', true)
  )
  SELECT artifact_id FROM named
  UNION
  SELECT memory.artifact_id FROM canon.memory_record memory
   WHERE memory.source_artifact_id = ANY(ARRAY(SELECT artifact_id FROM named))
     AND memory.tenant_id = current_setting('app.tenant_id', true)
  UNION
  SELECT other.artifact_id FROM canon.project_record_revision revision
    JOIN canon.project_record_revision other
      ON other.record_key = revision.record_key AND other.tenant_id = revision.tenant_id
   WHERE revision.artifact_id = ANY(ARRAY(SELECT artifact_id FROM named))
     AND revision.tenant_id = current_setting('app.tenant_id', true)
  ORDER BY artifact_id LIMIT $5`;

// The artifacts of the closure of a plan, in id order, at most `limit + 1`,
// so that a caller knows when the bound is passed.
export async function deltaClosure(
  transaction: DatabaseClient,
  plan: Extract<DeltaPlan, { readonly kind: 'delta' }>,
  limit: number,
): Promise<readonly string[]> {
  const named = plan.artifactIds.length + plan.sourceRecords.length + plan.connectionIds.length;
  if (named === 0) return [];
  return (await transaction.query<{ artifact_id: string }>(CLOSURE_SQL, [
    plan.artifactIds,
    plan.sourceRecords.map((record) => record.connectionId),
    plan.sourceRecords.map((record) => record.nativeId),
    plan.connectionIds,
    limit + 1,
  ])).rows.map((row) => row.artifact_id);
}

export type LaterClosure =
  // The search rows of `artifactIds` and the context directories of
  // `collectionIds` can differ from the canonical rows after the `events`
  // events up to `lastSeq` (null: no event came).
  | {
    readonly kind: 'closure';
    readonly artifactIds: readonly string[];
    readonly collectionIds: readonly string[];
    readonly events: number;
    readonly lastSeq: bigint | null;
  }
  // An event of the full class, or a bound: only the full build is correct.
  | { readonly kind: 'full'; readonly reason: 'full_event' | 'event_bound' | 'closure_bound' };

// The closure of the tenant's events after `from`, in one read of the events
// and at most one closure statement (slice W9). The activation of a rebuild
// reads it under the ledger lock, so no event of the tenant comes after the
// read; the build reads it without the lock, to name the rows that a write
// changed while the build copied the corpus.
export async function laterClosure(
  transaction: DatabaseClient,
  from: bigint,
  limits: ClosureLimits,
): Promise<LaterClosure> {
  // One event past the bound is enough to know the bound is passed.
  const events = (await transaction.query<{ seq: number | bigint | string; type: string; payload: unknown }>(
    `SELECT seq, type, payload FROM canon.event
      WHERE seq > $1 AND tenant_id = current_setting('app.tenant_id', true)
      ORDER BY seq LIMIT $2`,
    [from, limits.events + 1],
  )).rows;
  const plan = planProjectionDelta(events, limits.events);
  if (plan.kind === 'full') return plan;
  const artifactIds = await deltaClosure(transaction, plan, limits.artifacts);
  if (artifactIds.length > limits.artifacts) return { kind: 'full', reason: 'closure_bound' };
  const last = events[events.length - 1];
  return {
    kind: 'closure', artifactIds, collectionIds: plan.collectionIds, events: events.length,
    lastSeq: last === undefined ? null : BigInt(last.seq),
  };
}
