// Mana Memory: the copy of the store before an upgrade, and the way back to it.
// An upgrade changes the store, and the earlier version cannot open it again.
// No command here deletes a store: it moves a folder aside and says where. Each
// one runs with the store closed, and can be run again after it stopped halfway.
// The backup of the store as one file, and its way back, are here too, for the same lock.
import { spawn, type StdioOptions } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { constants, type Dirent } from 'node:fs';
import { chmod, cp, lstat, mkdir, open, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { shellWord } from '../mcp/connect-prompt.ts';
import { unknownMigrationIds, withStoreLocked } from '../storage/database.ts';
import { CANONICAL_MIGRATIONS } from '../storage/migrations.ts';
import { assertPrivateStateDirectory } from '../storage/state-directory.ts';

export type StoreCopyResult = { readonly ok: boolean; readonly lines: readonly string[] };

// What the copy holds: when it was made, the migrations of its store, and the
// last migration of the version that it was made for.
type CopyNote = { readonly at: string; readonly applied: readonly string[]; readonly for: string };

const LOCK = 'pglite.mana.lock';
// The folder of a restore that runs. No person gives a folder such a name.
const UNPACKED = /^unfinished-restore-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/u;
const KNOWN = CANONICAL_MIGRATIONS.map((migration) => migration.id);
const THIS_VERSION = KNOWN.at(-1) as string;

const present = async (path: string): Promise<boolean> => lstat(path).then(() => true, (error: unknown) => {
  if (['ENOENT', 'ENOTDIR'].includes((error as { code: string }).code)) return false;
  throw error;
});

// The migrations that a store has, read with no change to it. The caller holds its lock.
async function appliedIn(store: string): Promise<readonly string[]> {
  const folder = join(store, 'pglite');
  // PGlite would make a new database in a folder that has none.
  if (!await present(join(folder, 'PG_VERSION'))) throw new Error(`There is no Mana Memory database in ${folder}.`);
  const { PGlite } = await import('@electric-sql/pglite');
  const database = new PGlite(folder);
  try {
    await database.waitReady;
    return (await database.query<{ readonly id: string }>('SELECT id FROM canon.schema_migration ORDER BY id')).rows.map((row) => row.id);
  } finally {
    await database.close();
  }
}

const isCurrent = (applied: readonly string[]): boolean => KNOWN.every((id) => applied.includes(id));
const same = (one: readonly string[], other: readonly string[]): boolean => one.join('\n') === other.join('\n');

// The folders of one store. All copies are in one folder beside it.
async function placesOf(stateDirectory: string) {
  const root = await realpath(stateDirectory).catch(() => resolve(stateDirectory));
  const copies = join(dirname(root), `${basename(root)}-copies`);
  const copy = join(copies, 'before-upgrade');
  return {
    root, copies, copy, held: join(copy, 'store'), note: join(copy, 'copy.json'),
    aside: join(copies, `aside-${new Date().toISOString().replace(/[:.]/gu, '-')}`),
  };
}

// The copy gets its name when it is whole, so a copy that has a note is a good one.
async function readNote(places: { readonly note: string; readonly held: string }): Promise<CopyNote | undefined> {
  if (!await present(places.note) || !await present(join(places.held, 'pglite', 'PG_VERSION'))) return undefined;
  return JSON.parse(await readFile(places.note, 'utf8')) as CopyNote;
}

// A whole copy of a store, or nothing, as `unfinished` of the copies folder. The caller names it.
async function copyFolder(from: string, copies: string): Promise<string> {
  const part = join(copies, 'unfinished');
  await mkdir(copies, { recursive: true, mode: 0o700 });
  await rm(part, { recursive: true, force: true });
  await mkdir(part, { mode: 0o700 });
  try {
    await cp(from, join(part, 'store'), {
      recursive: true, preserveTimestamps: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE,
      // A lock or a socket belongs to a process, not to the store.
      filter: async (path) => !basename(path).startsWith(LOCK) && !(await lstat(path)).isSocket(),
    });
  } catch (error) {
    await rm(part, { recursive: true, force: true });
    throw error;
  }
  return part;
}

// tar reads or writes the backup as an open file and never by its name: GNU tar
// takes a name with a colon as a file of another machine.
async function tar(args: readonly string[], stdio: StdioOptions, names?: string): Promise<void> {
  // On a Mac, tar adds files of its own without this variable.
  const child = spawn('tar', args, { stdio, env: { ...process.env, COPYFILE_DISABLE: '1' } });
  // A tar that ends early closes its input; its exit code says the rest.
  child.stdin?.on('error', () => undefined);
  child.stdin?.end(names);
  const [code] = await once(child, 'close') as [number | null];
  if (code !== 0) throw new Error(`tar stopped before the end (${code ?? 'killed'}).`);
}

// The names in a folder, each a plain file or a folder. A link leads out of the
// store: tar keeps the link and not what it leads to, and a restore that follows
// one changes a folder that is not its own.
async function plainNames(folder: string, shown: (name: string) => string, step: string, isLeftOut: (entry: Dirent) => boolean = () => false): Promise<readonly string[]> {
  const names: string[] = [];
  for (const entry of await readdir(folder, { recursive: true, withFileTypes: true })) {
    if (isLeftOut(entry)) continue;
    const name = relative(folder, join(entry.parentPath, entry.name));
    if (!entry.isFile() && !entry.isDirectory()) throw new Error(`${shown(name)} is ${entry.isSymbolicLink() ? 'a link' : 'not a plain file or a folder'}. ${step}`);
    names.push(name);
  }
  return names;
}

// The names in the store of this machine. A lock or a socket belongs to a process, not to the store.
const storeNames = async (root: string): Promise<readonly string[]> => plainNames(root, (name) => join(root, name),
  'Put the file or the folder itself in its place, then try again.', (entry) => entry.name.startsWith(LOCK) || entry.isSocket());

async function refuseLinkedStore(stateDirectory: string): Promise<void> {
  if (!(await lstat(stateDirectory)).isSymbolicLink()) return;
  throw new Error(`${stateDirectory} is a link. Name the folder that it leads to: --state ${shellWord(await realpath(stateDirectory))}`);
}

// The path that a backup gets. A link stays, and the file that it names is replaced.
async function backupPath(file: string, root: string): Promise<string> {
  const path = await present(file) ? await realpath(file) : join(await realpath(dirname(resolve(file))), basename(file));
  if (await present(path) && !(await lstat(path)).isFile()) throw new Error(`${path} is not a file. Name a file for the backup.`);
  if (path.startsWith(root + sep)) throw new Error('The backup cannot be in the folder of the store. Name a file in another place.');
  return path;
}

// Writes the store as one compressed file: to `file`, or to standard output for
// Docker, where the file is on the machine and this program is not. The lock keeps
// every other command out until the last byte: "docker compose exec" also reaches
// the container that makes the backup, and a store that opens under a bare tar
// gives a file that never opens again. The store opens here first, so a backup of
// a store that does not open is refused too. A named file gets its name when it is
// whole, and only its owner can read it. The answer is its path.
export async function backUpStore(stateDirectory: string, file?: string): Promise<string | undefined> {
  await assertPrivateStateDirectory(stateDirectory);
  await refuseLinkedStore(stateDirectory);
  const { root } = await placesOf(stateDirectory);
  const path = file === undefined ? undefined : await backupPath(file, root);
  return withStoreLocked(join(root, 'pglite'), async () => {
    if (!(await storeNames(root)).includes('blobs')) throw new Error(`The folder with the texts of the memories is not there: ${join(root, 'blobs')}.`);
    await appliedIn(root);
    // tar gets each name and not the folder: a command that is refused makes a file
    // there for a moment, and tar counts that as a change of the folder that it reads.
    const names = await storeNames(root);
    // The marks that a Mac puts on each file say nothing to another machine, and its tar would warn for each one.
    const bare = process.platform === 'darwin' ? ['--no-xattrs'] : [];
    const write = async (to: number | 'inherit') => tar(['-C', dirname(root), ...bare, '--no-recursion', '-czf', '-', '--null', '-T', '-'],
      ['pipe', to, 'inherit'], ['', ...names].map((name) => `./${join(basename(root), name)}\0`).join(''));
    if (path === undefined) {
      await write('inherit');
      return undefined;
    }
    const part = `${path}.unfinished`;
    await rm(part, { force: true });
    try {
      const written = await open(part, 'wx', 0o600);
      try {
        await write(written.fd);
        await written.sync();
      } finally {
        await written.close();
      }
      const whole = await open(part);
      try { await tar(['-tzf', '-'], [whole.fd, 'ignore', 'inherit']); } finally { await whole.close(); }
      await rename(part, path);
    } catch (error) {
      await rm(part, { force: true });
      throw error;
    }
    return path;
  });
}

// Removes the folder of a restore, and says if it is gone. A file that another
// program made can hold folders that their owner cannot write in, and nothing
// can be deleted from them. A link in the folder is not followed.
async function discard(unpacked: string): Promise<boolean> {
  const unlock = async (folder: string): Promise<void> => {
    await chmod(folder, 0o700);
    for (const entry of await readdir(folder, { withFileTypes: true })) if (entry.isDirectory()) await unlock(join(folder, entry.name));
  };
  return unlock(unpacked).then(async () => rm(unpacked, { recursive: true, force: true })).then(() => true, () => false);
}

// Puts the store of a backup in place: from `file`, or from standard input. The
// store that is there stays until the one of the file is whole and opens, and then
// it moves aside. The folder in the file has the name of the store that it came
// from (".mana-memory", or "store" with Docker), and any name is good.
export async function restoreStore(stateDirectory: string, file?: string): Promise<readonly string[]> {
  const places = await placesOf(stateDirectory);
  const putIn = async (aside?: string): Promise<readonly string[]> => {
    await mkdir(places.copies, { recursive: true, mode: 0o700 });
    const part = join(places.copies, `unfinished-restore-${randomUUID()}`);
    await mkdir(part, { mode: 0o700 });
    try {
      const from = file === undefined ? undefined : await open(file);
      try {
        await tar(['-C', part, '--no-same-owner', '-xzf', '-'], [from?.fd ?? 'inherit', 'inherit', 'inherit']);
      } finally {
        await from?.close();
      }
      await plainNames(part, (name) => `In this file, ${name}`, 'A file of "mana store backup" holds none: make the backup again with it.');
      const [name, ...others] = await readdir(part);
      const store = join(part, name ?? '');
      if (name === undefined || others.length > 0 || !await present(join(store, 'pglite', 'PG_VERSION')) || !await present(join(store, 'blobs'))) throw new Error('This file is not a backup of Mana Memory.');
      await chmod(store, 0o700);
      // A file that another program made can hold a lock.
      for (const entry of await readdir(store)) if (entry.startsWith(LOCK)) await rm(join(store, entry), { force: true });
      const [unknown] = unknownMigrationIds(await appliedIn(store), CANONICAL_MIGRATIONS);
      if (unknown !== undefined) throw new Error(`This backup is of a newer version of Mana Memory, and this version cannot open it (${unknown}). Install the newer version, then restore the backup with it.`);
      if (aside !== undefined) await rename(places.root, aside);
      try {
        await rename(store, places.root);
      } catch (error) {
        if (aside !== undefined) await rename(aside, places.root);
        throw error;
      }
    } catch (error) {
      if (await discard(part)) throw error;
      throw new Error(`${error instanceof Error ? error.message : 'The restore failed.'} What was unpacked could not be deleted. Delete it: ${part}`, { cause: error });
    }
    await discard(part);
    return ['The store of the backup is in place.', ...aside === undefined ? [] : [`The store that you had until now is in ${aside}.`]];
  };
  if (!await present(places.root)) return putIn();
  await refuseLinkedStore(stateDirectory);
  await assertPrivateStateDirectory(places.root);
  return withStoreLocked(join(places.root, 'pglite'), async () => {
    // A link that leads to a place beside the store leads nowhere from the folder aside.
    await storeNames(places.root);
    // A restore that was killed left all the texts there. Only one with this lock can end well.
    const left: string[] = [];
    for (const entry of await readdir(places.copies, { withFileTypes: true }).catch(() => [])) {
      if (!entry.isDirectory() || !UNPACKED.test(entry.name)) continue;
      const folder = join(places.copies, entry.name);
      if (!await discard(folder)) left.push(`An earlier restore that did not end left a folder that could not be deleted. Delete it: ${folder}`);
    }
    const lines = [...await putIn(places.aside), ...left];
    for (const name of await readdir(places.aside)) if (name.startsWith(LOCK)) await rm(join(places.aside, name), { force: true });
    return lines;
  });
}

export async function copyStore(stateDirectory: string): Promise<StoreCopyResult> {
  await assertPrivateStateDirectory(stateDirectory);
  const places = await placesOf(stateDirectory);
  return withStoreLocked(join(places.root, 'pglite'), async () => {
    const applied = await appliedIn(places.root);
    const note = await readNote(places);
    const stays = note === undefined ? [] : [`The copy from before the upgrade stays as it is: ${places.copy} (${note.at}).`];
    if (isCurrent(applied)) return { ok: true, lines: ['This version already opened the store, so there is nothing to copy.', ...stays] };
    // An upgrade that stopped halfway: the copy is the only store of the earlier version.
    if (note !== undefined && note.for === THIS_VERSION && !same(note.applied, applied)) {
      return { ok: true, lines: ['An upgrade of this store began and did not end.', ...stays, 'Go on with the upgrade.'] };
    }
    const part = await copyFolder(places.root, places.copies);
    const made: CopyNote = { at: new Date().toISOString(), applied, for: THIS_VERSION };
    await writeFile(join(part, 'copy.json'), `${JSON.stringify(made, null, 2)}\n`, { mode: 0o600 });
    const older = await present(places.copy);
    if (older) await rename(places.copy, places.aside);
    await rename(part, places.copy);
    return { ok: true, lines: [
      `The store is copied to ${places.copy}.`, ...older ? [`The copy that was there is now ${places.aside}.`] : [], 'Go on with the upgrade.',
    ] };
  });
}

export async function putStoreBack(stateDirectory: string): Promise<StoreCopyResult> {
  const places = await placesOf(stateDirectory);
  const note = await readNote(places);
  // The copy stays too: a new version that opens the store once more changes it again.
  const back = async (from: CopyNote, aside?: string): Promise<readonly string[]> => {
    const part = await copyFolder(places.held, places.copies);
    if (aside !== undefined) await rename(places.root, aside);
    await rename(join(part, 'store'), places.root);
    await rm(part, { recursive: true, force: true });
    return [`The store from before the upgrade is back (${from.at}).`];
  };
  // A way back that stopped between its two moves.
  if (note !== undefined && !await present(places.root)) return { ok: true, lines: await back(note) };
  await assertPrivateStateDirectory(places.root);
  return withStoreLocked(join(places.root, 'pglite'), async () => {
    // With a copy, a store that no longer opens is one more reason to go back.
    const applied = await appliedIn(places.root).catch((error: unknown) => { if (note === undefined) throw error; return []; });
    if (note === undefined ? !isCurrent(applied) : same(note.applied, applied)) {
      return { ok: true, lines: ['The store is the one from before the upgrade. Nothing was moved.'] };
    }
    if (note === undefined) {
      return { ok: false, lines: [`There is no copy from before the upgrade in ${places.copies}. Nothing was moved, and your memories are in the store.`, 'An earlier version cannot open this store. Stay with this version.'] };
    }
    const lines = await back(note, places.aside);
    for (const name of await readdir(places.aside)) if (name.startsWith(LOCK)) await rm(join(places.aside, name), { force: true });
    return { ok: true, lines: [...lines, `The store that you had until now is in ${places.aside}.`] };
  });
}
