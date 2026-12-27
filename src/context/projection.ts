import { sha256Hex } from '../knowledge/artifact-identity.ts';
import type { DatabaseClient, DatabaseTransaction } from '../storage/database.ts';
import {
  contextRows, FAMILY_EDGE_TYPES, type AliasRow, type CollectionRow, type FamilyEdge, type MembershipRow, type NodeRow,
  type ProjectedArtifact,
} from './rows.ts';

export type ContextProjectionValidation = {
  readonly valid: boolean;
  readonly generationId: string;
  readonly artifactNodes: number;
  readonly projectedArtifacts: number;
  readonly violations: readonly string[];
};

// Rows per statement: one statement per chunk keeps the round trips of a
// rebuild near constant as the store grows (Move 200), and the chunk keeps
// one parameter bounded.
const INSERT_CHUNK = 1_000;

// The family edge types as an SQL list, from the one vocabulary of ./rows.ts.
export const FAMILY_EDGE_TYPES_SQL = FAMILY_EDGE_TYPES.map((type) => `'${type}'`).join(', ');

export async function insertNodes(transaction: DatabaseTransaction, generationId: string, rows: readonly NodeRow[]): Promise<void> {
  for (let start = 0; start < rows.length; start += INSERT_CHUNK) {
    await transaction.query(
      `INSERT INTO derived.context_node(
        generation_id, node_id, node_kind, artifact_id, policy_fingerprint, contribution_closure_hash
      )
      SELECT $1, r.node_id, r.node_kind, r.artifact_id, r.policy_fingerprint, r.closure_hash
        FROM jsonb_to_recordset($2::jsonb) AS r(
          node_id text, node_kind text, artifact_id text, policy_fingerprint text, closure_hash text
        )
      ON CONFLICT DO NOTHING`,
      [generationId, JSON.stringify(rows.slice(start, start + INSERT_CHUNK))],
    );
  }
}

export async function insertAliases(transaction: DatabaseTransaction, generationId: string, rows: readonly AliasRow[]): Promise<void> {
  for (let start = 0; start < rows.length; start += INSERT_CHUNK) {
    await transaction.query(
      `INSERT INTO derived.context_alias(generation_id, uri, parent_uri, segment, node_id, alias_kind)
      SELECT $1, r.uri, r.parent_uri, r.segment, r.node_id, r.alias_kind
        FROM jsonb_to_recordset($2::jsonb) AS r(
          uri text, parent_uri text, segment text, node_id text, alias_kind text
        )
      ON CONFLICT DO NOTHING`,
      [generationId, JSON.stringify(rows.slice(start, start + INSERT_CHUNK))],
    );
  }
}

export async function validateContextProjection(
  database: DatabaseClient,
  generationId: string,
): Promise<ContextProjectionValidation> {
  const generation = await database.query<{ search_generation_id: string }>(
    'SELECT search_generation_id FROM derived.context_generation WHERE generation_id = $1', [generationId],
  );
  if (generation.rows.length === 0) {
    return { valid: false, generationId, artifactNodes: 0, projectedArtifacts: 0, violations: ['generation_absent'] };
  }
  const counts = await database.query<{ artifact_nodes: number | bigint; projected_artifacts: number | bigint }>(
    `SELECT
       (SELECT count(*) FROM derived.context_node WHERE generation_id = $1 AND artifact_id IS NOT NULL) AS artifact_nodes,
       (SELECT count(*) FROM derived.search_document WHERE generation_id = $2) AS projected_artifacts`,
    [generationId, generation.rows[0]!.search_generation_id],
  );
  // The node ids of the generation are read once, as one hashed set. A join
  // planned from statistics estimated one row for a new generation and took
  // a nested loop over its aliases: 48 s at 20,000 elements, above the 30 s
  // function timeout (slice W4a, 2026-10-04). node_id is NOT NULL in both
  // tables, so NOT IN keeps the meaning of the anti-join.
  const broken = await database.query<{ count: number | bigint }>(
    `SELECT count(*) AS count FROM derived.context_alias a
     WHERE a.generation_id = $1
       AND a.node_id NOT IN (SELECT n.node_id FROM derived.context_node n WHERE n.generation_id = $1)`, [generationId],
  );
  const artifactNodes = Number(counts.rows[0]?.artifact_nodes ?? 0);
  const projectedArtifacts = Number(counts.rows[0]?.projected_artifacts ?? 0);
  const violations: string[] = [];
  if (artifactNodes !== projectedArtifacts) violations.push('artifact_count_mismatch');
  if (Number(broken.rows[0]?.count ?? 0) > 0) violations.push('alias_target_missing');
  return { valid: violations.length === 0, generationId, artifactNodes, projectedArtifacts, violations };
}

// An inactive search generation that was never active is the build of a
// rebuild. One younger than this can still reach its activation, so the
// prune leaves it; an older one belongs to a rebuild that ended before.
const ABANDONED_BUILD_AGE_MS = 15 * 60_000;

// A reader reads the active generation once and uses that id for the rest
// of its request: a search checks the provenance edges of each result, and a
// listing checks the descendants of each child. A retired generation stays
// this long, twice the 30 s function timeout, so a request that read it
// before its retirement ends before it goes.
const RETIRED_GENERATION_GRACE_MS = 60_000;

// Slice S1 (2026-10-02). A rebuild kept every earlier generation, a full copy
// of the tenant's projection on each write (about 7 KB an element), and
// nothing deleted one. Once the new context generation is active, its
// transaction deletes each inactive generation of the tenant that retired
// more than the grace before: each such context generation with its aliases
// and nodes, and each such search generation with its documents and standing
// packs. A context build runs in one transaction under the table lock, so an
// inactive context generation is never a build in progress. A search
// generation that was never active goes when it is an abandoned build. A
// search generation stays while a context generation that stays names it:
// the active one, when a context rebuild failed after its search activation,
// or one in its grace, which the foreign key from context_generation
// requires. The row lock skips a build that its activation holds; a build
// deleted before is built again under the ledger lock. These are derived
// rows that canonical data rebuilds, so no event records the deletion. The
// documents go first, the order an erasure takes, so the two wait on the
// same row before either takes another. The second statement deletes
// children and parents together; each foreign key between them is NO
// ACTION, which is checked at the end of the statement.
async function pruneInactiveGenerations(transaction: DatabaseTransaction, now: string): Promise<void> {
  const retiredBefore = new Date(Date.parse(now) - RETIRED_GENERATION_GRACE_MS).toISOString();
  const abandonedBefore = new Date(Date.parse(now) - ABANDONED_BUILD_AGE_MS).toISOString();
  const search = await transaction.query<{ generation_id: string }>(
    `WITH search AS (
       SELECT search.generation_id FROM derived.projection_generation search
        WHERE NOT search.active AND search.tenant_id = current_setting('app.tenant_id', true)
          AND (search.retired_at < $1::timestamptz
            OR (search.retired_at IS NULL AND search.created_at < $2::timestamptz))
          AND NOT EXISTS (
            SELECT 1 FROM derived.context_generation context
             WHERE context.search_generation_id = search.generation_id
               AND (context.active OR COALESCE(context.retired_at, context.created_at) >= $1::timestamptz))
        FOR UPDATE OF search SKIP LOCKED
     ), documents AS (
       DELETE FROM derived.search_document document USING search
        WHERE document.generation_id = search.generation_id
     )
     SELECT generation_id FROM search`,
    [retiredBefore, abandonedBefore],
  );
  await transaction.query(
    `WITH retired AS (
       SELECT generation_id FROM derived.context_generation
        WHERE NOT active AND tenant_id = current_setting('app.tenant_id', true)
          AND COALESCE(retired_at, created_at) < $2::timestamptz
     ), aliases AS (
       DELETE FROM derived.context_alias alias USING retired WHERE alias.generation_id = retired.generation_id
     ), nodes AS (
       DELETE FROM derived.context_node node USING retired WHERE node.generation_id = retired.generation_id
     ), contexts AS (
       DELETE FROM derived.context_generation context USING retired WHERE context.generation_id = retired.generation_id
     ), packs AS (
       DELETE FROM derived.standing_context_pack pack
        WHERE pack.tenant_id = current_setting('app.tenant_id', true)
          AND NOT EXISTS (
            SELECT 1 FROM derived.projection_generation generation
             WHERE generation.active AND generation.generation_id = pack.generation_id)
     )
     DELETE FROM derived.projection_generation WHERE generation_id = ANY($1::text[])`,
    [search.rows.map((row) => row.generation_id), retiredBefore],
  );
}

export type ContextInputs = {
  readonly artifacts: readonly ProjectedArtifact[];
  readonly collections: readonly CollectionRow[];
  readonly memberships: readonly MembershipRow[];
  readonly edges: readonly FamilyEdge[];
};

// The inputs of a full context generation over one search generation: its
// projected artifacts, the non-archived collections, the current
// memberships of projected artifacts in them, and the family edges between
// artifacts. The full build reads them here; the test of the update of some
// artifacts (slice W4b) compares an updated generation with the rows that
// contextRows makes of them.
export async function fullContextInputs(database: DatabaseClient, searchGenerationId: string): Promise<ContextInputs> {
  const artifacts = await database.query<ProjectedArtifact>(
    `SELECT d.artifact_id, a.connection_id, s.source_type, d.knowledge_field, d.required_clearance,
      d.scope_identifiers, d.allowed_actions, d.dedicated_access_required, d.combination_groups, d.policy_version
     FROM derived.search_document d
     JOIN canon.artifact a ON a.artifact_id = d.artifact_id
     JOIN canon.source_connection s ON s.connection_id = a.connection_id
     WHERE d.generation_id = $1 ORDER BY d.artifact_id`, [searchGenerationId],
  );
  const collections = await database.query<CollectionRow>(
    `SELECT collection_id, parent_collection_id FROM canon.collection
      WHERE archived_seq IS NULL ORDER BY collection_id`,
  );
  const memberships = await database.query<MembershipRow>(
    `SELECT m.collection_id, m.artifact_id FROM canon.collection_membership m
     JOIN derived.search_document d ON d.artifact_id = m.artifact_id AND d.generation_id = $1
     JOIN canon.collection c ON c.collection_id = m.collection_id AND c.archived_seq IS NULL
     WHERE m.removed_seq IS NULL ORDER BY m.collection_id, m.artifact_id`, [searchGenerationId],
  );
  // A family above its member limit depends on the order of the edges. The
  // read and familyRows both use the order (from_id, to_id, edge_type), so
  // a build and an update that reads one component give the same family.
  const edges = await database.query<FamilyEdge>(
    `SELECT from_id, to_id, edge_type FROM canon.provenance_edge
     WHERE from_kind = 'artifact' AND to_kind = 'artifact'
       AND edge_type IN (${FAMILY_EDGE_TYPES_SQL})
     ORDER BY from_id, to_id, edge_type`,
  );
  return { artifacts: artifacts.rows, collections: collections.rows, memberships: memberships.rows, edges: edges.rows };
}

export async function activeContextGenerationId(database: DatabaseClient): Promise<string | null> {
  const result = await database.query<{ generation_id: string }>(
    'SELECT generation_id FROM derived.context_generation WHERE active AND validated',
  );
  return result.rows[0]?.generation_id ?? null;
}

// How often the build reads the active search generation again when an
// activation came first. Each miss needs one more activation meanwhile.
const ACTIVE_SEARCH_READS = 10;

export async function rebuildContextProjection(input: {
  readonly database: { transaction<T>(callback: (transaction: DatabaseTransaction) => Promise<T>): Promise<T> };
  readonly now: string;
  readonly reuseActive?: boolean;
}): Promise<ContextProjectionValidation> {
  return input.database.transaction(async (transaction) => {
    // This mode conflicts with the ROW EXCLUSIVE lock that an update of some
    // artifacts takes before it reads the active generations (slice W4b), so
    // a build and an update of the context never run at one time: the build
    // reads the documents after the update commits, or the update reads the
    // generation that the build activated. The lock spans every tenant.
    await transaction.exec('LOCK TABLE derived.context_generation IN EXCLUSIVE MODE');
    // The applied sequence names the content of the search generation: an
    // update of some artifacts keeps the generation id and moves the
    // sequence (slice W4a), so two context builds at one time over two
    // contents get two ids, and the one built before an update is never
    // taken again for the one after it.
    // The share lock holds that content until this transaction ends. Under
    // READ COMMITTED each statement reads a new snapshot, so an update that
    // committed between the read of the documents and the validation count
    // failed the build (artifact_count_mismatch). An update moves the
    // applied sequence on this row before it commits, so it waits here; an
    // update that holds the row already is committed before this read
    // returns. The table lock above excludes an update since slice W4b; the
    // row lock also holds a full rebuild's activation, which waits on it.
    // A read that waits for an activation finds no row when the activation
    // commits: the row it waited for is no longer active, and the snapshot of
    // that statement is older than the new one. The next read sees the new one.
    const activeSearch = () => transaction.query<{ generation_id: string; built_from_seq: number | bigint | string }>(
      'SELECT generation_id, built_from_seq FROM derived.projection_generation WHERE active AND validated FOR SHARE',
    );
    let search = await activeSearch();
    for (let again = 0; again < ACTIVE_SEARCH_READS && search.rows.length === 0; again += 1) search = await activeSearch();
    const searchGenerationId = search.rows[0]?.generation_id;
    if (searchGenerationId === undefined) throw new Error('Mana has no active search projection.');
    const appliedSeq = BigInt(search.rows[0]?.built_from_seq ?? 0);
    if (input.reuseActive === true) {
      const active = await transaction.query<{ generation_id: string }>(
        `SELECT generation_id FROM derived.context_generation
         WHERE active AND validated AND search_generation_id = $1`, [searchGenerationId],
      );
      const activeGenerationId = active.rows[0]?.generation_id;
      if (activeGenerationId !== undefined) {
        return validateContextProjection(transaction, activeGenerationId);
      }
    }
    const generationId = `cgen_${sha256Hex(`akh:context-generation:v2:${searchGenerationId}:${appliedSeq}:${input.now}`).slice(0, 32)}`;
    const existing = await transaction.query<{ generation_id: string }>(
      'SELECT generation_id FROM derived.context_generation WHERE generation_id = $1 AND validated', [generationId],
    );
    if (existing.rows.length > 0) {
      await transaction.query(`UPDATE derived.context_generation SET active = false, retired_at = $1 WHERE active AND tenant_id = current_setting('app.tenant_id', true)`, [input.now]);
      await transaction.query('UPDATE derived.context_generation SET active = true, retired_at = NULL WHERE generation_id = $1', [generationId]);
      await pruneInactiveGenerations(transaction, input.now);
      return validateContextProjection(transaction, generationId);
    }
    await transaction.query(
      `INSERT INTO derived.context_generation(generation_id, search_generation_id, validated, active, created_at)
       VALUES ($1, $2, false, false, $3)`, [generationId, searchGenerationId, input.now],
    );
    // Move 200: the rows are computed here and written as sets. The loop
    // this replaces issued one statement per row, about 6 073 round trips on
    // a store of 2 000 documents whatever had changed. The rows come from
    // the pure builders of ./rows.ts (slice W1).
    const rows = contextRows(await fullContextInputs(transaction, searchGenerationId));
    await insertNodes(transaction, generationId, rows.nodes);
    await insertAliases(transaction, generationId, rows.aliases);
    const validation = await validateContextProjection(transaction, generationId);
    if (!validation.valid) throw new Error(`The context projection is not valid (${validation.violations.join(', ')}).`);
    await transaction.query('UPDATE derived.context_generation SET validated = true WHERE generation_id = $1', [generationId]);
    await transaction.query(`UPDATE derived.context_generation SET active = false, retired_at = $1 WHERE active AND tenant_id = current_setting('app.tenant_id', true)`, [input.now]);
    await transaction.query('UPDATE derived.context_generation SET active = true, retired_at = NULL WHERE generation_id = $1', [generationId]);
    await pruneInactiveGenerations(transaction, input.now);
    return validation;
  });
}
