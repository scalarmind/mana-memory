import { sha256Hex } from '../knowledge/artifact-identity.ts';
import { appendEvent, lockTenantLedger } from '../storage/repository.ts';
import { namedRowsSql, rowOfArtifactSql } from '../storage/named-rows.ts';
import type { DatabaseClient, DatabaseTransaction } from '../storage/database.ts';
import { rebuildContextProjection } from '../context/projection.ts';
import { privateSegmentId } from '../authorization/access-segments.ts';
import { CLOSURE_LIMITS, laterClosure, type ClosureLimits, type LaterClosure } from './projection-closure.ts';
import { addLinks, dropLinks, type LinkBatchBounds } from '../knowledge/link-index.ts';
import type { TimeLimit } from './projection-delta.ts';

export type ProjectionValidation = {
  readonly valid: boolean;
  readonly generationId: string;
  readonly canonicalDocuments: number;
  readonly projectedDocuments: number;
  readonly violations: readonly string[];
};

// The eligibility of the artifact `a` of the connection `s` for the search
// projection: published, not quarantined, not deleted; a memory needs a
// memory row whose source is published, not quarantined and not deleted, or
// a session message row; a project artifact must be the latest revision of
// its record key. The build, its count, and the validation read this one
// condition (slice W1). Each column it reads is NOT NULL, so its negation
// finds exactly the ineligible rows.
export const eligibleSql = `a.lifecycle_state = 'PUBLISHED'
       AND a.security_status <> 'QUARANTINED'
       AND a.deleted_seq IS NULL
       AND (s.source_type <> 'memory' OR EXISTS (
         SELECT 1 FROM canon.memory_record memory
         JOIN canon.artifact source ON source.artifact_id = memory.source_artifact_id
         WHERE memory.artifact_id = a.artifact_id
           AND source.lifecycle_state = 'PUBLISHED'
           AND source.security_status <> 'QUARANTINED'
           AND source.deleted_seq IS NULL
       ) OR EXISTS (SELECT 1 FROM canon.session_message message WHERE message.artifact_id = a.artifact_id))
       AND (s.source_type <> 'project' OR EXISTS (
         SELECT 1 FROM canon.project_record_revision record
         WHERE record.artifact_id = a.artifact_id
           AND record.revision_number = (
             SELECT max(current.revision_number) FROM canon.project_record_revision current
             WHERE current.record_key = record.record_key
           )
       ))`;

const ELIGIBLE_DOCUMENT_COUNT_SQL = `SELECT count(*) AS count FROM canon.document_version d
     JOIN canon.artifact a ON a.artifact_id = d.artifact_id
     JOIN canon.source_connection s ON s.connection_id = a.connection_id
     WHERE ${eligibleSql}`;

// The four checks of a generation in one statement. $1 is the generation.
// With a restriction, $2 is a text[] of artifact ids and each check reads
// only those artifacts: an update of some artifacts validates exactly what
// it wrote, with the same conditions as the full validation (slice W4a).
// With an exclusion, $2 holds the artifacts that each check skips: the
// drift check skips the rows that events after the applied sequence name,
// which their update has not replaced yet (slice W8).
// The eligible canonical count equals the projected count, no projected row
// is ineligible, each row's policy version equals its exposure, and each row
// has its two provenance anchors.
function validationCountsSql(scope: 'all' | 'only' | 'except'): string {
  const scoped = (column: string) => (scope === 'except' ? `
       AND NOT (${column} = ANY($2::text[]))` : '');
  const artifacts = scope === 'only' ? namedRowsSql('canon.artifact', '$2') : 'canon.artifact';
  const documents = scope === 'only'
    ? namedRowsSql('derived.search_document', '$2', 'one.generation_id = $1')
    : 'derived.search_document';
  return `SELECT
    (SELECT count(*) FROM ${artifacts} a
       CROSS JOIN ${rowOfArtifactSql('canon.document_version', 'a.artifact_id')} d
       JOIN canon.source_connection s ON s.connection_id = a.connection_id
      WHERE ${eligibleSql}${scoped('a.artifact_id')}) AS canonical,
    (SELECT count(*) FROM ${documents} d
      WHERE d.generation_id = $1${scoped('d.artifact_id')}) AS projected,
    (SELECT count(*) FROM ${documents} d
       CROSS JOIN ${rowOfArtifactSql('canon.artifact', 'd.artifact_id')} a
       JOIN canon.source_connection s ON s.connection_id = a.connection_id
      WHERE d.generation_id = $1${scoped('d.artifact_id')} AND (
        d.lifecycle_state <> 'PUBLISHED'
        OR d.security_status = 'QUARANTINED'
        OR NOT (${eligibleSql})
      )) AS ineligible,
    (SELECT count(*) FROM ${documents} d
       LEFT JOIN ${rowOfArtifactSql('canon.policy_exposure', 'd.artifact_id')} e ON true
      WHERE d.generation_id = $1${scoped('d.artifact_id')}
        AND (e.artifact_id IS NULL OR e.policy_version <> d.policy_version)) AS missing_policy,
    (SELECT count(*) FROM ${documents} d
      WHERE d.generation_id = $1${scoped('d.artifact_id')} AND (
        NOT EXISTS (
          SELECT 1 FROM canon.provenance_edge p
          WHERE p.from_kind = 'source_connection'
            AND p.to_kind = 'artifact' AND p.to_id = d.artifact_id
        ) OR NOT EXISTS (
          SELECT 1 FROM canon.provenance_edge p
          WHERE p.from_kind = 'document_version' AND p.from_id = d.document_id
            AND p.to_kind = 'artifact' AND p.to_id = d.artifact_id
        )
      )) AS missing_provenance`;
}

const FULL_VALIDATION_SQL = validationCountsSql('all');
const RESTRICTED_VALIDATION_SQL = validationCountsSql('only');
const EXCLUDING_VALIDATION_SQL = validationCountsSql('except');

type ValidationCounts = {
  readonly canonical: number | bigint; readonly projected: number | bigint; readonly ineligible: number | bigint;
  readonly missing_policy: number | bigint; readonly missing_provenance: number | bigint;
};

// The full validation of a generation, or, with `restrictTo`, the same four
// checks over those artifacts alone, or, with `{ except }`, over every
// artifact but those.
export async function validateSearchProjection(
  database: DatabaseClient,
  generationId: string,
  restrictTo?: readonly string[] | { readonly except: readonly string[] },
): Promise<ProjectionValidation> {
  const generation = await database.query<{ generation_id: string }>(
    'SELECT generation_id FROM derived.projection_generation WHERE generation_id = $1',
    [generationId],
  );
  if (generation.rows.length === 0) {
    return {
      valid: false,
      generationId,
      canonicalDocuments: 0,
      projectedDocuments: 0,
      violations: ['generation_absent'],
    };
  }
  const counts = (await database.query<ValidationCounts>(
    restrictTo === undefined ? FULL_VALIDATION_SQL
      : 'except' in restrictTo ? EXCLUDING_VALIDATION_SQL : RESTRICTED_VALIDATION_SQL,
    restrictTo === undefined ? [generationId]
      : 'except' in restrictTo ? [generationId, [...restrictTo.except]] : [generationId, [...restrictTo]],
  )).rows[0];
  const canonicalDocuments = Number(counts?.canonical ?? 0);
  const projectedDocuments = Number(counts?.projected ?? 0);
  const violations: string[] = [];
  if (canonicalDocuments !== projectedDocuments) violations.push('document_count_mismatch');
  if (Number(counts?.ineligible ?? 0) > 0) violations.push('ineligible_document_present');
  if (Number(counts?.missing_policy ?? 0) > 0) violations.push('policy_projection_missing');
  if (Number(counts?.missing_provenance ?? 0) > 0) violations.push('provenance_anchor_missing');
  return {
    valid: violations.length === 0,
    generationId,
    canonicalDocuments,
    projectedDocuments,
    violations,
  };
}

// A derived rebuild reads canonical rows and stamps them into one tenant's
// generation. A session that can see more than one tenant (a database
// owner or an RDS master role, which row-level security does not bind)
// would copy other tenants' content into this tenant's projection, so the
// rebuild refuses such a session, and so does the full drift check, whose
// counts would read other tenants' rows (slice W8). A local PGlite store
// holds one tenant.
export async function assertSingleTenantView(database: { query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }> }): Promise<void> {
  const seen = await database.query<{ n: number }>(
    'SELECT count(DISTINCT tenant_id)::int AS n FROM canon.artifact',
  );
  if ((seen.rows[0]?.n ?? 0) > 1) {
    throw new Error('This session sees more than one tenant. Run derived rebuilds as the application role.');
  }
}

// What the activation of a rebuild does with a build that is still there and
// valid (slice W9). The build read the ledger head without the lock; the
// activation reads, under the lock, the closure of every event after that
// head. An event of the full class or a bound: build again under the lock.
// No row to replace (only neutral, memory state or collection events came,
// slice W3): activate the build as it is. Else replace the rows of that
// closure and the rows that the build's validation left out, then activate.
// Pure: the reads are the caller's.
export type BuildActivation =
  | { readonly step: 'activate' }
  | { readonly step: 'catch_up'; readonly artifactIds: readonly string[]; readonly appliedSeq: bigint }
  | {
    readonly step: 'build_again';
    readonly reason: 'not_held' | 'not_valid' | Extract<LaterClosure, { readonly kind: 'full' }>['reason'];
  };

export function buildActivation(input: {
  readonly builtFrom: bigint;
  // The rows that the build's validation left out (BuiltGeneration.pending).
  readonly pending: readonly string[];
  readonly later: LaterClosure;
  readonly artifactLimit: number;
}): BuildActivation {
  if (input.later.kind === 'full') return { step: 'build_again', reason: input.later.reason };
  const artifactIds = [...new Set([...input.later.artifactIds, ...input.pending])].sort();
  if (artifactIds.length === 0) return { step: 'activate' };
  if (artifactIds.length > input.artifactLimit) return { step: 'build_again', reason: 'closure_bound' };
  return { step: 'catch_up', artifactIds, appliedSeq: input.later.lastSeq ?? input.builtFrom };
}

type BuiltGeneration = {
  readonly generationId: string;
  readonly builtFrom: bigint;
  readonly documents: number;
  readonly validation: ProjectionValidation;
  // The rows that the validation left out, because a write changed them
  // while the build copied the corpus; the activation replaces them.
  readonly pending: readonly string[];
};

// The rebuild has two transactions. The first builds and validates a new
// generation and appends nothing, so it takes no ledger lock, and the other
// writes of the tenant do not wait for the whole-corpus copy. The second
// takes the ledger lock first, appends index_rebuilt, and activates the
// generation. When an event that can change a projected row came after the
// build read the head, the second transaction replaces the rows that those
// events name in the build, as the update of a write does in the active
// generation, and validates them (slice W9). Under steady writes the lock
// then lasts for the rows of those writes, not for a second copy of the
// corpus. A build that is gone or not valid, an event of the full class, a
// bound, or replaced rows that are not valid make the second transaction
// remove the build and build again under the lock, so a stale build never
// becomes active. A failed rebuild leaves no generation of its own.
// The context transaction that follows removes the inactive generations
// past their grace and the abandoned builds (slice S1), so the build of a
// concurrent rebuild can be gone when its activation takes the lock; that
// rebuild builds again under the lock.
// The activation also deletes the link rows of every artifact that has no
// document in the activated generation (Move 217). After the context
// rebuild, the link index parses each source that has no rows of the
// current parser in batches of their own (src/knowledge/link-index.ts); a
// stop or a failure there leaves those sources as text and never fails the
// rebuild.
export async function rebuildSearchProjection(input: {
  readonly database: { transaction<T>(callback: (transaction: DatabaseTransaction) => Promise<T>): Promise<T> };
  readonly actorPrincipal: string;
  readonly now: string;
  // The bounds of the rows that the activation replaces; a test passes its own.
  readonly limits?: ClosureLimits;
  // The deadline of the link step, made when the step starts: a rebuild in
  // a request passes one (requestLinkLimit); the operator rebuild, the
  // deploy rebuild and the scripts pass none and index every source.
  readonly linkLimit?: () => TimeLimit;
  // The bounds of a link batch; a test passes its own.
  readonly linkBounds?: LinkBatchBounds;
}): Promise<{ readonly generationId: string; readonly documents: number }> {
  const limits = input.limits ?? CLOSURE_LIMITS;
  const built = await input.database.transaction(async (transaction) => {
    await assertSingleTenantView(transaction);
    return buildGeneration(transaction, input.now, limits);
  });
  // A null count is read after the commit (a caught-up build, below).
  let result: { readonly generationId: string; readonly documents: number | null };
  try {
    result = await input.database.transaction(async (transaction) => {
      await lockTenantLedger(transaction);
      // The row lock keeps the build from the prune of another rebuild's
      // context transaction, which skips a locked row, until it is active.
      // That prune is the only other transaction that locks a build row, so
      // the exposure rows that a catch-up inserts after this lock make no
      // cycle with it.
      const held = await transaction.query<{ generation_id: string }>(
        'SELECT generation_id FROM derived.projection_generation WHERE generation_id = $1 FOR UPDATE',
        [built.generationId],
      );
      const step: BuildActivation = held.rows.length === 0 ? { step: 'build_again', reason: 'not_held' }
        : !built.validation.valid ? { step: 'build_again', reason: 'not_valid' }
        : buildActivation({
          builtFrom: built.builtFrom,
          pending: built.pending,
          // Under the ledger lock no event of the tenant comes after this read.
          later: await laterClosure(transaction, built.builtFrom, limits),
          artifactLimit: limits.artifacts,
        });
      let generation: { readonly generationId: string; readonly builtFrom: bigint; readonly documents: number | null } = built;
      let again = step.step === 'build_again';
      if (step.step === 'catch_up') {
        const replaced = await replaceSearchRows(transaction, built.generationId, step.artifactIds);
        if (replaced.validation.valid) {
          await transaction.query(
            'UPDATE derived.projection_generation SET built_from_seq = $2 WHERE generation_id = $1',
            [built.generationId, step.appliedSeq],
          );
          // The rows of the build are not known here without a count of
          // the whole generation: an erasure after the build read the head
          // deletes the rows of its record from every generation, so the
          // replacement does not see them. The count runs after the commit,
          // so the ledger lock does not last for a read of the corpus.
          generation = { generationId: built.generationId, builtFrom: step.appliedSeq, documents: null };
        } else {
          again = true;
        }
      }
      if (again) {
        await transaction.query('DELETE FROM derived.projection_generation WHERE generation_id = $1', [built.generationId]);
        const rebuilt = await buildGeneration(transaction, input.now, limits);
        // Under the lock no event follows the head, so a build there has no
        // pending rows; one with pending rows is refused all the same.
        if (!rebuilt.validation.valid || rebuilt.pending.length > 0) {
          const violations = rebuilt.pending.length > 0 ? [...rebuilt.validation.violations, 'rows_pending'] : rebuilt.validation.violations;
          throw new Error(`The search projection is not valid (${violations.join(', ')}).`);
        }
        generation = rebuilt;
      }
      await appendEvent(transaction, {
        type: 'index_rebuilt',
        payload: { generation_id: generation.generationId, built_from_seq: generation.builtFrom.toString() },
        recordedAt: input.now,
        validFrom: input.now,
        actorPrincipal: input.actorPrincipal,
        actorAgent: null,
        policyEpoch: 1n,
      });
      await transaction.query(
        // The tenant filter keeps a superuser session inside its own tenant;
        // row-level security already scopes an application session.
        // The retirement time starts the grace in which the context
        // transaction keeps the generation for a request that still reads it.
        `UPDATE derived.projection_generation SET active = false, retired_at = $2
          WHERE active AND generation_id <> $1 AND tenant_id = current_setting('app.tenant_id', true)`,
        [generation.generationId, input.now],
      );
      // A generation that is not there to activate fails the transaction, so
      // the deactivation above rolls back and the earlier generation stays.
      const activated = await transaction.query<{ generation_id: string }>(
        'UPDATE derived.projection_generation SET active = true WHERE generation_id = $1 AND validated RETURNING generation_id',
        [generation.generationId],
      );
      if (activated.rows.length !== 1) throw new Error('The search projection generation is not available to activate.');
      // The link rows leave with the search rows, under the same lock.
      await dropLinks(transaction, 'all');
      return { generationId: generation.generationId, documents: generation.documents };
    });
  } catch (error) {
    // The first transaction committed its build; remove it, as a rebuild in
    // one transaction left nothing when it failed.
    await input.database.transaction(async (transaction) => transaction.query(
      'DELETE FROM derived.projection_generation WHERE generation_id = $1 AND NOT active', [built.generationId],
    )).catch(() => undefined);
    throw error;
  }
  let documents = result.documents;
  if (documents === null) {
    // The rows of the activated generation after the commit. A write that
    // updates the generation after the commit is in this count too.
    const counted = await input.database.transaction(async (transaction) => transaction.query<{ count: number | bigint }>(
      'SELECT count(*) AS count FROM derived.search_document WHERE generation_id = $1', [result.generationId],
    ));
    documents = Number(counted.rows[0]?.count ?? 0);
  }
  await rebuildContextProjection({ database: input.database, now: input.now });
  await addLinks(input.database, 'all', input.linkLimit?.(), input.linkBounds);
  return { generationId: result.generationId, documents };
}

// The segments that hold one artifact in a memory scope: its own current
// bindings and, for a session message, the private segment of the session
// actor from the $2 map. An actor absent from the map gets the artifact's
// connection instead, which no member grant holds, so a gap fails closed.
function heldSegments(artifact: string): string {
  return `SELECT binding.segment_id FROM canon.artifact_access_segment binding
           WHERE binding.artifact_id = ${artifact} AND binding.replaced_seq IS NULL
          UNION
          SELECT COALESCE($2::jsonb ->> session.actor_principal, message_artifact.connection_id)
            FROM canon.session_message message
            JOIN canon.agent_session session ON session.session_id = message.session_id
            JOIN canon.artifact message_artifact ON message_artifact.artifact_id = message.artifact_id
           WHERE message.artifact_id = ${artifact}`;
}

// Session audience (2026-10-02): a session message is its writer's alone,
// also when it was written under the tenant segment alone, before the
// writer had a private segment row. The projection adds the private segment
// of the session actor to the message, and so to a memory that cites it.
// The ids come from the shared derivation, not from SQL. This is the one map
// from a session actor to its private segment, for the full build and for an
// update of some artifacts (slice W1). An actor id that cannot name a
// segment stays out of the map, and its messages fall closed in
// heldSegments above.
export function sessionAudience(actorIds: readonly string[]): Readonly<Record<string, string>> {
  return Object.fromEntries(actorIds.flatMap((actorId) => {
    try {
      return [[actorId, privateSegmentId(actorId)]];
    } catch {
      return [];
    }
  }));
}

// The knowledge field of a source type, as SQL over one source_type column.
// An unknown source type gives NULL, which no field clearance holds.
export function knowledgeFieldSql(sourceType: string): string {
  return `CASE ${sourceType}
        WHEN 'x' THEN 'x_bookmarks'
        WHEN 'web' THEN 'web_pages'
        WHEN 'local' THEN 'local_files'
        WHEN 'memory' THEN 'agent_memory'
        WHEN 'project' THEN 'project_records'
        WHEN 'skill' THEN 'skills'
      END`;
}

export const SEARCH_DOCUMENT_COLUMNS = `generation_id, artifact_id, document_id, title, body, source_url,
      lifecycle_state, security_status, knowledge_field, required_clearance,
      scope_identifiers, allowed_actions, dedicated_access_required,
      combination_groups, policy_version`;

const QUERY_PARAMETER = /^\$[1-9][0-9]*$/u;

// The projected search rows, in the columns of derived.search_document. $1
// is the generation id and $2 the session audience as JSON (sessionAudience
// above). With `restrictTo`, the name of one query parameter that holds a
// text[] of artifact ids, only those artifacts are projected; the full build
// passes none. Any other value of `restrictTo` is refused, so no caller text
// reaches the SQL.
export function projectedRowsSql(input: { readonly restrictTo?: string }): string {
  if (input.restrictTo !== undefined && !QUERY_PARAMETER.test(input.restrictTo)) {
    throw new Error('The projection restriction must name one query parameter.');
  }
  const artifacts = input.restrictTo === undefined
    ? 'canon.artifact' : namedRowsSql('canon.artifact', input.restrictTo);
  return `SELECT $1 AS generation_id, a.artifact_id, d.document_id, d.title, d.body, d.source_url,
      a.lifecycle_state, a.security_status,
      ${knowledgeFieldSql('s.source_type')} AS knowledge_field,
      COALESCE(label.classification, 'internal') AS required_clearance,
      CASE WHEN s.source_type = 'memory' THEN COALESCE(
        (SELECT jsonb_agg(held.segment_id ORDER BY held.segment_id)
         FROM canon.memory_record memory
         CROSS JOIN LATERAL (${heldSegments('memory.source_artifact_id')}) held
         WHERE memory.artifact_id = a.artifact_id),
        -- Move 215: a memory made from a record with no segments of its own
        -- reads the audience that record's import was given, exactly as
        -- the record does below, so a note from a private vault gives a
        -- memory its importer can read and nobody else can.
        (SELECT jsonb_agg(audience.segment_id ORDER BY audience.segment_id)
         FROM canon.memory_record memory
         JOIN canon.artifact source ON source.artifact_id = memory.source_artifact_id
         JOIN canon.source_audience audience
           ON audience.connection_id = source.connection_id AND audience.replaced_seq IS NULL
         WHERE memory.artifact_id = a.artifact_id),
        (SELECT jsonb_agg(held.segment_id ORDER BY held.segment_id)
         FROM (${heldSegments('a.artifact_id')}) held),
        (SELECT jsonb_build_array(source.connection_id)
         FROM canon.memory_record memory
         JOIN canon.artifact source ON source.artifact_id = memory.source_artifact_id
         WHERE memory.artifact_id = a.artifact_id),
        jsonb_build_array(a.connection_id)
      ) ELSE COALESCE(
        (SELECT jsonb_agg(binding.segment_id ORDER BY binding.segment_id)
         FROM canon.artifact_access_segment binding
         WHERE binding.artifact_id = a.artifact_id AND binding.replaced_seq IS NULL),
        -- Move 198: an artifact with no segments of its own reads the
        -- audience its import was given.
        (SELECT jsonb_agg(audience.segment_id ORDER BY audience.segment_id)
         FROM canon.source_audience audience
         WHERE audience.connection_id = a.connection_id AND audience.replaced_seq IS NULL),
        jsonb_build_array(a.connection_id)
      ) END AS scope_identifiers,
      '["search", "get", "history", "explain"]'::jsonb AS allowed_actions,
      false AS dedicated_access_required, '[]'::jsonb AS combination_groups, e.policy_version
    FROM ${artifacts} a
    CROSS JOIN ${rowOfArtifactSql('canon.document_version', 'a.artifact_id')} d
    JOIN canon.source_connection s ON s.connection_id = a.connection_id
    CROSS JOIN ${rowOfArtifactSql('canon.policy_exposure', 'a.artifact_id')} e
    LEFT JOIN ${rowOfArtifactSql('canon.artifact_label', 'a.artifact_id')} label ON true
    WHERE ${eligibleSql}`;
}

// The session actors that heldSegments reads for the rows of $1: the actor of
// each session whose message is in $1 or is the source of a memory in $1.
const SESSION_ACTORS_SQL = `SELECT DISTINCT session.actor_principal
    FROM canon.session_message message
    JOIN canon.agent_session session ON session.session_id = message.session_id
   WHERE message.tenant_id = current_setting('app.tenant_id', true)
     AND (message.artifact_id = ANY($1::text[]) OR message.artifact_id IN (
       SELECT memory.source_artifact_id FROM canon.memory_record memory
        WHERE memory.artifact_id = ANY($1::text[])
          AND memory.tenant_id = current_setting('app.tenant_id', true)))`;

// The session audience (sessionAudience) of the rows of `ids`, as the JSON
// parameter of projectedRowsSql.
export async function closureAudience(transaction: DatabaseClient, ids: readonly string[]): Promise<string> {
  const actors = await transaction.query<{ actor_principal: string }>(SESSION_ACTORS_SQL, [[...ids]]);
  return JSON.stringify(sessionAudience(actors.rows.map((row) => row.actor_principal)));
}

// The artifacts whose search rows one statement writes. A row costs its text
// index, about 0.6 ms on a calm machine and 3 ms on a busy one, so one
// statement for a whole import or a whole store grew past the request bound
// (issue #1368).
const SEARCH_ROWS_PER_STATEMENT = 500;

async function insertSearchRows(
  transaction: DatabaseTransaction, generationId: string, audience: string, ids: readonly string[],
): Promise<void> {
  for (let start = 0; start < ids.length; start += SEARCH_ROWS_PER_STATEMENT) {
    await transaction.query(
      `INSERT INTO derived.search_document(${SEARCH_DOCUMENT_COLUMNS})
      ${projectedRowsSql({ restrictTo: '$3' })}`,
      [generationId, audience, ids.slice(start, start + SEARCH_ROWS_PER_STATEMENT)],
    );
  }
}

// The search rows of `ids` in one generation, replaced by the rows that the
// full build writes for them now, and the four checks of the validation over
// those artifacts (design W.1 steps 7 to 9). The update of a write runs it on
// the active generation (slice W4a), and the activation of a rebuild on its
// build (slice W9), so both write the rows of the full build by
// construction. The full build inserts the missing exposure of every
// artifact; this inserts those of `ids`, and nothing updates one. The caller
// holds the tenant ledger lock and keeps nothing when the validation fails.
export async function replaceSearchRows(
  transaction: DatabaseTransaction,
  generationId: string,
  ids: readonly string[],
): Promise<{ readonly validation: ProjectionValidation }> {
  await transaction.query(
    `INSERT INTO canon.policy_exposure(artifact_id, policy_version)
     SELECT artifact_id, 1 FROM canon.artifact
      WHERE artifact_id = ANY($1::text[]) AND tenant_id = current_setting('app.tenant_id', true)
     ON CONFLICT (artifact_id) DO NOTHING`,
    [[...ids]],
  );
  const audience = await closureAudience(transaction, ids);
  await transaction.query(
    'DELETE FROM derived.search_document WHERE generation_id = $1 AND artifact_id = ANY($2::text[])',
    [generationId, [...ids]],
  );
  await insertSearchRows(transaction, generationId, audience, ids);
  return { validation: await validateSearchProjection(transaction, generationId, ids) };
}

// Builds one inactive generation from the canonical rows and validates it.
// A valid build is marked validated; only the activation makes it active.
async function buildGeneration(transaction: DatabaseTransaction, now: string, limits: ClosureLimits): Promise<BuiltGeneration> {
  const count = await transaction.query<{ count: number | bigint }>(ELIGIBLE_DOCUMENT_COUNT_SQL);
  // The transaction names the build: two first writes of a tenant can build at
  // the same millisecond from the same head, and each needs its own row.
  const head = await transaction.query<{ seq: number | bigint; build: string }>(
    'SELECT COALESCE(max(seq), 0) AS seq, pg_current_xact_id()::text AS build FROM canon.event',
  );
  const builtFrom = BigInt(head.rows[0]?.seq ?? 0);
  const generationId = `gen_${sha256Hex(`akh:search-generation:v2:${now}:${builtFrom}:${head.rows[0]?.build}`).slice(0, 32)}`;
  await transaction.query(
    `INSERT INTO derived.projection_generation(
      generation_id, validated, active, built_from_seq, created_at
    ) VALUES ($1, false, false, $2, $3)`,
    [generationId, builtFrom, now],
  );
  await transaction.query(
    `INSERT INTO canon.policy_exposure(artifact_id, policy_version)
     SELECT artifact_id, 1 FROM canon.artifact
    ON CONFLICT (artifact_id) DO NOTHING`,
  );
  const sessionActors = await transaction.query<{ actor_principal: string }>(
    'SELECT DISTINCT actor_principal FROM canon.agent_session',
  );
  const audience = JSON.stringify(sessionAudience(sessionActors.rows.map((row) => row.actor_principal)));
  const artifacts = await transaction.query<{ artifact_id: string }>('SELECT artifact_id FROM canon.artifact ORDER BY artifact_id');
  await insertSearchRows(transaction, generationId, audience, artifacts.rows.map((row) => row.artifact_id));
  const whole = await validateSearchProjection(transaction, generationId);
  let validation = whole;
  let pending: readonly string[] = [];
  // Slice W9. On a server store each statement of this transaction reads the
  // rows committed when it starts, so a write that commits between the copy
  // and the validation makes the build not valid: a new memory is eligible
  // and has no row. Every row that such a write changed belongs to the
  // closure of an event after the head that this build read. When the rows
  // outside that closure are valid, the build is kept with that closure
  // pending, and the activation replaces and validates those rows under the
  // ledger lock before it activates the build. A violation outside it keeps
  // the build not valid. Under the ledger lock no event comes after the head,
  // so a build there is valid as a whole or not at all.
  if (!whole.valid) {
    const later = await laterClosure(transaction, builtFrom, limits);
    if (later.kind === 'closure' && later.artifactIds.length > 0) {
      const rest = await validateSearchProjection(transaction, generationId, { except: later.artifactIds });
      if (rest.valid) {
        validation = rest;
        pending = later.artifactIds;
      }
    }
  }
  if (validation.valid) {
    await transaction.query(
      'UPDATE derived.projection_generation SET validated = true WHERE generation_id = $1',
      [generationId],
    );
  }
  return {
    generationId, builtFrom, documents: Number(count.rows[0]?.count ?? 0), validation, pending,
  };
}
