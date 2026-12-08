import { sha256Hex } from './artifact-identity.ts';

// The Library's vocabulary (FRONT-02 §7.2, §7.3): one kind label per knowledge
// item so the search rows and the tree leaves never disagree, and the pure
// grouping of keyed items into folders and leaves. No I/O here.

export const KNOWLEDGE_KINDS = ['learning', 'idea', 'config', 'highlight', 'skill', 'record', 'resource', 'memory'] as const;
export type KnowledgeKind = typeof KNOWLEDGE_KINDS[number];

// The first segment of a memory key names its family; a memory without a key
// or with an unknown family is plainly a memory.
export function kindOfKey(memoryKey: string | null | undefined): KnowledgeKind {
  const family = (memoryKey ?? '').split('/')[0] ?? '';
  switch (family) {
    case 'learning': return 'learning';
    case 'idea': return 'idea';
    case 'config': return 'config';
    case 'highlight': return 'highlight';
    case 'skills': return 'skill';
    case 'records': return 'record';
    default: return 'memory';
  }
}

export function kindOf(input: {
  readonly memoryKey?: string | null | undefined;
  readonly knowledgeRole: 'resource' | 'memory' | 'project' | 'skill';
  readonly contentKind?: string | undefined;
}): KnowledgeKind {
  if (input.knowledgeRole === 'project') return 'record';
  if (input.knowledgeRole === 'skill') return 'skill';
  if (input.knowledgeRole === 'resource') return 'resource';
  return kindOfKey(input.memoryKey);
}

// The Library tree (FRONT-02 §7.3). Families are the fixed folders the rail
// shows, always, with live counts; folders are the next segments under the
// open path; leaves are the items whose parent is exactly the open path.
export const LIBRARY_FAMILIES = ['learning', 'idea', 'config', 'highlight', 'skills', 'records', 'vaults', 'other'] as const;
export type LibraryFamily = typeof LIBRARY_FAMILIES[number];

// The families whose bare key in a record's text is a link (Move 217, slice
// LK1): the named families of the Library, and `project`, `knowledge` and
// `note`, which the dev census of 2026-10-03 found in citations. A key of
// another family is a link only when the writer puts it in `[[key]]`.
export const CITED_KEY_FAMILIES: readonly string[] = [
  ...LIBRARY_FAMILIES.filter((family) => family !== 'vaults' && family !== 'other'),
  'project', 'knowledge', 'note',
];

export type LibraryLeaf = {
  readonly kind: KnowledgeKind;
  // Where the leaf sits in the tree. A memory outside the known families sits
  // under other/ at its own path, so this is not the memory's own key.
  readonly key: string;
  // The memory's own key, when it has one (2026-09-12). The tree key above is
  // for placing a leaf; this is for opening it, and the two differ for every
  // memory the families do not name.
  readonly memoryKey: string | null;
  readonly artifactId: string;
  readonly title: string;
  readonly preview: string;
  readonly date: string;
  readonly creatorPrincipal: string;
  readonly memoryType: string | null;
};

export type LibraryTree = {
  readonly families: readonly { readonly family: LibraryFamily; readonly count: number }[];
  readonly folders: readonly { readonly name: string; readonly path: string; readonly count: number }[];
  readonly leaves: readonly LibraryLeaf[];
};

// A memory-key path: empty for the root, else a key prefix ending in '/'.
const PATH_GRAMMAR = /^[a-z0-9][a-z0-9._/-]{0,159}\/$/u;
export function isLibraryPath(path: string): boolean {
  return path === '' || PATH_GRAMMAR.test(path);
}

// The family of a tree key: its first segment when the list names it, else other.
export function familyOf(key: string): LibraryFamily {
  const first = key.split('/')[0] ?? '';
  return (LIBRARY_FAMILIES as readonly string[]).includes(first) && first !== 'other' ? first as LibraryFamily : 'other';
}

// A note of a person's vault sits under vaults/<vault>/ at its own path
// (owner, 2026-09-26: a vault named "docs" was nowhere in the Library). The
// tree and the front share one key grammar, lower case and `._/-`, so each
// segment is written in it; an Obsidian path keeps its folders. A path the
// grammar cannot hold whole goes flat under the vault, named by a hash of
// its path, so the address stays when the note is edited. Nine characters
// stay free under the front's 200 for the suffix a collision adds.
const LEAF_KEY_MAXIMUM = 191;
const LEAF_PATH_MAXIMUM = 160;

function keySegment(segment: string): string {
  return segment.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9._-]+/gu, '-').replace(/^[-._]+|[-._]+$/gu, '');
}

// A segment whose name, without its extension, keeps nothing cannot stand
// for its note: 'メモ.md' would become 'md', and every such note would share it.
function keptName(segment: string): boolean {
  return keySegment(segment.replace(/\.[^.]*$/u, '')) !== '';
}

export function vaultLeafKey(folder: string, relativePath: string): string {
  const parts = relativePath.split('/');
  const key = `vaults/${folder}/${parts.map(keySegment).join('/')}`;
  const parent = key.slice(0, key.lastIndexOf('/') + 1);
  if (!parts.every(keptName) || key.length > LEAF_KEY_MAXIMUM || parent.length > LEAF_PATH_MAXIMUM) {
    return `vaults/${folder}/n-${sha256Hex(relativePath).slice(0, 12)}`;
  }
  return key;
}

// The folder a vault's notes sit in. A person's own vault is its name. A vault
// another person shared adds `.shared-` and a code of its owner, so it never
// merges into the reader's own vault of the same name.
export function vaultFolder(vault: string, owner: string, reader: string): string {
  return owner === reader ? vault : `${vault}.shared-${sha256Hex(owner).slice(0, 6)}`;
}

// Two notes can write to one key, as 'Plan.md' and 'plan.md' do; each then
// takes a code of its own path, so every note has its own key, and keeps it.
export function distinctVaultKeys<T extends { readonly key: string; readonly relativePath: string }>(notes: readonly T[]): readonly T[] {
  const seen = new Map<string, number>();
  for (const note of notes) seen.set(note.key, (seen.get(note.key) ?? 0) + 1);
  return notes.map((note) => ((seen.get(note.key) ?? 0) > 1
    ? { ...note, key: `${note.key}-${sha256Hex(note.relativePath).slice(0, 8)}` } : note));
}

// Where a memory sits in the tree (topic map, owner, 2026-09-28). A key of a
// named family stays at itself, and so does a key under other/. Every other
// key sits under other/ at its own path with its folders kept, so other/
// shows the folders its writers chose: project/mana/x sits at
// other/project/mana/x. vaults/ holds imported notes only, so a memory keyed
// there sits under other/ as well, at other/vaults/... (Library review,
// 2026-09-26): it would otherwise sit in a person's own vault folder, beside
// their notes. An unkeyed memory is the leaf other/<artifactId>, and a key of
// one segment is a leaf of other/ itself. When the parent of the filed key
// breaks the path grammar, or the key has an empty segment (the key grammar
// accepts project/mana/, project//x, learning//x, and other//x), the key goes
// flat under other/, with a dot for each slash, so every leaf has a parent
// that a person can open and a name that a person can read. A key that is a
// family name alone (learning, highlight) is a leaf of other/ itself too: the
// family path cannot list it, so it would count in its family and show
// nowhere in it (topic map review, 2026-09-29). familySql gives the same
// family in SQL.
export function libraryKey(memoryKey: string | null, artifactId: string): string {
  if (memoryKey === null) return `other/${artifactId}`;
  const flat = `other/${memoryKey.replaceAll('/', '.')}`;
  const whole = memoryKey.includes('/') && !memoryKey.split('/').includes('');
  const family = familyOf(memoryKey);
  if (memoryKey.startsWith('other/') || (family !== 'other' && family !== 'vaults')) return whole ? memoryKey : flat;
  const filed = `other/${memoryKey}`;
  return whole && isLibraryPath(filed.slice(0, filed.lastIndexOf('/') + 1)) ? filed : flat;
}

// The tree key of an item that is not a vault note: a record under
// records/<key>, a skill under skills/<key>, and a memory at its own key
// or under other/ (libraryKey). A vault note takes vaultLeafKey, because its
// folder depends on the reader.
export function leafKeyOf(item: {
  readonly recordKey: string | null;
  readonly skillKey: string | null;
  readonly memoryKey: string | null;
  readonly artifactId: string;
}): string {
  if (item.recordKey !== null) return `records/${item.recordKey}`;
  if (item.skillKey !== null) return `skills/${item.skillKey}`;
  return libraryKey(item.memoryKey, item.artifactId);
}

export function libraryTree(input: { readonly leaves: readonly LibraryLeaf[]; readonly path: string }): LibraryTree {
  const counts = new Map<LibraryFamily, number>(LIBRARY_FAMILIES.map((family) => [family, 0]));
  const folders = new Map<string, number>();
  const leaves: LibraryLeaf[] = [];
  for (const leaf of input.leaves) {
    const family = familyOf(leaf.key);
    counts.set(family, (counts.get(family) ?? 0) + 1);
    if (!leaf.key.startsWith(input.path)) continue;
    const rest = leaf.key.slice(input.path.length);
    const slash = rest.indexOf('/');
    if (slash < 0) leaves.push(leaf);
    else {
      const name = rest.slice(0, slash);
      folders.set(name, (folders.get(name) ?? 0) + 1);
    }
  }
  return {
    families: LIBRARY_FAMILIES.map((family) => ({ family, count: counts.get(family) ?? 0 })),
    folders: [...folders.entries()]
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([name, count]) => ({ name, path: `${input.path}${name}/`, count })),
    // Two leaves can share one tree key (a memory keyed project/x and one keyed
    // other/project/x), so the artifact id orders them.
    leaves: [...leaves].sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1
      : left.artifactId < right.artifactId ? -1 : left.artifactId > right.artifactId ? 1 : 0)),
  };
}
