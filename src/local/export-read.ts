// Mana Memory: what the export folder holds, read for one requester. The
// authorization runs in the candidate query of each page, before any text is
// read, and a restricted memory is counted but never read.
import { privateSegmentId, tenantSegmentId } from '../authorization/access-segments.ts';
import type { RequesterVector } from '../authorization/types.ts';
import { mirrorPath, renderMirrorEntries, type MirrorFile, type MirrorMemory } from '../knowledge/mirror.ts';
import { readableArtifactIds } from '../search/read.ts';
import type { DatabaseHandle } from '../storage/database.ts';
import { notDeleted } from '../storage/tombstone.ts';

const PAGE = 200;

// A memory of the last export: `state` holds each fact that can change while
// its artifact stays the same.
export type ExportedMemory = { readonly state: string; readonly path: string };

export type ExportMemories = {
  // The files to write, and those that did not change, by artifact.
  readonly files: readonly MirrorFile[];
  readonly read: ReadonlyMap<string, ExportedMemory>;
  readonly same: ReadonlyMap<string, ExportedMemory>;
  readonly memories: number;
  readonly restricted: number;
  // The files of memories that the search index does not hold yet: an export
  // leaves them as they are.
  readonly leave: ReadonlySet<string>;
};

type Row = {
  artifact_id: string; memory_key: string | null; memory_type: string; creator_principal: string;
  observed_at: Date | string; valid_until: Date | string | null; source_artifact_id: string;
  classification: string; title: string; body: string; segments: string[] | null;
};

type Chain = { artifact_id: string; version: number; first_id: string; first_title: string; first_observed: Date | string };

function stored(value: Date | string): string {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

// A memory with no key takes its name from its first version, which no
// correction changes. A leading underscore keeps it apart from every key.
export function keylessPath(firstTitle: string, firstArtifactId: string): string {
  const slug = firstTitle.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/gu, '-').slice(0, 60).replace(/^-+|-+$/gu, '');
  return `_no-key/${slug === '' ? 'memory' : slug}-${firstArtifactId.replace(/^art_/u, '').slice(0, 12)}.md`;
}

function about(restricted: number): string {
  return `# Mana Memory export

One file for each memory of your store. Mana Memory writes these files again after each change.
Change a memory in Mana Memory, not here. A file that you change stays as you left it, and Mana Memory stops updating it. Delete it to get the current text back.
${restricted === 0 ? '' : `\n${restricted === 1 ? 'One memory is' : `${restricted} memories are`} not here: a restricted memory is never exported.\n`}`;
}

const SEGMENTS = `ARRAY(SELECT binding.segment_id FROM canon.artifact_access_segment binding
  WHERE binding.artifact_id IN (memory.source_artifact_id, memory.artifact_id) AND binding.replaced_seq IS NULL
  ORDER BY binding.segment_id)`;

// `last` holds the memories of the last export whose files are in place. One
// query lists the ids and the states; only a memory that is new or changed
// is authorized and read.
export async function readExportMemories(input: {
  readonly database: DatabaseHandle; readonly requester: RequesterVector; readonly now: string;
  readonly last?: ReadonlyMap<string, ExportedMemory>;
}): Promise<ExportMemories> {
  const { database, requester, now } = input;
  const rows = (await database.query<{ artifact_id: string; classification: string; segments: string[] | null }>(
    `SELECT memory.artifact_id, COALESCE(label.classification, 'internal') AS classification, ${SEGMENTS} AS segments
       FROM canon.memory_record memory
       LEFT JOIN canon.artifact_label label ON label.artifact_id = memory.artifact_id
      WHERE memory.state = 'active' AND ${notDeleted('memory.artifact_id')}
        AND memory.valid_from <= $1::timestamptz AND (memory.valid_until IS NULL OR memory.valid_until > $1::timestamptz)
      ORDER BY memory.artifact_id`, [now],
  )).rows;
  const open = rows.filter((row) => row.classification !== 'restricted');
  const stateOf = new Map(open.map((row) => [row.artifact_id, `${row.classification}|${(row.segments ?? []).join(',')}`]));
  const same = new Map([...stateOf].flatMap(([id, state]) => {
    const held = input.last?.get(id);
    return held?.state === state ? [[id, held] as const] : [];
  }));
  const files: MirrorFile[] = [];
  const read = new Map<string, ExportedMemory>();
  const leave = new Set<string>();
  const wanted = [...stateOf.keys()].filter((id) => !same.has(id));
  for (let start = 0; start < wanted.length; start += PAGE) {
    const page = wanted.slice(start, start + PAGE);
    const readable = await readableArtifactIds({ database, requester, evaluatedAt: now, artifactIds: page });
    const memories = await memoriesOf(database, [...readable]);
    files.push(...renderMirrorEntries({ memories, records: [] }));
    for (const memory of memories) read.set(memory.artifactId, { state: stateOf.get(memory.artifactId) ?? '', path: memory.path });
    for (const memory of await memoriesOf(database, page.filter((id) => !readable.has(id)))) leave.add(memory.path);
  }
  const restricted = rows.length - open.length;
  return {
    files: [{ path: '_about.md', content: about(restricted) }, ...files], read, same,
    memories: same.size + read.size, restricted, leave,
  };
}

async function memoriesOf(database: DatabaseHandle, artifactIds: readonly string[]): Promise<readonly (MirrorMemory & { readonly path: string })[]> {
  if (artifactIds.length === 0) return [];
  const rows = (await database.query<Row>(
    `SELECT memory.artifact_id, memory.memory_key, memory.memory_type, memory.creator_principal, memory.observed_at,
            memory.valid_until, memory.source_artifact_id, COALESCE(label.classification, 'internal') AS classification,
            document.title, document.body,
            ${SEGMENTS} AS segments
       FROM canon.memory_record memory
       JOIN canon.document_version document ON document.artifact_id = memory.artifact_id
       LEFT JOIN canon.artifact_label label ON label.artifact_id = memory.artifact_id
      WHERE memory.artifact_id = ANY($1::text[])`, [[...artifactIds]],
  )).rows;
  const chains = new Map((await database.query<Chain>(
    `WITH RECURSIVE chain AS (
       SELECT memory.artifact_id AS held, memory.artifact_id, memory.prior_artifact_id, 1 AS depth
         FROM canon.memory_record memory WHERE memory.artifact_id = ANY($1::text[])
       UNION ALL
       SELECT chain.held, prior.artifact_id, prior.prior_artifact_id, chain.depth + 1
         FROM chain JOIN canon.memory_record prior ON prior.artifact_id = chain.prior_artifact_id
        WHERE chain.depth < 10000
     )
     SELECT chain.held AS artifact_id, chain.depth AS version, chain.artifact_id AS first_id,
            document.title AS first_title, first.observed_at AS first_observed
       FROM chain
       JOIN canon.memory_record first ON first.artifact_id = chain.artifact_id
       JOIN canon.document_version document ON document.artifact_id = chain.artifact_id
      WHERE chain.prior_artifact_id IS NULL`, [[...artifactIds]],
  )).rows.map((row) => [row.artifact_id, row]));
  return rows.map((row) => {
    const chain = chains.get(row.artifact_id);
    const segments = row.segments ?? [];
    const path = (row.memory_key === null ? null : mirrorPath('', row.memory_key))
      ?? keylessPath(row.memory_key ?? chain?.first_title ?? row.title, chain?.first_id ?? row.artifact_id);
    return {
      memoryKey: row.memory_key, path, artifactId: row.artifact_id, title: row.title, text: row.body, memoryType: row.memory_type,
      creatorPrincipal: row.creator_principal, observedAt: stored(row.observed_at),
      ...(chain === undefined ? {} : { version: Number(chain.version), createdAt: stored(chain.first_observed) }),
      validUntil: row.valid_until === null ? null : stored(row.valid_until), classification: row.classification,
      assignedSegments: segments.includes(tenantSegmentId()) ? ['tenant']
        : segments.includes(privateSegmentId(row.creator_principal)) ? ['private'] : [],
      sourceArtifactId: row.source_artifact_id,
    };
  });
}
