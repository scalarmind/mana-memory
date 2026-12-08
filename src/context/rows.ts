import { sha256Hex } from '../knowledge/artifact-identity.ts';
import { joinContextUri } from './uri.ts';

// The rows of a context generation, computed from their inputs alone (slice
// W1, 2026-10-03). The full build calls these builders over every projected
// artifact; an incremental update calls them over the affected subsets, so
// the two give the same rows by construction. No builder reads a database,
// a clock, or a file.

export type ProjectedArtifact = {
  readonly artifact_id: string;
  readonly connection_id: string;
  readonly source_type: string;
  readonly knowledge_field: string;
  readonly required_clearance: string;
  readonly scope_identifiers: unknown;
  readonly allowed_actions: unknown;
  readonly dedicated_access_required: boolean;
  readonly combination_groups: unknown;
  readonly policy_version: number | bigint;
};

export type NodeRow = {
  readonly node_id: string; readonly node_kind: string; readonly artifact_id: string | null;
  readonly policy_fingerprint: string; readonly closure_hash: string;
};

export type AliasRow = {
  readonly uri: string; readonly parent_uri: string | null; readonly segment: string;
  readonly node_id: string; readonly alias_kind: 'directory' | 'leaf';
};

export type ContextRows = { readonly nodes: readonly NodeRow[]; readonly aliases: readonly AliasRow[] };

export type CollectionRow = { readonly collection_id: string; readonly parent_collection_id: string | null };

export type MembershipRow = { readonly collection_id: string; readonly artifact_id: string };

export type FamilyEdge = { readonly from_id: string; readonly to_id: string; readonly edge_type: string };

// A family holds at most this many members, its root included.
export const FAMILY_LIMIT = 100;

// The provenance edges between two artifacts that join them in one family.
export const FAMILY_EDGE_TYPES = ['quotes', 'reposts', 'replies_to', 'attached_to', 'captured_from'] as const;

function nodeId(key: string): string {
  return `ctx_${sha256Hex(`akh:context-node:v1:${key}`).slice(0, 40)}`;
}

// The node of one artifact. Its resource leaf, its collection leaves, its
// family directory and its leaves in other families all name this node.
export function artifactNodeId(artifactId: string): string {
  return nodeId(`artifact:${artifactId}`);
}

// The family directory of one artifact, which lists its family members.
export function familyDirectoryUri(artifactId: string): string {
  return joinContextUri('akh://families/', artifactId, true);
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    return `{${Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function policyFingerprint(artifact: ProjectedArtifact): string {
  return sha256Hex(stableJson({
    knowledgeField: artifact.knowledge_field,
    requiredClearance: artifact.required_clearance,
    scopeIdentifiers: artifact.scope_identifiers,
    allowedActions: artifact.allowed_actions,
    dedicatedAccessRequired: artifact.dedicated_access_required,
    combinationGroups: artifact.combination_groups,
    policyVersion: String(artifact.policy_version),
  }));
}

const OPEN_POLICY = sha256Hex('akh:context-policy:structural:v1');

function structuralNode(key: string, nodeKind: string): NodeRow {
  return {
    node_id: nodeId(key), node_kind: nodeKind, artifact_id: null, policy_fingerprint: OPEN_POLICY,
    closure_hash: sha256Hex(`akh:context-closure:v1:${key}`),
  };
}

// The first row for a key wins, which is what ON CONFLICT DO NOTHING gave the
// row-by-row insert that the set insert replaced (Move 200).
function firstByKey<T>(rows: readonly T[], key: (row: T) => string): readonly T[] {
  const held = new Map<string, T>();
  for (const row of rows) if (!held.has(key(row))) held.set(key(row), row);
  return [...held.values()];
}

const ROOTS = [
  { uri: 'akh://', parent: null, segment: 'akh', key: 'root' },
  { uri: 'akh://resources/', parent: 'akh://', segment: 'resources', key: 'resources' },
  { uri: 'akh://families/', parent: 'akh://', segment: 'families', key: 'families' },
  { uri: 'akh://collections/', parent: 'akh://', segment: 'collections', key: 'collections' },
] as const;

// The four roots, one directory for each source type of `artifacts`, and one
// directory pair for each of their connections.
export function structuralRows(
  artifacts: readonly Pick<ProjectedArtifact, 'connection_id' | 'source_type'>[],
): ContextRows {
  const nodes: NodeRow[] = [];
  const aliases: AliasRow[] = [];
  for (const root of ROOTS) {
    const node = structuralNode(root.key, 'root');
    nodes.push(node);
    aliases.push({ uri: root.uri, parent_uri: root.parent, segment: root.segment, node_id: node.node_id, alias_kind: 'directory' });
  }
  for (const sourceType of [...new Set(artifacts.map((item) => item.source_type))].sort()) {
    const node = structuralNode(`source:${sourceType}`, 'source_type');
    nodes.push(node);
    aliases.push({
      uri: joinContextUri('akh://resources/', sourceType, true), parent_uri: 'akh://resources/',
      segment: sourceType, node_id: node.node_id, alias_kind: 'directory',
    });
  }
  const connections = [...new Map(artifacts.map((item) => [item.connection_id, item])).values()]
    .sort((left, right) => left.connection_id.localeCompare(right.connection_id));
  for (const connection of connections) {
    const sourceUri = joinContextUri('akh://resources/', connection.source_type, true);
    const connectionUri = joinContextUri(sourceUri, connection.connection_id, true);
    const node = structuralNode(`connection:${connection.connection_id}`, 'source_connection');
    nodes.push(node);
    aliases.push({ uri: connectionUri, parent_uri: sourceUri, segment: connection.connection_id, node_id: node.node_id, alias_kind: 'directory' });
    aliases.push({
      uri: joinContextUri(connectionUri, 'artifacts', true), parent_uri: connectionUri,
      segment: 'artifacts', node_id: node.node_id, alias_kind: 'directory',
    });
  }
  return { nodes, aliases };
}

// One node and one resource leaf for each projected artifact.
export function artifactRows(artifacts: readonly ProjectedArtifact[]): ContextRows {
  const nodes: NodeRow[] = [];
  const aliases: AliasRow[] = [];
  for (const artifact of artifacts) {
    const fingerprint = policyFingerprint(artifact);
    const id = artifactNodeId(artifact.artifact_id);
    nodes.push({
      node_id: id, node_kind: 'artifact', artifact_id: artifact.artifact_id, policy_fingerprint: fingerprint,
      closure_hash: sha256Hex(`akh:context-closure:v1:${artifact.artifact_id}:${fingerprint}`),
    });
    const parent = `akh://resources/${artifact.source_type}/${artifact.connection_id}/artifacts/`;
    aliases.push({
      uri: joinContextUri(parent, artifact.artifact_id, false), parent_uri: parent,
      segment: artifact.artifact_id, node_id: id, alias_kind: 'leaf',
    });
  }
  return { nodes, aliases };
}

// The URI of each non-archived collection under its parent. A cycle or a
// parent outside `collections` throws, so no collection takes a partial path.
export function collectionUris(collections: readonly CollectionRow[]): ReadonlyMap<string, string> {
  const byId = new Map(collections.map((item) => [item.collection_id, item]));
  const uris = new Map<string, string>();
  const uriOf = (collectionId: string, visiting: Set<string>): string => {
    const held = uris.get(collectionId);
    if (held !== undefined) return held;
    if (visiting.has(collectionId)) throw new Error('The collection hierarchy contains a cycle.');
    const collection = byId.get(collectionId);
    if (collection === undefined) throw new Error('The collection hierarchy has a missing parent.');
    visiting.add(collectionId);
    const parent = collection.parent_collection_id === null
      ? 'akh://collections/' : uriOf(collection.parent_collection_id, visiting);
    visiting.delete(collectionId);
    const uri = joinContextUri(parent, collectionId, true);
    uris.set(collectionId, uri);
    return uri;
  };
  for (const collection of collections) uriOf(collection.collection_id, new Set());
  return uris;
}

function collectionUriOf(uris: ReadonlyMap<string, string>, collectionId: string): string {
  const uri = uris.get(collectionId);
  if (uri === undefined) throw new Error('The collection hierarchy has a missing parent.');
  return uri;
}

// One node and one directory pair for each non-archived collection.
export function collectionRows(collections: readonly CollectionRow[], uris: ReadonlyMap<string, string>): ContextRows {
  const nodes: NodeRow[] = [];
  const aliases: AliasRow[] = [];
  for (const collection of collections) {
    const uri = collectionUriOf(uris, collection.collection_id);
    const parentUri = collection.parent_collection_id === null
      ? 'akh://collections/' : collectionUriOf(uris, collection.parent_collection_id);
    const node = structuralNode(`collection:${collection.collection_id}`, 'collection');
    nodes.push(node);
    aliases.push({ uri, parent_uri: parentUri, segment: collection.collection_id, node_id: node.node_id, alias_kind: 'directory' });
    aliases.push({
      uri: joinContextUri(uri, 'artifacts', true), parent_uri: uri, segment: 'artifacts',
      node_id: node.node_id, alias_kind: 'directory',
    });
  }
  return { nodes, aliases };
}

// One collection leaf for each current membership of a projected artifact.
export function membershipRows(memberships: readonly MembershipRow[], uris: ReadonlyMap<string, string>): ContextRows {
  const aliases: AliasRow[] = [];
  for (const membership of memberships) {
    const parent = joinContextUri(collectionUriOf(uris, membership.collection_id), 'artifacts', true);
    aliases.push({
      uri: joinContextUri(parent, membership.artifact_id, false), parent_uri: parent,
      segment: membership.artifact_id, node_id: artifactNodeId(membership.artifact_id), alias_kind: 'leaf',
    });
  }
  return { nodes: [], aliases };
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

// The edges in one fixed order. A family stops at FAMILY_LIMIT members, so in
// a larger component the members depend on the order of the neighbours; the
// order makes the full build and an update of one component agree.
function orderedEdges(edges: readonly FamilyEdge[]): readonly FamilyEdge[] {
  return [...edges].sort((left, right) => compareText(left.from_id, right.from_id)
    || compareText(left.to_id, right.to_id) || compareText(left.edge_type, right.edge_type));
}

function connectedFamilies(artifactIds: readonly string[], edges: readonly FamilyEdge[]): Map<string, readonly string[]> {
  const adjacent = new Map<string, Set<string>>();
  for (const id of artifactIds) adjacent.set(id, new Set());
  for (const edge of orderedEdges(edges)) {
    const from = adjacent.get(edge.from_id);
    const to = adjacent.get(edge.to_id);
    if (from === undefined || to === undefined) continue;
    from.add(edge.to_id);
    to.add(edge.from_id);
  }
  const result = new Map<string, readonly string[]>();
  for (const root of artifactIds) {
    const found = new Set([root]);
    const queue = [root];
    // The check is on each member, not on each node of the walk: a hub with
    // many neighbours would otherwise add them all past the limit.
    while (queue.length > 0 && found.size < FAMILY_LIMIT) {
      const current = queue.shift();
      if (current === undefined) break;
      for (const next of adjacent.get(current) ?? []) {
        if (found.size >= FAMILY_LIMIT) break;
        if (!found.has(next)) { found.add(next); queue.push(next); }
      }
    }
    result.set(root, [...found].sort());
  }
  return result;
}

// For each projected artifact with a relative over `edges`, one family
// directory that lists its connected members. An edge to an artifact outside
// `artifactIds` joins nothing.
export function familyRows(artifactIds: readonly string[], edges: readonly FamilyEdge[]): ContextRows {
  const aliases: AliasRow[] = [];
  for (const [root, members] of connectedFamilies(artifactIds, edges)) {
    // An artifact with no relative has no family: its directory held
    // nothing and was a third of every rebuild's rows (Move 200).
    if (members.length < 2) continue;
    const rootUri = familyDirectoryUri(root);
    aliases.push({
      uri: rootUri, parent_uri: 'akh://families/', segment: root,
      node_id: artifactNodeId(root), alias_kind: 'directory',
    });
    for (const member of members.filter((item) => item !== root)) {
      aliases.push({
        uri: joinContextUri(rootUri, member, false), parent_uri: rootUri,
        segment: member, node_id: artifactNodeId(member), alias_kind: 'leaf',
      });
    }
  }
  return { nodes: [], aliases };
}

// The rows of several builders as one set: the first row for a node id or
// a URI wins, in the order of `parts`.
export function mergeContextRows(parts: readonly ContextRows[]): ContextRows {
  return {
    nodes: firstByKey(parts.flatMap((part) => part.nodes), (row) => row.node_id),
    aliases: firstByKey(parts.flatMap((part) => part.aliases), (row) => row.uri),
  };
}

// Every row of one full context generation. `artifacts` are the projected
// artifacts of its search generation, `collections` the non-archived
// collections, `memberships` the current memberships of projected artifacts
// in them, and `edges` the family edges between artifacts.
export function contextRows(input: {
  readonly artifacts: readonly ProjectedArtifact[];
  readonly collections: readonly CollectionRow[];
  readonly memberships: readonly MembershipRow[];
  readonly edges: readonly FamilyEdge[];
}): ContextRows {
  const uris = collectionUris(input.collections);
  return mergeContextRows([
    structuralRows(input.artifacts),
    artifactRows(input.artifacts),
    collectionRows(input.collections, uris),
    membershipRows(input.memberships, uris),
    familyRows(input.artifacts.map((item) => item.artifact_id), input.edges),
  ]);
}
