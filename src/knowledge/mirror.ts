// The knowledge mirror (Move 111): the tenant's keyed memories and current
// project records as one Markdown tree a Git repository can hold, so a
// person reads, diffs, and audits the knowledge offline while Mana stays
// canonical. Pure: the caller lists what the requester may read, and this
// module only renders. Deterministic names and content: a re-export after no
// change produces no diff, and no file carries a generation time.

export type MirrorMemory = {
  readonly memoryKey: string;
  readonly artifactId: string;
  readonly title: string;
  readonly text: string;
  readonly memoryType: string;
  readonly creatorPrincipal: string;
  readonly observedAt: string;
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
  const path = mirrorPath('', memory.memoryKey);
  if (path === null) return null;
  const audience = memory.assignedSegments.length === 0 ? ['implicit'] : memory.assignedSegments;
  return {
    path,
    content: frontMatter([
      ['key', memory.memoryKey],
      ['kind', 'memory'],
      ['type', memory.memoryType],
      ['revision', memory.artifactId],
      ['title', memory.title],
      ['creator', memory.creatorPrincipal],
      ['observed', memory.observedAt],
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
      ['title', record.title],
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
function readme(omitted: number, unread: number): string {
  let text = README;
  if (omitted > 0) {
    text += `
${omitted === 1 ? 'One record is' : `${omitted} records are`} not in this tree: restricted
knowledge is never exported, and knowledge above the exporter's clearance was
not read. ${omitted === 1 ? 'It is' : 'They are'} still in Mana.
`;
  }
  // A different absence, and it must read as one: these are records this
  // requester may have, and one request could not carry them. Saying so is
  // what makes the rest of the tree trustworthy (2026-09-17).
  if (unread > 0) {
    text += `
${unread === 1 ? 'One further record was' : `A further ${unread} records were`} not read: this
archive stops at the size one request carries. Take another copy for the rest,
or export from the command line, which has no such limit.
`;
  }
  return text;
}

export function renderMirror(input: {
  readonly memories: readonly MirrorMemory[];
  readonly records: readonly MirrorRecord[];
  readonly omitted?: number;
  readonly unread?: number;
}): readonly MirrorFile[] {
  return assembleMirror([renderMirrorReadme(input.omitted ?? 0, input.unread ?? 0), ...renderMirrorEntries(input)]);
}

// Issue #908, step 3.3: an export in slices renders the entries of each slice
// and the README last, when the counts are known. The pieces are the pieces
// of renderMirror, so a sliced archive and a one-shot archive are one tree.
export function renderMirrorReadme(omitted: number, unread: number): MirrorFile {
  return { path: 'README.md', content: readme(omitted, unread) };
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

// The manifest lists the paths one export wrote, so a later export removes
// only those paths and never a file that a person put in the directory.
export const MIRROR_MANIFEST = '.mana-mirror.json';

export function renderMirrorManifest(paths: readonly string[]): string {
  return `${JSON.stringify({ version: 1, files: [...paths].sort() }, null, 2)}\n`;
}

export function parseMirrorManifest(text: string): readonly string[] {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`The mirror manifest ${MIRROR_MANIFEST} is not valid JSON.`);
  }
  const shape = value as { version?: unknown; files?: unknown } | null;
  if (typeof shape !== 'object' || shape === null || shape.version !== 1 || !Array.isArray(shape.files)
    || !shape.files.every((path) => typeof path === 'string' && path.length > 0)) {
    throw new Error(`The mirror manifest ${MIRROR_MANIFEST} has an unknown shape.`);
  }
  for (const path of shape.files as string[]) {
    if (path.startsWith('/') || /^[A-Za-z]:/u.test(path) || path.includes('\\') || path.split('/').some((part) => part === '..' || part === '.' || part === '')) {
      throw new Error(`The mirror manifest ${MIRROR_MANIFEST} lists the path ${path}, which is not a relative path inside the directory.`);
    }
  }
  return shape.files as string[];
}

export function staleMirrorPaths(previous: readonly string[], current: readonly string[]): readonly string[] {
  const keep = new Set(current);
  return previous.filter((path) => !keep.has(path));
}
