// The knowledge mirror (Move 111): the tenant's keyed memories and current
// project records as one Markdown tree a Git repository can hold, so a
// person reads, diffs, and audits the knowledge offline while Mana stays
// canonical. Pure: the caller lists what the requester may read, and this
// module only renders. Deterministic names and content: a re-export after no
// change produces no diff, and no file carries a generation time.
import { shownTitle } from '../security/content-checks.ts';

export type MirrorMemory = {
  // Null for a memory with no key: the caller then names its path.
  readonly memoryKey: string | null;
  readonly path?: string;
  readonly artifactId: string;
  readonly title: string;
  readonly text: string;
  readonly memoryType: string;
  readonly creatorPrincipal: string;
  readonly observedAt: string;
  // The place of this version in its chain, and when the first one was made.
  readonly version?: number;
  readonly createdAt?: string;
  readonly validUntil?: string | null;
  readonly classification: string;
  readonly assignedSegments: readonly string[];
  readonly sourceArtifactId: string;
};

export type MirrorRecord = {
  readonly recordKey: string;
  readonly artifactId: string;
  readonly revisionId: string;
  readonly revisionNumber: number;
  readonly title: string;
  readonly body: string;
  readonly creatorPrincipal: string;
  readonly createdAt: string;
};

export type MirrorFile = { readonly path: string; readonly content: string };

const SEGMENT = /^[a-z0-9][a-z0-9._-]{0,159}$/u;

// A key becomes a relative path only when every segment is one plain name.
// The key grammar already forbids a leading dot, and this refuses `.` and
// `..` outright so no key can leave the tree.
export function mirrorPath(prefix: string, key: string): string | null {
  const segments = key.split('/');
  if (segments.length === 0 || segments.some((segment) => !SEGMENT.test(segment) || segment === '.' || segment === '..')) return null;
  return `${prefix}${segments.join('/')}.md`;
}

function quoted(value: string): string {
  return JSON.stringify(value.replace(/\s+/gu, ' ').trim());
}

function frontMatter(fields: readonly (readonly [string, string | number | readonly string[]])[]): string {
  const lines = fields.map(([key, value]) => (
    Array.isArray(value)
      ? `${key}: [${(value as readonly string[]).map(quoted).join(', ')}]`
      : `${key}: ${typeof value === 'number' ? String(value) : quoted(value as string)}`
  ));
  return `---\n${lines.join('\n')}\n---\n`;
}

function memoryFile(memory: MirrorMemory): MirrorFile | null {
  const path = memory.path ?? (memory.memoryKey === null ? null : mirrorPath('', memory.memoryKey));
  if (path === null) return null;
  const audience = memory.assignedSegments.length === 0 ? ['implicit'] : memory.assignedSegments;
  return {
    path,
    content: frontMatter([
      ...(memory.memoryKey === null ? [] : [['key', memory.memoryKey] as const]),
      ['kind', 'memory'],
      ['type', memory.memoryType],
      ['revision', memory.artifactId],
      ...(memory.version === undefined ? [] : [['version', memory.version] as const]),
      ['title', shownTitle(memory.title)],
      ['creator', memory.creatorPrincipal],
      ...(memory.createdAt === undefined ? [] : [['created', memory.createdAt] as const]),
      ['observed', memory.observedAt],
      ...(memory.validUntil === undefined || memory.validUntil === null ? [] : [['valid_until', memory.validUntil] as const]),
      ['label', memory.classification],
      ['audience', audience],
      ['source', memory.sourceArtifactId],
    ]) + `\n${memory.text.trim()}\n`,
  };
}

function recordFile(record: MirrorRecord): MirrorFile | null {
  const path = mirrorPath('records/', record.recordKey);
  if (path === null) return null;
  return {
    path,
    content: frontMatter([
      ['key', record.recordKey],
      ['kind', 'project_record'],
      ['revision', record.revisionId],
      ['revision_number', record.revisionNumber],
      ['artifact', record.artifactId],
      ['title', shownTitle(record.title)],
      ['creator', record.creatorPrincipal],
      ['created', record.createdAt],
    ]) + `\n${record.body.trim()}\n`,
  };
}

const README = `# Mana knowledge mirror

This tree is a rendering of one Mana tenant's knowledge: one Markdown file
per keyed memory (learning/, idea/, config/, highlight/, project/) and one
per current project record (records/). Mana is the source; this tree is
derived and rebuilt by \`mana export mirror\`. Edit knowledge in Mana, not
here; a change here is lost at the next export.

Each file opens with front matter: the key, the kind, the revision (the
immutable artifact id), the title, the creator, the label, and the audience.
"implicit" means the memory's audience is the writer's private segment or the
tenant (ACC-01), which are not segment rows. Restricted records are never
exported.
`;

// Move 139: an archive says what it does not contain. A restricted memory is
// never exported and an admin's clearance does not reach one, so a tree with
// no word about them is a partial archive that reads as a whole one.
function readme(omitted: number): string {
  let text = README;
  if (omitted > 0) {
    text += `
${omitted === 1 ? 'One record is' : `${omitted} records are`} not in this tree: restricted
knowledge is never exported, and knowledge above the exporter's clearance was
not read. ${omitted === 1 ? 'It is' : 'They are'} still in Mana.
`;
  }
  return text;
}

export function renderMirror(input: {
  readonly memories: readonly MirrorMemory[];
  readonly records: readonly MirrorRecord[];
  readonly omitted?: number;
}): readonly MirrorFile[] {
  return assembleMirror([renderMirrorReadme(input.omitted ?? 0), ...renderMirrorEntries(input)]);
}

// Issue #908, step 3.3: an export in slices renders the entries of each slice
// and the README last, when the counts are known. The pieces are the pieces
// of renderMirror, so a sliced archive and a one-shot archive are one tree.
export function renderMirrorReadme(omitted: number): MirrorFile {
  return { path: 'README.md', content: readme(omitted) };
}

export function renderMirrorEntries(input: {
  readonly memories: readonly MirrorMemory[];
  readonly records: readonly MirrorRecord[];
}): readonly MirrorFile[] {
  const files: MirrorFile[] = [];
  for (const memory of input.memories) {
    if (memory.classification === 'restricted') continue;
    const file = memoryFile(memory);
    if (file !== null) files.push(file);
  }
  for (const record of input.records) {
    const file = recordFile(record);
    if (file !== null) files.push(file);
  }
  return files;
}

export function assembleMirror(files: readonly MirrorFile[]): readonly MirrorFile[] {
  // One file per path: the newest observation wins when two memories share
  // a key (a superseded row the listing still returned).
  const byPath = new Map<string, MirrorFile>();
  for (const file of files) byPath.set(file.path, file);
  // Code-point order, not locale order, so the list is the same on every machine.
  return [...byPath.values()].sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
}

// The manifest lists the files an export wrote, each with the hash of what it
// wrote, so a later export changes only those files and never one that a
// person put in the directory. A null hash comes from a version 1 manifest,
// which held the paths alone. `pending` is what the running export writes:
// it is there only when an export stopped before its end (#716). `store`
// names the store that owns the folder; the export of a tenant names none.
export const MIRROR_MANIFEST = '.mana-mirror.json';

export type MirrorManifest = {
  readonly store?: string;
  readonly files: Readonly<Record<string, string | null>>;
  readonly pending?: Readonly<Record<string, string>>;
};

function sorted<T>(entries: Readonly<Record<string, T>>): Readonly<Record<string, T>> {
  return Object.fromEntries(Object.entries(entries).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)));
}

export function renderMirrorManifest(manifest: MirrorManifest): string {
  return `${JSON.stringify({
    version: 2, ...(manifest.store === undefined ? {} : { store: manifest.store }), files: sorted(manifest.files),
    ...(manifest.pending === undefined ? {} : { pending: sorted(manifest.pending) }),
  }, null, 2)}\n`;
}

const HASH = /^[0-9a-f]{64}$/u;
// The names that an export can write: Markdown, and no part that starts with
// a dot. A manifest that a repository pulled in can name nothing else, such
// as a file of .git.
const MANIFEST_PATH = /^(?:[A-Za-z0-9_][A-Za-z0-9._-]*\/)*[A-Za-z0-9_][A-Za-z0-9._-]*\.md$/u;

function hashes(value: unknown, unknownHash: boolean): value is Record<string, string | null> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && Object.values(value).every((hash) => (typeof hash === 'string' && HASH.test(hash)) || (unknownHash && hash === null));
}

export function parseMirrorManifest(text: string): MirrorManifest {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`The mirror manifest ${MIRROR_MANIFEST} is not valid JSON.`);
  }
  const shape = value as { version?: unknown; store?: unknown; files?: unknown; pending?: unknown } | null;
  const unknownShape = new Error(`The mirror manifest ${MIRROR_MANIFEST} has an unknown shape.`);
  if (typeof shape !== 'object' || shape === null) throw unknownShape;
  let manifest: MirrorManifest;
  if (shape.version === 1 && Array.isArray(shape.files) && shape.files.every((path) => typeof path === 'string')) {
    manifest = { files: Object.fromEntries((shape.files as string[]).map((path) => [path, null])) };
  } else if (shape.version === 2 && hashes(shape.files, true) && (shape.pending === undefined || hashes(shape.pending, false))
    && (shape.store === undefined || typeof shape.store === 'string')) {
    manifest = {
      ...(shape.store === undefined ? {} : { store: shape.store }), files: shape.files,
      ...(shape.pending === undefined ? {} : { pending: shape.pending as Record<string, string> }),
    };
  } else throw unknownShape;
  for (const path of [...Object.keys(manifest.files), ...Object.keys(manifest.pending ?? {})]) {
    if (!MANIFEST_PATH.test(path)) {
      throw new Error(`The mirror manifest ${MIRROR_MANIFEST} lists the path ${path}, which is not a Markdown file of an export.`);
    }
  }
  return manifest;
}
