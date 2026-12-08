import type { SummaryState } from '../resolution/summary-store.ts';
import type { ArtifactReadResult, ReadLevel } from '../search/read.ts';
import type { DatabaseClient } from '../storage/database.ts';
import { activeContextGenerationId } from './projection.ts';
import { contextUri } from './uri.ts';

export type ContextRepresentationLevel = 'R0' | 'R1' | 'R2' | 'R3';

export type ContextEntry = {
  readonly uri: string;
  readonly nodeId: string;
  readonly kind: 'directory' | 'leaf';
  readonly artifactId: string | null;
  readonly policyFingerprint: string;
  readonly contributionClosureHash: string;
};

export type ContextListing = {
  readonly uri: string;
  readonly entries: readonly ContextEntry[];
};

export type ContextTree = {
  readonly entry: ContextEntry;
  readonly children: readonly ContextTree[];
};

export type ContextRepresentation = {
  readonly uri: string;
  readonly nodeId: string;
  readonly artifactId: string | null;
  readonly level: ContextRepresentationLevel;
  readonly policyFingerprint: string;
  readonly contributionClosureHash: string;
  readonly generated: boolean;
  readonly summaryMetadata: null | {
    readonly status: 'ready' | 'legacy' | 'rejected' | 'stale' | 'missing';
    readonly model: string | null;
    readonly promptVersion: string | null;
    readonly language: 'en' | null;
    readonly inputSha256: string | null;
    readonly evidenceBlockIds: readonly string[];
    readonly originalArtifactSha256: string | null;
  };
  readonly content: unknown;
};

type AliasRow = {
  uri: string;
  node_id: string;
  alias_kind: 'directory' | 'leaf';
  artifact_id: string | null;
  policy_fingerprint: string;
  contribution_closure_hash: string;
  node_kind: string;
};

export type ContextReadBoundary = {
  readonly artifact: (artifactId: string, level: ReadLevel) => Promise<ArtifactReadResult | null>;
  // The ids of one list that `artifact` reads, in one authorization check.
  readonly readable: (artifactIds: readonly string[]) => Promise<ReadonlySet<string>>;
  readonly summary: (artifactId: string) => Promise<SummaryState | null>;
};

function entry(row: AliasRow): ContextEntry {
  return {
    uri: row.uri,
    nodeId: row.node_id,
    kind: row.alias_kind,
    artifactId: row.artifact_id,
    policyFingerprint: row.policy_fingerprint,
    contributionClosureHash: row.contribution_closure_hash,
  };
}

async function aliasRow(database: DatabaseClient, generationId: string, uri: string): Promise<AliasRow | null> {
  const result = await database.query<AliasRow>(
    `SELECT a.uri, a.node_id, a.alias_kind, n.artifact_id, n.policy_fingerprint,
       n.contribution_closure_hash, n.node_kind
     FROM derived.context_alias a
     JOIN derived.context_node n ON n.generation_id = a.generation_id AND n.node_id = a.node_id
     WHERE a.generation_id = $1 AND a.uri = $2`, [generationId, uri],
  );
  return result.rows[0] ?? null;
}

// The R0 line of a directory names the count of authorized items up to this
// bound, and past it says only that more exist.
const DESCENDANT_COUNT_LIMIT = 100;

// The descendant ids that one authorization check holds at a time.
const DESCENDANT_PAGE_SIZE = 200;

// A listing holds at most this many authorized entries. One query reads this
// many candidate rows at a time.
const LISTING_LIMIT = 100;
const LISTING_PAGE_SIZE = 200;

// The distinct artifacts under one directory that the boundary reads. Each
// page of ids, in artifact id order, goes through one authorization check
// before it adds to the count, so an unreadable artifact cannot change it.
// The count stops at `stopAt`, and the read stops with it.
async function authorizedDescendants(input: {
  database: DatabaseClient; generationId: string; uri: string; boundary: ContextReadBoundary; stopAt: number;
}): Promise<number> {
  let count = 0;
  let after = '';
  while (count < input.stopAt) {
    const page = await input.database.query<{ artifact_id: string }>(
      `SELECT DISTINCT n.artifact_id FROM derived.context_alias a
       JOIN derived.context_node n ON n.generation_id = a.generation_id AND n.node_id = a.node_id
       WHERE a.generation_id = $1 AND left(a.uri, char_length($2)) = $2 AND n.artifact_id IS NOT NULL
         AND n.artifact_id > $3
       ORDER BY n.artifact_id LIMIT $4`,
      [input.generationId, input.uri, after, DESCENDANT_PAGE_SIZE],
    );
    const ids = page.rows.map((row) => row.artifact_id);
    if (ids.length === 0) break;
    const readable = await input.boundary.readable(ids);
    count += ids.filter((id) => readable.has(id)).length;
    if (ids.length < DESCENDANT_PAGE_SIZE) break;
    after = ids[ids.length - 1]!;
  }
  return Math.min(count, input.stopAt);
}

async function hasAuthorizedDescendant(input: {
  database: DatabaseClient; generationId: string; uri: string; boundary: ContextReadBoundary;
}): Promise<boolean> {
  if (input.uri === 'akh://' || input.uri === 'akh://resources/'
    || input.uri === 'akh://families/' || input.uri === 'akh://collections/') return true;
  return await authorizedDescendants({ ...input, stopAt: 1 }) > 0;
}

async function visible(input: {
  database: DatabaseClient; generationId: string; row: AliasRow; boundary: ContextReadBoundary;
}): Promise<boolean> {
  if (input.row.artifact_id !== null) return await input.boundary.artifact(input.row.artifact_id, 0) !== null;
  return hasAuthorizedDescendant({
    database: input.database, generationId: input.generationId, uri: input.row.uri, boundary: input.boundary,
  });
}

export async function resolveContext(input: {
  readonly database: DatabaseClient; readonly uri: string; readonly boundary: ContextReadBoundary;
}): Promise<ContextEntry | null> {
  const uri = contextUri(input.uri);
  const generationId = await activeContextGenerationId(input.database);
  if (generationId === null) return null;
  const row = await aliasRow(input.database, generationId, uri);
  if (row === null || !await visible({ database: input.database, generationId, row, boundary: input.boundary })) return null;
  return entry(row);
}

export async function listContext(input: {
  readonly database: DatabaseClient; readonly uri: string; readonly boundary: ContextReadBoundary;
}): Promise<ContextListing | null> {
  const uri = contextUri(input.uri);
  if (!uri.endsWith('/')) throw new Error('The context list URI must be a directory.');
  const generationId = await activeContextGenerationId(input.database);
  if (generationId === null) return null;
  const parent = await aliasRow(input.database, generationId, uri);
  if (parent === null || !await visible({ database: input.database, generationId, row: parent, boundary: input.boundary })) return null;
  // The limit counts authorized entries. A page of unreadable children
  // must not end the listing before a readable later child.
  const entries: ContextEntry[] = [];
  let after = '';
  while (entries.length < LISTING_LIMIT) {
    const page = await input.database.query<AliasRow & { segment: string }>(
      `SELECT a.uri, a.segment, a.node_id, a.alias_kind, n.artifact_id, n.policy_fingerprint,
         n.contribution_closure_hash, n.node_kind
       FROM derived.context_alias a
       JOIN derived.context_node n ON n.generation_id = a.generation_id AND n.node_id = a.node_id
       WHERE a.generation_id = $1 AND a.parent_uri = $2 AND a.segment > $3
       ORDER BY a.segment LIMIT $4`, [generationId, uri, after, LISTING_PAGE_SIZE],
    );
    // One check authorizes all leaf rows of the page. A leaf that the check
    // does not return stays hidden.
    const readable = await input.boundary.readable(
      page.rows.flatMap((row) => row.artifact_id === null ? [] : [row.artifact_id]),
    );
    for (const row of page.rows) {
      if (entries.length >= LISTING_LIMIT) break;
      const shown = row.artifact_id !== null ? readable.has(row.artifact_id)
        : await hasAuthorizedDescendant({
          database: input.database, generationId, uri: row.uri, boundary: input.boundary,
        });
      if (shown) entries.push(entry(row));
    }
    if (page.rows.length < LISTING_PAGE_SIZE) break;
    after = page.rows[page.rows.length - 1]!.segment;
  }
  return { uri, entries };
}

export async function treeContext(input: {
  readonly database: DatabaseClient; readonly uri: string; readonly boundary: ContextReadBoundary;
  readonly depth: number;
}): Promise<ContextTree | null> {
  if (!Number.isInteger(input.depth) || input.depth < 0 || input.depth > 5) {
    throw new Error('The context tree depth must be an integer from 0 through 5.');
  }
  const root = await resolveContext(input);
  if (root === null) return null;
  const expand = async (current: ContextEntry, remaining: number): Promise<ContextTree> => {
    if (remaining === 0 || current.kind !== 'directory') return { entry: current, children: [] };
    const listing = await listContext({ database: input.database, uri: current.uri, boundary: input.boundary });
    const children: ContextTree[] = [];
    for (const child of listing?.entries ?? []) children.push(await expand(child, remaining - 1));
    return { entry: current, children };
  };
  return expand(root, input.depth);
}

// The R0 line of a directory: the authorized items under it, and its
// authorized child directories apart. A source folder of nine skills reads as
// nine items under one directory, not as one item.
export function directoryLine(uri: string, items: number, directories: number): string {
  const held = items > DESCENDANT_COUNT_LIMIT ? `More than ${DESCENDANT_COUNT_LIMIT} authorized items are`
    : `${items} authorized item${items === 1 ? ' is' : 's are'}`;
  const under = directories === 0 ? '' : `, under ${directories} director${directories === 1 ? 'y' : 'ies'}`;
  return `${held} available in ${uri}${under}.`;
}

async function parentFallback(input: {
  readonly database: DatabaseClient; readonly uri: string; readonly entries: readonly ContextEntry[];
  readonly level: ContextRepresentationLevel; readonly boundary: ContextReadBoundary;
}): Promise<unknown> {
  if (input.level === 'R0') {
    const generationId = await activeContextGenerationId(input.database);
    const items = generationId === null ? 0 : await authorizedDescendants({
      database: input.database, generationId, uri: input.uri, boundary: input.boundary,
      stopAt: DESCENDANT_COUNT_LIMIT + 1,
    });
    return directoryLine(input.uri, items, input.entries.filter((item) => item.kind === 'directory').length);
  }
  return {
    subject: input.uri,
    purpose: 'Navigate authorized Mana context.',
    authorizedChildren: input.entries.map((item) => ({ uri: item.uri, nodeId: item.nodeId, artifactId: item.artifactId })),
  };
}

export async function readContext(input: {
  readonly database: DatabaseClient; readonly uri: string; readonly level: ContextRepresentationLevel;
  readonly boundary: ContextReadBoundary;
}): Promise<ContextRepresentation | null> {
  const resolved = await resolveContext(input);
  if (resolved === null) return null;
  if (resolved.artifactId === null) {
    if (input.level === 'R2' || input.level === 'R3') return null;
    const listing = resolved.kind === 'directory'
      ? await listContext({ database: input.database, uri: resolved.uri, boundary: input.boundary })
      : null;
    return {
      ...resolved,
      level: input.level,
      generated: false,
      summaryMetadata: null,
      content: await parentFallback({
        database: input.database, uri: resolved.uri, entries: listing?.entries ?? [],
        level: input.level, boundary: input.boundary,
      }),
    };
  }
  const readLevel: ReadLevel = input.level === 'R0' ? 1 : input.level === 'R1' ? 2 : input.level === 'R2' ? 4 : 5;
  const artifact = await input.boundary.artifact(resolved.artifactId, readLevel);
  if (artifact === null) return null;
  if (input.level === 'R2') {
    return { ...resolved, level: input.level, generated: false, summaryMetadata: null, content: artifact.evidence };
  }
  if (input.level === 'R3') {
    return { ...resolved, level: input.level, generated: false, summaryMetadata: null, content: artifact.original };
  }
  const summary = await input.boundary.summary(resolved.artifactId);
  // Issue #654: only a summary of the current prompt version is released. A
  // 'legacy' summary comes from an older version, whose comparison search ran
  // under the requester that made it, so its text can repeat a comparison
  // this reader cannot read; it takes the preview below.
  if (summary?.status === 'ready') {
    // The comparison ids and the free reason came from a search under the
    // requester that made the summary. This reader is checked for the
    // artifact alone, so the release lists its fields and spreads nothing.
    const idea = summary.summary.strongestIdea;
    const content = input.level === 'R0' ? summary.summary.oneLine : {
      brief: summary.summary.brief,
      keyElements: summary.summary.keyElements,
      strongestIdea: {
        text: idea.text, value: idea.value, interest: idea.interest, confidence: idea.confidence,
        assessmentStatus: idea.assessmentStatus, evidenceBlockIds: idea.evidenceBlockIds,
        originalArtifactSha256: idea.originalArtifactSha256,
      },
      model: summary.summary.model,
      promptVersion: summary.summary.promptVersion,
      inputSha256: summary.inputSha256,
      outputLanguage: summary.summary.outputLanguage,
    };
    const evidenceBlockIds = [...new Set([
      ...summary.summary.keyElements.flatMap((item) => item.evidenceBlockIds),
      ...summary.summary.strongestIdea.evidenceBlockIds,
    ])].sort();
    return {
      ...resolved, level: input.level, generated: true,
      summaryMetadata: {
        status: summary.status, model: summary.summary.model, promptVersion: summary.summary.promptVersion,
        language: 'en', inputSha256: summary.inputSha256, evidenceBlockIds,
        originalArtifactSha256: summary.summary.originalArtifact.sha256,
      },
      content,
    };
  }
  const content = input.level === 'R0'
    ? artifact.preview?.text ?? artifact.identity.title
    : {
      subject: artifact.identity.title,
      purpose: artifact.preview?.text ?? 'Open the artifact for authorized evidence.',
      summaryStatus: summary?.status ?? 'missing',
    };
  return {
    ...resolved, level: input.level, generated: false,
    summaryMetadata: {
      status: summary?.status ?? 'missing',
      model: (summary?.status === 'legacy' ? summary.summary.model : summary?.model) ?? null,
      promptVersion: (summary?.status === 'legacy' ? summary.summary.promptVersion : summary?.promptVersion) ?? null,
      language: null, inputSha256: null, evidenceBlockIds: [], originalArtifactSha256: null,
    },
    content,
  };
}
