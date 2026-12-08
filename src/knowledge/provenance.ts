export const PROVENANCE_NODE_KINDS = [
  'source_connection',
  'artifact',
  'document_version',
  'evidence_block',
  'claim',
  'relation',
  'summary',
  'partial_view',
  'answer',
  'promoted_memory',
  // A recorded MCP session and one tool call in it (2026-09-23): the session
  // writer has linked them to their message artifacts since sessions exist,
  // and the vocabulary did not name them, so every quarantine on a tenant
  // with a session refused to start.
  'session',
  'tool_call',
] as const;

export type NodeKind = typeof PROVENANCE_NODE_KINDS[number];
export type NodeRef = { readonly kind: NodeKind; readonly id: string };

const chainPositionByKind: Readonly<Record<NodeKind, number>> = {
  source_connection: 1,
  artifact: 2,
  document_version: 3,
  evidence_block: 4,
  claim: 5,
  relation: 6,
  summary: 7,
  partial_view: 7,
  answer: 8,
  promoted_memory: 9,
  session: 1,
  tool_call: 1,
};

export const EDGE_TYPES = [
  'derives_from',
  'bookmarked',
  'expansion_target',
  'reposts',
  'quotes',
  'replies_to',
  'attached_to',
  'duplicate_of',
  'captured',
  'captured_from',
  'adapted_from',
  'contains',
  'produced_by_tool_call',
] as const;

export type EdgeType = typeof EDGE_TYPES[number];
const edgeTypeSet: ReadonlySet<string> = new Set(EDGE_TYPES);
// A capture edge points from the ancestor to what it holds: a session holds
// its messages, and a tool call produced its result.
const captureTypes: ReadonlySet<string> = new Set(['bookmarked', 'expansion_target', 'captured', 'contains', 'produced_by_tool_call']);
const lateralTypes: ReadonlySet<string> = new Set([
  'reposts', 'quotes', 'replies_to', 'attached_to', 'duplicate_of', 'captured_from', 'adapted_from',
]);

export class ProvenanceRuleViolation extends Error {
  override readonly name: string = 'ProvenanceRuleViolation';
}

export class OrphanDerivedObjectError extends ProvenanceRuleViolation {
  override readonly name: string = 'OrphanDerivedObjectError';
}

export function chainPosition(kind: NodeKind): number {
  const position = chainPositionByKind[kind];
  if (position === undefined) {
    throw new ProvenanceRuleViolation(`${String(kind)} is not a provenance node kind.`);
  }
  return position;
}

export function isChainRoot(kind: NodeKind): boolean {
  return kind === 'source_connection';
}

export function mayPrecede(ancestor: NodeKind, derived: NodeKind): boolean {
  return chainPosition(ancestor) < chainPosition(derived);
}

export function legitimatePredecessors(kind: NodeKind): readonly NodeKind[] {
  if (isChainRoot(kind)) {
    return [];
  }
  return PROVENANCE_NODE_KINDS.filter((candidate) => mayPrecede(candidate, kind));
}

export type OrientedEdge = {
  readonly from: NodeRef;
  readonly to: NodeRef;
  readonly edgeType: EdgeType;
};

type EdgeClass = 'capture' | 'lateral' | 'derivation';

function edgeClass(edgeType: EdgeType): EdgeClass {
  if (captureTypes.has(edgeType)) {
    return 'capture';
  }
  if (lateralTypes.has(edgeType)) {
    return 'lateral';
  }
  return 'derivation';
}

export function ancestorEnd(edge: OrientedEdge): NodeRef {
  return edgeClass(edge.edgeType) === 'capture' ? edge.from : edge.to;
}

export function derivedEnd(edge: OrientedEdge): NodeRef {
  return edgeClass(edge.edgeType) === 'capture' ? edge.to : edge.from;
}

export function nodeKey(node: NodeRef): string {
  return `${node.kind}\u0000${node.id}`;
}

function sameNode(first: NodeRef, second: NodeRef): boolean {
  return first.kind === second.kind && first.id === second.id;
}

export function isOrphan(kind: NodeKind, parentKinds: readonly NodeKind[]): boolean {
  if (isChainRoot(kind)) {
    return false;
  }
  return !parentKinds.some((parent) => mayPrecede(parent, kind));
}

export function requireParents(node: NodeRef, parentKinds: readonly NodeKind[]): void {
  if (isOrphan(node.kind, parentKinds)) {
    throw new OrphanDerivedObjectError(
      `${node.kind} ${node.id} has no valid provenance parent.`,
    );
  }
}

export type CandidateEdge = OrientedEdge & {
  readonly createdSequence: bigint;
  readonly fromCreatedSequence: bigint;
  readonly toCreatedSequence: bigint;
};

export type EdgeDefect =
  | 'unknown_node_kind'
  | 'empty_id'
  | 'unknown_edge_type'
  | 'self_edge'
  | 'capture_endpoints'
  | 'lateral_endpoints'
  | 'chain_order'
  | 'nonpositive_sequence'
  | 'edge_precedes_endpoint'
  | 'backfill'
  | 'dangling_ancestor';

export type EdgeValidation =
  | { readonly ok: true }
  | { readonly ok: false; readonly defect: EdgeDefect; readonly reason: string };

function invalid(defect: EdgeDefect, reason: string): EdgeValidation {
  return { ok: false, defect, reason };
}

export function validateEdge(edge: CandidateEdge): EdgeValidation {
  const { from, to, edgeType, createdSequence } = edge;

  if (!(from.kind in chainPositionByKind) || !(to.kind in chainPositionByKind)) {
    return invalid('unknown_node_kind', 'An endpoint has an unknown node kind.');
  }
  if (from.id.trim() === '' || to.id.trim() === '') {
    return invalid('empty_id', 'An endpoint identifier is empty.');
  }
  if (!edgeTypeSet.has(edgeType)) {
    return invalid('unknown_edge_type', 'The edge type is not valid.');
  }
  if (sameNode(from, to)) {
    return invalid('self_edge', 'A node cannot derive from itself.');
  }

  const classification = edgeClass(edgeType);
  if (classification === 'capture'
    && !(from.kind === 'source_connection' && to.kind === 'artifact')) {
    return invalid('capture_endpoints', 'A capture edge must connect a source to an artifact.');
  }
  if (classification === 'lateral' && from.kind !== to.kind) {
    return invalid('lateral_endpoints', 'A lateral edge must connect nodes of one kind.');
  }

  const ancestor = ancestorEnd(edge);
  const derived = derivedEnd(edge);
  if (classification === 'derivation' && !mayPrecede(ancestor.kind, derived.kind)) {
    return invalid('chain_order', 'The ancestor does not precede the derived node.');
  }

  const derivedSequence = classification === 'capture'
    ? edge.toCreatedSequence
    : edge.fromCreatedSequence;
  const ancestorSequence = classification === 'capture'
    ? edge.fromCreatedSequence
    : edge.toCreatedSequence;

  if (createdSequence <= 0n
    || edge.fromCreatedSequence <= 0n
    || edge.toCreatedSequence <= 0n) {
    return invalid('nonpositive_sequence', 'A ledger sequence must be positive.');
  }
  if (createdSequence < derivedSequence) {
    return invalid('edge_precedes_endpoint', 'The edge precedes its derived endpoint.');
  }
  if (createdSequence > derivedSequence) {
    return invalid('backfill', 'A provenance edge cannot be added after its derived node.');
  }
  if (ancestorSequence > createdSequence) {
    return invalid('dangling_ancestor', 'The ancestor does not exist at the edge sequence.');
  }

  return { ok: true };
}

export type DerivationInput = {
  readonly node: NodeRef;
  readonly createdSequence: bigint;
  readonly edgeType?: EdgeType;
};

export type Derivation = {
  readonly node: NodeRef;
  readonly nodeCreatedSequence: bigint;
  readonly writeSequence: bigint;
  readonly inputs: readonly DerivationInput[];
};

function orient(
  derivation: Derivation,
  input: DerivationInput,
  edgeType: EdgeType,
): CandidateEdge {
  if (edgeClass(edgeType) === 'capture') {
    return {
      from: input.node,
      to: derivation.node,
      edgeType,
      createdSequence: derivation.writeSequence,
      fromCreatedSequence: input.createdSequence,
      toCreatedSequence: derivation.nodeCreatedSequence,
    };
  }

  return {
    from: derivation.node,
    to: input.node,
    edgeType,
    createdSequence: derivation.writeSequence,
    fromCreatedSequence: derivation.nodeCreatedSequence,
    toCreatedSequence: input.createdSequence,
  };
}

export function requiredEdges(derivation: Derivation): readonly CandidateEdge[] {
  chainPosition(derivation.node.kind);

  if (isChainRoot(derivation.node.kind)) {
    if (derivation.inputs.length > 0) {
      throw new ProvenanceRuleViolation('A source connection cannot have a provenance parent.');
    }
    return [];
  }

  requireParents(derivation.node, derivation.inputs.map((input) => input.node.kind));

  const keys = new Set<string>();
  const edges: CandidateEdge[] = [];
  for (const input of derivation.inputs) {
    const edge = orient(derivation, input, input.edgeType ?? 'derives_from');
    const key = `${nodeKey(edge.from)}\u0000${nodeKey(edge.to)}\u0000${edge.edgeType}`;
    if (keys.has(key)) {
      continue;
    }
    keys.add(key);

    const validation = validateEdge(edge);
    if (!validation.ok) {
      throw new ProvenanceRuleViolation(`${validation.defect}: ${validation.reason}`);
    }
    edges.push(edge);
  }

  return edges;
}

export type Direction = 'ancestors' | 'descendants';
export type ClosureNode = NodeRef & { readonly depth: number };
export type Closure = {
  readonly nodes: readonly ClosureNode[];
  readonly truncated: boolean;
  readonly reachesSourceConnection: boolean;
};

export function closureOver(
  edges: readonly OrientedEdge[],
  start: NodeRef,
  direction: Direction,
  maximumNodes = 10_000,
): Closure {
  const visited = new Set<string>([nodeKey(start)]);
  const nodes: ClosureNode[] = [];
  let frontier: NodeRef[] = [start];
  let depth = 1;
  let truncated = false;

  while (frontier.length > 0 && !truncated) {
    const next: NodeRef[] = [];
    for (const node of frontier) {
      for (const edge of edges) {
        const anchor = direction === 'ancestors' ? derivedEnd(edge) : ancestorEnd(edge);
        if (!sameNode(anchor, node)) {
          continue;
        }
        const other = direction === 'ancestors' ? ancestorEnd(edge) : derivedEnd(edge);
        const key = nodeKey(other);
        if (visited.has(key)) {
          continue;
        }
        visited.add(key);
        nodes.push({ ...other, depth });
        next.push(other);
        if (nodes.length >= maximumNodes) {
          truncated = true;
          break;
        }
      }
      if (truncated) {
        break;
      }
    }
    frontier = next;
    depth += 1;
  }

  return {
    nodes,
    truncated,
    reachesSourceConnection: nodes.some((node) => isChainRoot(node.kind)),
  };
}

export type NodeProvenance = 'chain_root' | 'anchored' | 'missing_edge' | 'unreachable';

export function classifyProvenance(
  edges: readonly OrientedEdge[],
  node: NodeRef,
): NodeProvenance {
  if (isChainRoot(node.kind)) {
    return 'chain_root';
  }
  if (!edges.some((edge) => sameNode(derivedEnd(edge), node))) {
    return 'missing_edge';
  }
  return closureOver(edges, node, 'ancestors').reachesSourceConnection
    ? 'anchored'
    : 'unreachable';
}
