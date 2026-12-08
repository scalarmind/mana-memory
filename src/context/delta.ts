// The update of some artifacts in the active context generation (slice W4b,
// 2026-10-04, design W.4). The search update of a write (slice W4a) replaces
// the search rows of the artifacts that its events name, in place. In the
// same transaction this module replaces the context rows that read those
// search rows: the node and the leaves of each named artifact, the
// directories of their connections and source types, the directories of a
// new collection, and each family of a connected component that holds a
// named artifact. Past the family bound the update leaves out the families
// of the component and removes each family link of a named artifact, so the
// generation lists fewer family members until the caller rebuilds it, never
// more. The rows come from the pure builders of ./rows.ts, which
// the full build calls over everything, so the update and the build write
// the same rows by construction. The caller holds the tenant ledger lock and
// the ROW EXCLUSIVE lock on derived.context_generation, and it has written
// the search rows of `artifactIds` before this runs.
import type { DatabaseTransaction } from '../storage/database.ts';
import { FAMILY_EDGE_TYPES_SQL, insertAliases, insertNodes } from './projection.ts';
import {
  artifactNodeId, artifactRows, collectionRows, collectionUris, familyDirectoryUri, familyRows, membershipRows,
  mergeContextRows, structuralRows, type CollectionRow, type ContextRows, type FamilyEdge, type MembershipRow,
  type ProjectedArtifact,
} from './rows.ts';

export type ContextDeltaInput = {
  readonly contextGenerationId: string;
  readonly searchGenerationId: string;
  // The closure of the search update: every artifact whose search row it
  // replaced, projected or not after it.
  readonly artifactIds: readonly string[];
  // The collections that the events created.
  readonly collectionIds: readonly string[];
  // The families of a connected component above this many artifacts are not
  // written: each member's family lists up to FAMILY_LIMIT members, so this
  // bound also bounds the aliases that the update writes.
  readonly familyLimit: number;
};

export type ContextDeltaOutcome = {
  // `family_bound`: a family component passed its bound. Every other row of
  // the named artifacts is written, their family directories and their leaves
  // in other families are removed, and no family of the component is
  // written. The caller rebuilds the context generation after its commit.
  readonly outcome: 'applied' | 'family_bound';
  // The artifacts of the family components that the update read again.
  readonly component: number;
  readonly nodes: number;
  readonly aliases: number;
  // One artifact node for each projected document of `artifactIds`.
  readonly artifactNodes: number;
  readonly projectedArtifacts: number;
};

type NamedRow = ProjectedArtifact & {
  readonly projected: boolean;
  readonly collection_ids: readonly string[] | null;
};

// Each named artifact with its connection and source type, and, when the
// search generation projects it, its projected policy columns and its
// current memberships in non-archived collections. The columns and the
// conditions are those of fullContextInputs in ./projection.ts.
const NAMED_SQL = `SELECT a.artifact_id, a.connection_id, s.source_type, d.artifact_id IS NOT NULL AS projected,
    d.knowledge_field, d.required_clearance, d.scope_identifiers, d.allowed_actions, d.dedicated_access_required,
    d.combination_groups, d.policy_version,
    CASE WHEN d.artifact_id IS NOT NULL THEN (
      SELECT jsonb_agg(m.collection_id ORDER BY m.collection_id) FROM canon.collection_membership m
        JOIN canon.collection c ON c.collection_id = m.collection_id AND c.archived_seq IS NULL
       WHERE m.artifact_id = a.artifact_id AND m.removed_seq IS NULL
         AND m.tenant_id = current_setting('app.tenant_id', true)) END AS collection_ids
   FROM canon.artifact a
   JOIN canon.source_connection s ON s.connection_id = a.connection_id
   LEFT JOIN derived.search_document d ON d.generation_id = $1 AND d.artifact_id = a.artifact_id
  WHERE a.artifact_id = ANY($2::text[]) AND a.tenant_id = current_setting('app.tenant_id', true)
  ORDER BY a.artifact_id`;

const COLLECTIONS_SQL = `SELECT collection_id, parent_collection_id FROM canon.collection
  WHERE archived_seq IS NULL AND tenant_id = current_setting('app.tenant_id', true) ORDER BY collection_id`;

// For each connection in $2, whether the search generation $1 projects an
// artifact of it, and one of its source type. Read only for a connection
// whose named artifacts are all unprojected, so a write that adds a row
// pays nothing here.
const STRUCTURE_SQL = `SELECT c.connection_id, c.source_type,
    EXISTS (
      SELECT 1 FROM canon.artifact a
        JOIN derived.search_document d ON d.generation_id = $1 AND d.artifact_id = a.artifact_id
       WHERE a.tenant_id = c.tenant_id AND a.connection_id = c.connection_id) AS connection_held,
    EXISTS (
      SELECT 1 FROM canon.source_connection other
        JOIN canon.artifact a ON a.tenant_id = other.tenant_id AND a.connection_id = other.connection_id
        JOIN derived.search_document d ON d.generation_id = $1 AND d.artifact_id = a.artifact_id
       WHERE other.tenant_id = c.tenant_id AND other.source_type = c.source_type) AS type_held
   FROM canon.source_connection c
  WHERE c.connection_id = ANY($2::text[]) AND c.tenant_id = current_setting('app.tenant_id', true)`;

// The family component of the named artifacts $2, design W.4 step 4: from
// each named artifact, over the family edges in both directions, to each
// artifact that the search generation $1 projects after the search update.
// A named artifact that is no longer projected still joins its neighbours,
// so the component holds the earlier and the later family of each named
// artifact. The LIMIT $3 stops the walk one row past the bound. For each
// artifact of the component the statement returns whether it is projected
// and its family edges to other artifacts, in the order of the full build.
// Each step reads one edge index for each direction (the primary key from
// the source, provenance_edge_target of migration 058 to the target), and
// each projection check is a lateral read of one row by artifact. A plain
// EXISTS let the planner hash the whole generation once instead: 5.4 ms of
// the 8 ms of this statement for a memory write at 20,000 elements (slice
// W4b), whatever the size of the component.
const COMPONENT_SQL = `WITH RECURSIVE reach(artifact_id) AS (
    SELECT named.artifact_id FROM unnest($2::text[]) AS named(artifact_id)
    UNION
    SELECT next.artifact_id
      FROM reach
      CROSS JOIN LATERAL (
        SELECT edge.to_id AS artifact_id FROM canon.provenance_edge edge
         WHERE edge.from_kind = 'artifact' AND edge.from_id = reach.artifact_id AND edge.to_kind = 'artifact'
           AND edge.edge_type IN (${FAMILY_EDGE_TYPES_SQL})
           AND edge.tenant_id = current_setting('app.tenant_id', true)
        UNION ALL
        SELECT edge.from_id AS artifact_id FROM canon.provenance_edge edge
         WHERE edge.to_kind = 'artifact' AND edge.to_id = reach.artifact_id AND edge.from_kind = 'artifact'
           AND edge.edge_type IN (${FAMILY_EDGE_TYPES_SQL})
           AND edge.tenant_id = current_setting('app.tenant_id', true)
      ) next
      CROSS JOIN LATERAL (
        SELECT 1 FROM derived.search_document document
         WHERE document.generation_id = $1 AND document.artifact_id = next.artifact_id LIMIT 1
      ) projected
  ), component AS MATERIALIZED (
    SELECT artifact_id FROM reach LIMIT $3
  )
  SELECT component.artifact_id, projected.held IS NOT NULL AS projected,
    COALESCE((
      SELECT jsonb_agg(jsonb_build_array(edge.to_id, edge.edge_type) ORDER BY edge.to_id, edge.edge_type)
        FROM canon.provenance_edge edge
       WHERE edge.from_kind = 'artifact' AND edge.from_id = component.artifact_id AND edge.to_kind = 'artifact'
         AND edge.edge_type IN (${FAMILY_EDGE_TYPES_SQL})
         AND edge.tenant_id = current_setting('app.tenant_id', true)), '[]'::jsonb) AS edges
    FROM component
    LEFT JOIN LATERAL (
      SELECT true AS held FROM derived.search_document document
       WHERE document.generation_id = $1 AND document.artifact_id = component.artifact_id LIMIT 1
    ) projected ON true`;

// Every alias of the nodes $2 (the resource, collection and family leaves of
// a named artifact, its family directory, and a structural directory that
// goes), every family directory $3 and its leaves, and then the nodes $2.
// The foreign key from an alias to its node is NO ACTION, which is checked
// at the end of the statement, after both deletions.
const DELETE_SQL = `WITH aliases AS (
    DELETE FROM derived.context_alias
     WHERE generation_id = $1
       AND (node_id = ANY($2::text[]) OR uri = ANY($3::text[]) OR parent_uri = ANY($3::text[]))
  )
  DELETE FROM derived.context_node WHERE generation_id = $1 AND node_id = ANY($2::text[])`;

// The restricted validation, design W.1 step 10: one artifact node for each
// projected document of the named artifacts.
const VALIDATION_SQL = `SELECT
    (SELECT count(*) FROM derived.context_node
      WHERE generation_id = $1 AND artifact_id = ANY($3::text[])) AS artifact_nodes,
    (SELECT count(*) FROM derived.search_document
      WHERE generation_id = $2 AND artifact_id = ANY($3::text[])) AS projected_artifacts`;

type ComponentRow = {
  readonly artifact_id: string;
  readonly projected: boolean;
  readonly edges: readonly (readonly [string, string])[];
};

type Structure = { readonly connection_id: string; readonly source_type: string };

// The structural rows that stay and the nodes that go. A connection keeps
// its directory pair, and a source type its directory, exactly when the
// search generation projects one of its artifacts. `held` lists the
// connections that a projected named artifact already holds; `checked` holds
// the answer of STRUCTURE_SQL for the others.
function structure(input: {
  readonly connections: readonly Structure[];
  readonly held: ReadonlySet<string>;
  readonly checked: ReadonlyMap<string, { readonly connectionHeld: boolean; readonly typeHeld: boolean }>;
}): { readonly rows: ContextRows; readonly goneNodes: readonly string[] } {
  const kept: Structure[] = [];
  const keptTypes = new Set<string>();
  const gone: Structure[] = [];
  for (const connection of input.connections) {
    const answer = input.checked.get(connection.connection_id);
    if (input.held.has(connection.connection_id) || answer?.connectionHeld === true) {
      kept.push(connection);
      keptTypes.add(connection.source_type);
    } else {
      gone.push(connection);
    }
  }
  const goneNodes: string[] = [];
  for (const connection of gone) {
    const typeHeld = keptTypes.has(connection.source_type)
      || input.checked.get(connection.connection_id)?.typeHeld === true;
    for (const node of structuralRows([connection]).nodes) {
      if (node.node_kind === 'source_connection' || (node.node_kind === 'source_type' && !typeHeld)) {
        goneNodes.push(node.node_id);
      }
    }
  }
  return { rows: structuralRows(kept), goneNodes };
}

export async function applyContextDelta(
  transaction: DatabaseTransaction,
  input: ContextDeltaInput,
): Promise<ContextDeltaOutcome> {
  const named = input.artifactIds.length === 0 ? [] : (await transaction.query<NamedRow>(
    NAMED_SQL, [input.searchGenerationId, input.artifactIds],
  )).rows;
  const projected = named.filter((row) => row.projected);
  const memberships: MembershipRow[] = projected.flatMap((row) => (row.collection_ids ?? [])
    .map((collectionId) => ({ collection_id: collectionId, artifact_id: row.artifact_id })));
  // The URIs of the collections come from the whole hierarchy, a small set,
  // and only a membership or a new collection needs them.
  const collections = memberships.length === 0 && input.collectionIds.length === 0 ? [] : (
    await transaction.query<CollectionRow>(COLLECTIONS_SQL)
  ).rows;
  const uris = collectionUris(collections);
  const created = collections.filter((collection) => input.collectionIds.includes(collection.collection_id));

  const connections = [...new Map(named.map((row) => [row.connection_id, {
    connection_id: row.connection_id, source_type: row.source_type,
  }])).values()];
  const held = new Set(projected.map((row) => row.connection_id));
  const unheld = connections.filter((connection) => !held.has(connection.connection_id));
  const checked = new Map((unheld.length === 0 ? [] : (await transaction.query<{
    connection_id: string; connection_held: boolean; type_held: boolean;
  }>(STRUCTURE_SQL, [input.searchGenerationId, unheld.map((connection) => connection.connection_id)])).rows)
    .map((row) => [row.connection_id, { connectionHeld: row.connection_held, typeHeld: row.type_held }]));
  const structural = structure({ connections, held, checked });

  const component = input.artifactIds.length === 0 ? [] : (await transaction.query<ComponentRow>(
    COMPONENT_SQL, [input.searchGenerationId, input.artifactIds, input.familyLimit + 1],
  )).rows;
  const bound = component.length > input.familyLimit;
  const edges: FamilyEdge[] = bound ? [] : component.flatMap((row) => row.edges.map(([toId, edgeType]) => ({
    from_id: row.artifact_id, to_id: toId, edge_type: edgeType,
  })));
  const families = bound
    ? { nodes: [], aliases: [] }
    : familyRows(component.filter((row) => row.projected).map((row) => row.artifact_id), edges);

  // The deletion of a named node also removes its leaves in other families.
  const goneNodes = [...input.artifactIds.map(artifactNodeId), ...structural.goneNodes];
  const familyDirectories = (bound ? input.artifactIds : component.map((row) => row.artifact_id)).map(familyDirectoryUri);
  if (goneNodes.length > 0 || familyDirectories.length > 0) {
    await transaction.query(DELETE_SQL, [input.contextGenerationId, goneNodes, familyDirectories]);
  }
  // The rows of the full build for these artifacts, in its order; a row that
  // the generation already holds, such as a root or a directory of a held
  // connection, stays as it is.
  const rows = mergeContextRows([
    structural.rows,
    artifactRows(projected),
    collectionRows(created, uris),
    membershipRows(memberships, uris),
    families,
  ]);
  if (rows.nodes.length > 0) await insertNodes(transaction, input.contextGenerationId, rows.nodes);
  if (rows.aliases.length > 0) await insertAliases(transaction, input.contextGenerationId, rows.aliases);
  const counts = input.artifactIds.length === 0 ? { artifact_nodes: 0, projected_artifacts: 0 } : (
    await transaction.query<{ artifact_nodes: number | bigint; projected_artifacts: number | bigint }>(
      VALIDATION_SQL, [input.contextGenerationId, input.searchGenerationId, input.artifactIds],
    )).rows[0];
  return {
    outcome: bound ? 'family_bound' : 'applied', component: component.length,
    nodes: rows.nodes.length, aliases: rows.aliases.length,
    artifactNodes: Number(counts?.artifact_nodes ?? 0), projectedArtifacts: Number(counts?.projected_artifacts ?? 0),
  };
}
