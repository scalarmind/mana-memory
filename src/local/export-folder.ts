// Mana Memory: the export folder. The person names one folder. Mana Memory
// makes one folder of its own in it, marks that one with its manifest, and
// writes nowhere else. Each change of a memory writes the Markdown files
// there again (mirror-tree.ts and mirror-place.ts own the rules on files that
// Mana did not write). A change never waits for
// the export and never fails with it: the last result is kept in the state
// directory, and `export status` shows it.
//
// In a container the folder is a mount, so its setting is the variable that
// names the mount in compose.yaml and not the settings file.
import { AsyncLocalStorage } from 'node:async_hooks';
import { lstat, mkdir, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { mirrorHash } from '../knowledge/mirror-place.ts';
import { openMirrorFolder, presentPaths, writeMirrorTree, type KeptFile } from '../knowledge/mirror-tree.ts';
import { writePrivateFile } from '../storage/private-file.ts';
import type { ExportedMemory, ExportMemories } from './export-read.ts';
import { newStoreId, readSettings, writeSettings } from './settings.ts';

export const EXPORT_VARIABLE = 'MANA_EXPORT_FOLDER';
export const CONTAINER_EXPORT_FOLDER = '/export';
// The folder that Mana Memory makes in the one that the person names.
export const EXPORT_TREE = 'Mana Memory';
const STATUS_FILE = 'export-status.json';
const CACHE_FILE = 'export-cache.json';
// Several changes in a row make one export.
const DELAY_MS = 500;
const KEPT_SHOWN = 20;

export const CONTAINER_EXPORT_HINT = `In Docker, set ${EXPORT_VARIABLE} in the .env file next to compose.yaml, then run: docker compose up -d`;

type Environment = Readonly<Record<string, string | undefined>>;

export type ExportFolder = {
  // The folder that the person named, for this process and for the person.
  readonly path: string; readonly shown: string;
  readonly inContainer: boolean;
};

export type ExportStatus = {
  readonly folder: string;
  readonly at: string;
  readonly memories: number;
  readonly restricted: number;
  readonly keptCount: number;
  readonly kept: readonly KeptFile[];
  // The last export failed: the counts above are of the last good one.
  readonly problem?: string;
};

export function isContainer(environment: Environment = process.env): boolean {
  return environment['MANA_IN_CONTAINER'] === '1';
}

export async function exportFolderOf(stateRoot: string, environment: Environment = process.env): Promise<ExportFolder | null> {
  if (isContainer(environment)) {
    const shown = environment[EXPORT_VARIABLE]?.trim() ?? '';
    return shown === '' ? null : { path: CONTAINER_EXPORT_FOLDER, shown, inContainer: true };
  }
  const path = (await readSettings(stateRoot)).exportFolder;
  return path === undefined ? null : { path, shown: path, inContainer: false };
}

export async function readExportStatus(stateRoot: string): Promise<ExportStatus | null> {
  try {
    return JSON.parse(await readFile(join(stateRoot, STATUS_FILE), 'utf8')) as ExportStatus;
  } catch {
    // The status is derived: the next export writes it again.
    return null;
  }
}

// One sentence that says what to do, for the failures a person can repair.
export function exportProblem(error: unknown, folder: Pick<ExportFolder, 'shown' | 'inContainer'>, platform: string = process.platform): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'ENOENT' && folder.inContainer) return `The container has no folder at ${CONTAINER_EXPORT_FOLDER}. Mount ${folder.shown} there, as compose.yaml does.`;
  if (code === 'ENOENT') return `The export folder ${folder.shown} is missing. Connect its disk or create it again.`;
  if (code === 'EROFS') return `The export folder ${folder.shown} is read-only.`;
  if ((code === 'EACCES' || code === 'EPERM') && folder.inContainer) return `The container cannot write to ${folder.shown}. Give its user (uid 1000) write access to the folder.`;
  if (code === 'EPERM' && platform === 'darwin') return `macOS does not let Mana Memory write to ${folder.shown}. Allow node in System Settings > Privacy & Security > Files and Folders, or choose a folder outside Documents, Desktop and iCloud Drive.`;
  if (code === 'EACCES' || code === 'EPERM') return `Mana Memory may not write to the export folder ${folder.shown}.`;
  if (code === 'ENOSPC' || code === 'EDQUOT') return `The disk of the export folder ${folder.shown} is full.`;
  return error instanceof Error ? error.message.replaceAll(folder.inContainer ? CONTAINER_EXPORT_FOLDER : '\0', folder.shown) : 'The export failed.';
}

// Reads the memories; `last` names those whose files are in place.
type Reader = (last?: ReadonlyMap<string, ExportedMemory>) => Promise<ExportMemories>;

// What the last export wrote, by artifact, so the next one reads only what
// changed. It is derived: without it, an export reads every memory again.
type ExportCache = { readonly folder: string; readonly memories: Readonly<Record<string, ExportedMemory & { readonly sha256: string }>> };

async function readCache(stateRoot: string, folder: ExportFolder): Promise<ExportCache['memories']> {
  try {
    const cache = JSON.parse(await readFile(join(stateRoot, CACHE_FILE), 'utf8')) as ExportCache;
    return cache.folder === treeShown(folder) ? cache.memories : {};
  } catch {
    return {};
  }
}

// One export at a time for each store: a second waits for the first, so two
// windows never write the folder together.
const running = new Map<string, Promise<unknown>>();

async function inTurn<T>(stateRoot: string, action: () => Promise<T>): Promise<T> {
  const next = (running.get(stateRoot) ?? Promise.resolve()).then(action, action);
  running.set(stateRoot, next.catch(() => undefined));
  return next;
}

export function treeShown(folder: Pick<ExportFolder, 'shown'>): string {
  return join(folder.shown, EXPORT_TREE);
}

// The own folder of Mana Memory, made at the first use. One that is there
// must be a real folder with this very name and hold the manifest of this
// store, or be empty.
async function openTree(folder: ExportFolder, store: string): ReturnType<typeof openMirrorFolder> {
  const tree = join(await realpath(folder.path), EXPORT_TREE);
  const notOurs = `${treeShown(folder)} is there and Mana Memory did not make it. Rename it, or choose another folder.`;
  try {
    await mkdir(tree);
  } catch (error) {
    if ((error as { code?: unknown }).code !== 'EEXIST') throw error;
    if (await realpath(tree).catch(() => null) !== tree || !(await lstat(tree)).isDirectory()) throw new Error(notOurs);
  }
  return openMirrorFolder({ directory: tree, store, create: false }).catch((error: unknown) => {
    if (error instanceof Error && error.message.includes('is not empty')) throw new Error(notOurs);
    throw error;
  });
}

async function storeIdOf(stateRoot: string): Promise<string> {
  const settings = await readSettings(stateRoot);
  if (settings.storeId !== undefined) return settings.storeId;
  const storeId = newStoreId();
  await writeSettings(stateRoot, { ...settings, storeId });
  return storeId;
}

async function writeFolder(stateRoot: string, folder: ExportFolder, read: Reader, whole: boolean): Promise<ExportStatus> {
  const previous = await readExportStatus(stateRoot);
  const status = async (held: ExportStatus): Promise<ExportStatus> => {
    await writePrivateFile(join(stateRoot, STATUS_FILE), `${JSON.stringify(held, null, 2)}\n`);
    return held;
  };
  try {
    const store = await storeIdOf(stateRoot);
    // A folder that is gone is not created again: its disk can be away.
    const opened = await openTree(folder, store);
    const cached = Object.entries(whole ? {} : await readCache(stateRoot, folder));
    const present = await presentPaths(opened.root, opened.manifest, new Map(cached.map(([, memory]) => [memory.path, memory.sha256])));
    const held = await read(new Map(cached.filter(([, memory]) => present.has(memory.path))));
    const wrote = await writeMirrorTree({
      ...opened, store, files: held.files, same: new Set([...held.same.values()].map((memory) => memory.path)),
      overwrite: 'never', trustManifest: true, leave: held.leave,
    });
    const keptPaths = new Set(wrote.kept.map((file) => file.path));
    const hashes = new Map([
      ...cached.map(([, memory]) => [memory.path, memory.sha256] as const),
      ...held.files.map((file) => [file.path, mirrorHash(file.content)] as const),
    ]);
    const cache: ExportCache = {
      folder: treeShown(folder),
      memories: Object.fromEntries([...held.same, ...held.read].filter(([, memory]) => !keptPaths.has(memory.path))
        .map(([id, { state, path }]) => [id, { state, path, sha256: hashes.get(path) ?? '' }])),
    };
    await writePrivateFile(join(stateRoot, CACHE_FILE), `${JSON.stringify(cache)}\n`);
    return await status({
      folder: treeShown(folder), at: new Date().toISOString(), memories: held.memories, restricted: held.restricted,
      keptCount: wrote.kept.length, kept: wrote.kept.slice(0, KEPT_SHOWN),
    });
  } catch (error) {
    const last = previous !== null && previous.folder === treeShown(folder) ? previous
      : { at: '', memories: 0, restricted: 0, keptCount: 0, kept: [] };
    return status({ ...last, folder: treeShown(folder), problem: exportProblem(error, folder) });
  }
}

// Null when the person set no folder. `whole` reads every memory again.
export async function exportNow(
  stateRoot: string, read: Reader, whole: boolean, environment: Environment = process.env,
): Promise<ExportStatus | null> {
  return inTurn(stateRoot, async () => {
    const folder = await exportFolderOf(stateRoot, environment);
    return folder === null ? null : writeFolder(stateRoot, folder, read, whole);
  });
}

export async function setExportFolder(
  stateRoot: string, folder: string | null, environment: Environment = process.env,
): Promise<ExportFolder | null> {
  if (isContainer(environment)) {
    throw new Error(CONTAINER_EXPORT_HINT);
  }
  return inTurn(stateRoot, async () => {
    const { exportFolder: _previous, ...settings } = await readSettings(stateRoot);
    if (folder === null) {
      await writeSettings(stateRoot, settings);
      return null;
    }
    const named = folder === '~' || folder.startsWith('~/') ? join(homedir(), folder.slice(1)) : folder;
    if (!isAbsolute(named)) throw new Error('The export folder is an absolute path, such as ~/Documents/Mana.');
    // The folder of Mana Memory itself names the one that holds it.
    const path = basename(resolve(named)) === EXPORT_TREE ? dirname(resolve(named)) : resolve(named);
    const chosen: ExportFolder = { path, shown: path, inContainer: false };
    const storeId = settings.storeId ?? newStoreId();
    try {
      if (await stat(path).then(() => false, (error: unknown) => (error as { code?: unknown }).code === 'ENOENT')) {
        // Only the last folder is created: a mistyped path stays a mistake.
        await stat(dirname(path));
        await mkdir(path);
      }
      const [real, store] = [await realpath(path), await realpath(stateRoot)];
      const tree = join(real, EXPORT_TREE);
      if (within(tree, store) || within(store, tree)) throw new Error('The export folder and the store folder must be apart.');
      await openTree(chosen, storeId);
    } catch (error) {
      throw new Error(exportProblem(error, chosen));
    }
    await writeSettings(stateRoot, { ...settings, storeId, exportFolder: path });
    return chosen;
  });
}

function within(path: string, folder: string): boolean {
  const way = relative(folder, path);
  return way === '' || (way !== '..' && !way.startsWith('../') && !isAbsolute(way));
}

const waiting = new Map<string, { readonly timer: NodeJS.Timeout; readonly start: () => void }>();

// Called after each committed change. The export runs after the answer.
export function noteMemoryChange(stateRoot: string, read: Reader): void {
  const held = waiting.get(stateRoot);
  if (held !== undefined) clearTimeout(held.timer);
  // The export reads the store of the caller, also when settleExports starts it.
  const asCaller = AsyncLocalStorage.snapshot();
  const start = (): void => {
    waiting.delete(stateRoot);
    void asCaller(exportNow, stateRoot, read, false).then((status) => {
      if (status?.problem !== undefined) process.stderr.write(`Mana Memory export: ${status.problem}\n`);
    }, (error: unknown) => {
      process.stderr.write(`Mana Memory export: ${error instanceof Error ? error.message : 'failed'}\n`);
    });
  };
  waiting.set(stateRoot, { timer: setTimeout(start, DELAY_MS), start });
}

// Runs the exports that wait, and returns when none is left. A process that
// closes its store calls it first.
export async function settleExports(): Promise<void> {
  for (const { timer, start } of [...waiting.values()]) {
    clearTimeout(timer);
    start();
  }
  await Promise.all(running.values());
}
