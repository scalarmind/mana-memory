// How the mirror writer puts one file in a folder that a person also uses.
// Two rules hold at each step, whatever another program does between two
// steps. No step writes over a file: a new file is made by a link that fails
// when the name is taken, and an old one is first moved aside and compared,
// and it goes back when it is not the file that Mana wrote. No step goes
// through a symbolic link: the real path of the folder is compared before the
// step and after it, and a file made in another place is taken away again.
import { constants, type Stats } from 'node:fs';
import { link, lstat, mkdir, open, readdir, realpath, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';

const TEMPORARY = '.mana-tmp';
const PART = /^[0-9a-f]{16}\.part$/u;
const ASIDE = /^([0-9a-f]{64}|any)\.[0-9a-f]{16}\.old$/u;
// A disk with no hard links (exFAT, some network disks) answers with one of these.
const NO_LINKS = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV', 'EMLINK']);

export type Found = 'absent' | 'file' | 'folder' | 'other';

export function mirrorHash(text: string | Uint8Array): string {
  return createHash('sha256').update(text).digest('hex');
}

export function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

// One form for the names that a disk can take as one: a Mac disk ignores the
// case and the way an accent is stored. It folds a little more than a disk
// does, so a name is refused too often rather than not enough.
export function foldName(name: string): string {
  return name.normalize('NFD').toUpperCase().toLowerCase().normalize('NFC');
}

// What stands at the mirror paths, with one read for each folder and none for
// each file. A link, a file where a folder must be, or a name that differs in
// case or accents only is 'other': the path is then not Mana's.
export function standingUnder(root: string): (path: string) => Promise<Found> {
  type Names = { readonly exact: ReadonlyMap<string, Found>; readonly folded: ReadonlySet<string> };
  const folders = new Map<string, Promise<Names>>();
  const listed = (folder: string): Promise<Names> => {
    const held = folders.get(folder);
    if (held !== undefined) return held;
    const read = readdir(join(root, folder), { withFileTypes: true }).then((entries): Names => ({
      exact: new Map(entries.map((found) => [found.name, found.isFile() ? 'file' : found.isDirectory() ? 'folder' : 'other'])),
      folded: new Set(entries.map((found) => foldName(found.name))),
    }));
    folders.set(folder, read);
    return read;
  };
  const at = async (folder: string, name: string): Promise<Found> => {
    const names = await listed(folder);
    return names.exact.get(name) ?? (names.folded.has(foldName(name)) ? 'other' : 'absent');
  };
  return async (path) => {
    const parts = path.split('/');
    for (let index = 0; index < parts.length - 1; index += 1) {
      const found = await at(parts.slice(0, index).join('/'), parts[index] ?? '');
      if (found !== 'folder') return found === 'absent' ? 'absent' : 'other';
    }
    const found = await at(parts.slice(0, -1).join('/'), parts.at(-1) ?? '');
    return found === 'folder' ? 'other' : found;
  };
}

// The bytes of a regular file, never through a link; null for anything else.
export async function readPlain(path: string): Promise<Buffer | null> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'ELOOP', 'EMLINK', 'ENXIO'].includes(errorCode(error) ?? '')) return null;
    throw error;
  }
  try {
    return (await handle.stat()).isFile() ? await handle.readFile() : null;
  } finally {
    await handle.close();
  }
}

async function entry(path: string): Promise<Stats | null> {
  return lstat(path).catch((error: unknown) => {
    if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') return null;
    throw error;
  });
}

// `root` is a real path, so a folder in it is in place when its real path has
// the same text: no link, and the name in the same case.
async function inPlace(root: string, folder: string): Promise<boolean> {
  const wanted = folder === '.' ? root : join(root, folder);
  return await realpath(wanted).catch(() => null) === wanted;
}

export class MirrorPlace {
  readonly #root: string;
  // For a test: what another program does between the check and the step.
  readonly #between: (path: string) => Promise<void>;

  constructor(root: string, between: (path: string) => Promise<void> = async () => undefined) {
    this.#root = root;
    this.#between = between;
  }

  // Makes a new file. False when the name is taken or the folder is not in
  // place; nothing changed then.
  async create(path: string, content: string): Promise<boolean> {
    const folder = dirname(path);
    const target = join(this.#root, path);
    if (!await this.#makeFolder(folder)) return false;
    const part = await this.#temporary('part');
    await writeFile(part, content, { encoding: 'utf8', flag: 'wx' });
    try {
      if (!await inPlace(this.#root, folder)) return false;
      await this.#between(path);
      try {
        await link(part, target);
      } catch (error) {
        if (['EEXIST', 'ENOENT', 'ENOTDIR', 'ELOOP'].includes(errorCode(error) ?? '')) return false;
        if (!NO_LINKS.has(errorCode(error) ?? '')) throw error;
        return await this.#createDirectly(folder, target, content);
      }
      if (await inPlace(this.#root, folder)) return true;
      // The folder became a link in the middle: the new file is elsewhere.
      const made = await entry(target);
      const mine = await lstat(part);
      if (made !== null && made.ino === mine.ino && made.dev === mine.dev) await unlink(target);
      return false;
    } finally {
      await unlink(part).catch(() => undefined);
    }
  }

  // The same with no hard link: an exclusive open, which fails on a taken
  // name and on a link. A stop in the middle leaves the start of the text.
  async #createDirectly(folder: string, target: string, content: string): Promise<boolean> {
    let handle;
    try {
      handle = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o666);
    } catch (error) {
      if (['EEXIST', 'ENOENT', 'ENOTDIR', 'ELOOP'].includes(errorCode(error) ?? '')) return false;
      throw error;
    }
    try {
      const made = await handle.stat();
      if (!await inPlace(this.#root, folder)) {
        const there = await entry(target);
        if (there !== null && there.ino === made.ino && there.dev === made.dev) await unlink(target);
        return false;
      }
      await handle.writeFile(content, 'utf8');
      return true;
    } finally {
      await handle.close();
    }
  }

  // Takes the file at a path away when `accept` knows its bytes, or any plain
  // file with 'any'. Another file goes back to its name. True when the name
  // is free after it.
  async remove(path: string, accept: ReadonlySet<string> | 'any'): Promise<boolean> {
    const target = join(this.#root, path);
    if (!await inPlace(this.#root, dirname(path))) return await entry(target) === null;
    const current = await readPlain(target);
    if (current === null) return await entry(target) === null;
    const hash = mirrorHash(current);
    if (accept !== 'any' && !accept.has(hash)) return false;
    await this.#between(path);
    const aside = await this.#temporary('old', accept === 'any' ? 'any' : hash);
    try {
      await rename(target, aside);
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return true;
      throw error;
    }
    const moved = await readPlain(aside);
    if (moved !== null && (accept === 'any' || mirrorHash(moved) === hash) && await inPlace(this.#root, dirname(path))) {
      await unlink(aside);
      return true;
    }
    await this.#putBack(aside, target);
    return false;
  }

  // A file of the person that the move took. The name was free a moment ago;
  // when it is taken again, the file stays in the temporary folder, which
  // clear() never removes with a file it does not know.
  async #putBack(aside: string, target: string): Promise<void> {
    const linked = (await lstat(aside)).isFile() && await link(aside, target).then(() => true, () => false);
    if (linked) await unlink(aside);
    else if (await entry(target) === null) await rename(aside, target);
  }

  // The folders that a removal left empty; one with a file stays.
  async removeEmptyFolders(path: string): Promise<void> {
    for (let folder = dirname(path); folder !== '.'; folder = dirname(folder)) {
      if (!await inPlace(this.#root, folder)) return;
      if (!await rmdir(join(this.#root, folder)).then(() => true, () => false)) return;
    }
  }

  // The parts that an export left when it stopped, and the folder they were in.
  async clear(): Promise<void> {
    const folder = join(this.#root, TEMPORARY);
    const held = await entry(folder);
    if (held === null) return;
    if (!held.isDirectory()) throw new Error(`The path ${TEMPORARY} in the folder is not a folder.`);
    for (const name of await readdir(folder)) {
      const aside = ASIDE.exec(name)?.[1];
      const text = aside === undefined || aside === 'any' ? null : await readPlain(join(folder, name));
      if (PART.test(name) || (text !== null && mirrorHash(text) === aside)) await unlink(join(folder, name));
    }
    await rmdir(folder).catch(() => undefined);
  }

  async #temporary(kind: 'part' | 'old', hash?: string): Promise<string> {
    if (!await this.#makeFolder(TEMPORARY)) throw new Error(`The path ${TEMPORARY} in the folder is not a folder.`);
    return join(this.#root, TEMPORARY, `${hash === undefined ? '' : `${hash}.`}${randomBytes(8).toString('hex')}.${kind}`);
  }

  // Makes the missing folders of a path one by one, never through a link.
  async #makeFolder(folder: string): Promise<boolean> {
    if (folder === '.') return inPlace(this.#root, folder);
    const parts = folder.split('/');
    for (let length = 1; length <= parts.length; length += 1) {
      const step = parts.slice(0, length).join('/');
      try {
        await mkdir(join(this.#root, step));
      } catch (error) {
        if (['ENOTDIR', 'ENOENT', 'ELOOP'].includes(errorCode(error) ?? '')) return false;
        if (errorCode(error) !== 'EEXIST') throw error;
      }
      if (!await inPlace(this.#root, step)) return false;
    }
    return true;
  }
}
