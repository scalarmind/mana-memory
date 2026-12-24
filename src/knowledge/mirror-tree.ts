// The writer of the knowledge mirror: one Markdown tree into a folder that a
// person may also use. The manifest records the hash of each file that Mana
// wrote, so an export knows a file it wrote from a file of the person, and a
// file it wrote from one that the person changed since. It writes the plan
// first, then each file (mirror-place.ts), then the manifest: an export that
// stops in the middle leaves whole files, and the next one goes on from there.
import { mkdir, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { mirrorHash, MirrorPlace, readPlain, standingUnder } from './mirror-place.ts';
import { MIRROR_MANIFEST, parseMirrorManifest, renderMirrorManifest, type MirrorFile, type MirrorManifest } from './mirror.ts';

// What an export may write over, beside a file it wrote and nobody changed:
// nothing, its own files that a person changed, or any file at a mirror path.
export type MirrorOverwrite = 'never' | 'edited' | 'any';

export type KeptFile = { readonly path: string; readonly reason: 'edited' | 'not_mana' };

export type MirrorWrite = {
  readonly written: number; readonly unchanged: number; readonly removed: number;
  readonly kept: readonly KeptFile[];
};

async function readManifest(root: string): Promise<MirrorManifest | null> {
  const text = await readPlain(join(root, MIRROR_MANIFEST));
  if (text !== null) return parseMirrorManifest(text.toString('utf8'));
  if ((await readdir(root)).includes(MIRROR_MANIFEST)) throw new Error(`The mirror manifest ${MIRROR_MANIFEST} is not a file.`);
  return null;
}

// The checks that need no export: the folder is Mana's already, or it is
// empty. Entries whose name starts with a dot (a Git repository, a Finder
// file, the settings of an editor) do not count.
export async function openMirrorFolder(input: {
  readonly directory: string;
  // Two stores never share one folder: each would remove the files of the other.
  readonly store?: string;
  readonly adopt?: boolean;
  readonly create: boolean;
}): Promise<{ readonly root: string; readonly manifest: MirrorManifest | null }> {
  if (input.create) await mkdir(input.directory, { recursive: true });
  const root = await realpath(input.directory);
  const manifest = await readManifest(root);
  if (manifest !== null) {
    if (manifest.store !== input.store) throw new Error(`The folder ${input.directory} holds the export of another Mana store. Choose another folder.`);
    return { root, manifest };
  }
  if (input.adopt !== true && (await readdir(root)).some((name) => !name.startsWith('.'))) {
    throw new Error(`The directory ${input.directory} is not empty and has no ${MIRROR_MANIFEST}.`);
  }
  return { root, manifest };
}

// The paths of `expected` whose file is there and whose hash is the one that
// the manifest records: an export needs no text for them.
export async function presentPaths(
  root: string, manifest: MirrorManifest | null, expected: ReadonlyMap<string, string>,
): Promise<ReadonlySet<string>> {
  const standing = standingUnder(root);
  const present = new Set<string>();
  for (const [path, hash] of expected) {
    if (manifest?.files[path] === hash && manifest.pending?.[path] === undefined && await standing(path) === 'file') present.add(path);
  }
  return present;
}

export async function writeMirrorTree(input: {
  readonly root: string;
  readonly manifest: MirrorManifest | null;
  readonly files: readonly MirrorFile[];
  // Files whose text the caller did not read, because nothing changed: each
  // stays when it is there with the hash that the manifest records.
  readonly same?: ReadonlySet<string>;
  readonly store?: string;
  readonly overwrite: MirrorOverwrite;
  // True takes a file whose recorded hash is the planned one as unchanged
  // when it is there, with no read: a large store, and a file that a cloud
  // folder keeps online only.
  readonly trustManifest?: boolean;
  // Files that this export has no text for and that stay as they are.
  readonly leave?: ReadonlySet<string>;
  // For a test: what another program does between a check and the step after it.
  readonly between?: (path: string) => Promise<void>;
}): Promise<MirrorWrite> {
  const { root } = input;
  const place = new MirrorPlace(root, input.between);
  const known: Readonly<Record<string, string | null>> = input.manifest?.files ?? {};
  const pending: Readonly<Record<string, string>> = input.manifest?.pending ?? {};
  const planned = new Map(input.files.map((file) => [file.path, { content: file.content, sha256: mirrorHash(file.content) }]));
  const standing = standingUnder(root);
  const kept: KeptFile[] = [];
  const held: Record<string, string | null> = {};
  const writes: string[] = [];
  const removals: string[] = [];
  let unchanged = 0;
  for (const path of input.same ?? []) {
    held[path] = known[path] ?? null;
    unchanged += 1;
  }
  // The hashes of the file that Mana wrote at a path, or 'any' where the
  // caller lets the export write over every plain file.
  const accepted = (path: string): ReadonlySet<string> | 'any' => {
    const mine = path in known || path in pending;
    if (input.overwrite === 'any' || (mine && (input.overwrite === 'edited' || known[path] === null))) return 'any';
    // An empty file holds no work of the person: a machine that stopped can leave one.
    return new Set(mine ? [known[path], pending[path], mirrorHash('')].filter((hash) => typeof hash === 'string') : []);
  };
  // Whether Mana may change the file at a path that it does not find as planned.
  const state = async (path: string, wanted?: { readonly content: string; readonly sha256: string }): Promise<'same' | 'ours' | KeptFile['reason']> => {
    const mine = path in known || path in pending;
    const current = await readPlain(join(root, path));
    if (current === null) return 'not_mana';
    const hash = mirrorHash(current);
    if (mine && hash === wanted?.sha256) return 'same';
    const accept = accepted(path);
    if (accept === 'any' || accept.has(hash)) return 'ours';
    // A disk with no hard links can hold the start of a text that a stopped export wrote.
    if (path in pending && wanted !== undefined && Buffer.from(wanted.content).subarray(0, current.byteLength).equals(current)) {
      started.set(path, hash);
      return 'ours';
    }
    return mine ? 'edited' : 'not_mana';
  };
  const started = new Map<string, string>();
  for (const [path, file] of planned) {
    // A key can hold `.md`, so one name can need another file as its folder.
    const under = path.split('/').some((_part, index, parts) => index > 0 && planned.has(parts.slice(0, index).join('/')));
    const found = under ? 'other' : await standing(path);
    if (found === 'other') {
      kept.push({ path, reason: 'not_mana' });
      continue;
    }
    if (found === 'absent') {
      writes.push(path);
      continue;
    }
    const verdict = input.trustManifest === true && known[path] === file.sha256 && !(path in pending)
      ? 'same' : await state(path, file);
    if (verdict === 'same') {
      unchanged += 1;
      held[path] = file.sha256;
    } else if (verdict === 'ours') writes.push(path);
    else {
      kept.push({ path, reason: verdict });
      if (verdict === 'edited') held[path] = known[path] ?? pending[path] ?? null;
    }
  }
  for (const path of new Set([...Object.keys(known), ...Object.keys(pending)])) {
    if (planned.has(path) || input.same?.has(path) === true) continue;
    const found = await standing(path);
    if (found !== 'file') continue;
    if (input.leave?.has(path) === true) {
      held[path] = known[path] ?? pending[path] ?? null;
      continue;
    }
    const verdict = await state(path);
    if (verdict === 'ours' || verdict === 'same') removals.push(path);
    else {
      kept.push({ path, reason: verdict });
      held[path] = known[path] ?? pending[path] ?? null;
    }
  }
  const store = input.store === undefined ? {} : { store: input.store };
  const writeManifest = async (manifest: MirrorManifest): Promise<void> => {
    const text = renderMirrorManifest({ ...store, ...manifest });
    const current = await readPlain(join(root, MIRROR_MANIFEST));
    if (current?.toString('utf8') === text) return;
    if (!await place.remove(MIRROR_MANIFEST, 'any') || !await place.create(MIRROR_MANIFEST, text)) {
      throw new Error(`The mirror manifest ${MIRROR_MANIFEST} cannot be written.`);
    }
  };
  // The file changed, or its folder did, after the look above: it stays.
  const inTheWay = (path: string): void => {
    const reason = path in known || path in pending ? 'edited' : 'not_mana';
    kept.push({ path, reason });
    if (reason === 'edited') held[path] = known[path] ?? pending[path] ?? null;
  };
  let written = 0;
  let removed = 0;
  await place.clear();
  if (writes.length > 0 || removals.length > 0) {
    const before: Record<string, string | null> = { ...held };
    for (const path of [...writes, ...removals]) if (path in known) before[path] = known[path] ?? null;
    await writeManifest({ files: before, pending: Object.fromEntries(writes.map((path) => [path, planned.get(path)?.sha256 ?? ''])) });
    for (const path of writes) {
      const file = planned.get(path);
      if (file === undefined) continue;
      const accept = accepted(path);
      const start = started.get(path);
      const free = await place.remove(path, accept === 'any' || start === undefined ? accept : new Set([...accept, start]));
      if (!free || !await place.create(path, file.content)) {
        inTheWay(path);
        continue;
      }
      held[path] = file.sha256;
      written += 1;
    }
    for (const path of removals) {
      if (!await place.remove(path, accepted(path))) {
        inTheWay(path);
        continue;
      }
      removed += 1;
      await place.removeEmptyFolders(path);
    }
  }
  await writeManifest({ files: held });
  await place.clear();
  return { written, unchanged, removed, kept };
}
