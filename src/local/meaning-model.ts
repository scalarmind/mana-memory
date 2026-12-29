// Mana Memory: the model that turns a text into numbers, so a search can find a
// memory by its meaning. It runs inside Mana Memory, in a worker thread, from
// files on this machine. It opens no connection. A person who has Ollama or
// LM Studio can name a model there instead; those clients refuse any address
// that is not this machine.
//
// There are two models. A new store takes the one of Google, which finds more; the
// one of IBM, Granite, is smaller and faster. Each comes from one pinned revision,
// at the build of the image or with `mana meaning get`, and a file with another SHA-256 is refused: at the fetch,
// and before a process uses it for the first time.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, rename, stat, statfs, unlink, writeFile } from 'node:fs/promises';
import { totalmem } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Worker } from 'node:worker_threads';
import { createEmbeddingProvider, localModelOptionsFromEnvironment } from '../model/local-provider.ts';

export type MeaningModel = {
  // The provider and the model, stored with each vector.
  readonly id: string;
  // `first` says that the text is a question: it goes before the memories that wait.
  embed(text: string, first?: boolean): Promise<readonly number[]>;
  close(): Promise<void>;
};

export type ModelFile = { readonly name: string; readonly from: string; readonly sha256: string; readonly bytes: number };
export type ModelName = 'google' | 'granite';
export type BuiltInModel = {
  readonly name: ModelName;
  readonly title: string;
  readonly id: string;
  readonly folder: string;
  readonly source: string;
  // What the meaning counts beside the words, for one standard deviation. Set on
  // the tuning half of the measure, for each model.
  readonly weight: number;
  // The memory of a machine on which Mana Memory runs with this model, in bytes.
  readonly machine: number;
  readonly files: readonly ModelFile[];
};

export const GRANITE = {
  name: 'granite',
  title: 'Granite Embedding 97M Multilingual R2, by IBM',
  id: 'built-in/granite-embedding-97m-multilingual-r2-q4@54db88c5',
  folder: 'granite-embedding-97m-multilingual-r2-q4',
  source: 'https://huggingface.co/tooape/granite-embedding-97m-multilingual-r2-GBQ4-ONNX/resolve/54db88c5667bd79b4aea24ea6027a7ef45a7bbb5',
  weight: 6,
  machine: 1_500_000_000,
  files: [
    { name: 'model.onnx', from: 'onnx/model_q4.onnx', bytes: 61_249_509, sha256: '66a0d68f2a56b5de8592ad5beeebe22cc230beb323f174ff2f353df0d581c35a' },
    { name: 'tokenizer.json', from: 'tokenizer.json', bytes: 25_301_671, sha256: '51947676cae1f991fa51c6b9a24e14ee5460e5f0b9f692f13bb3159829d1592a' },
  ],
} as const satisfies BuiltInModel;

export const GOOGLE = {
  name: 'google',
  title: 'EmbeddingGemma 2, by Google',
  id: 'built-in/embeddinggemma-2-q4@daa72c51',
  folder: 'embeddinggemma-2-q4',
  source: 'https://huggingface.co/onnx-community/embeddinggemma-2-ONNX/resolve/daa72c51243991dfcaf9f9137d2c573d8f7790c0',
  weight: 14,
  machine: 1_800_000_000,
  files: [
    { name: 'model.onnx', from: 'onnx/model_q4.onnx', bytes: 490_742, sha256: 'f9eeba97acddf139b8ee2ddf04bc30dceafa88de93fadf74d7644e0d61a477a9' },
    { name: 'model_q4.onnx_data', from: 'onnx/model_q4.onnx_data', bytes: 174_028_800, sha256: 'c3975f2d1ab7a1878ae31a7d7a9b7804a827aff3800b60dfceafce21cac3df49' },
    { name: 'tokenizer.json', from: 'tokenizer.json', bytes: 32_170_510, sha256: '4d777ef5bdc1aa36227abdfb77c3e49e7b9c892d16e1b6bda41c393504828be4' },
  ],
} as const satisfies BuiltInModel;

export const BUILT_IN_MODELS: Readonly<Record<ModelName, BuiltInModel>> = { google: GOOGLE, granite: GRANITE };
// A program that is built on these files and names no model fetches Granite, and
// a store that has only the files of Granite uses them.
export const BUILT_IN_MODEL = GRANITE;

export const megabytes = (bytes: number): number => Math.round(bytes / 1_000_000);
export const sizeOf = (model: BuiltInModel): number => model.files.reduce((all, file) => all + file.bytes, 0);

// The memory that this process can have: of the machine, or of its container.
export function machineMemory(): number {
  const limit = process.constrainedMemory();
  return limit > 0 ? Math.min(limit, totalmem()) : totalmem();
}

export function lacksMemory(model: BuiltInModel, memory: number): string | undefined {
  if (memory >= model.machine) return undefined;
  const shown = (bytes: number): string => (bytes / 1e9).toFixed(1);
  return `This machine has ${shown(memory)} GB of memory, and ${model.name === 'google' ? 'the model of Google' : 'Granite'} needs a machine with ${shown(model.machine)} GB.`;
}

const IDLE_MS = 10 * 60_000;
const IMAGE_MODELS = resolve(import.meta.dirname, '../../models');

export function modelFolders(stateRoot: string, model: BuiltInModel = BUILT_IN_MODEL): readonly string[] {
  return [IMAGE_MODELS, join(stateRoot, 'models')].map((folder) => join(folder, model.folder));
}

// What the store remembers of a file whose SHA-256 was right: its size and its
// times. A file with the same ones is not read again. Any write changes a time.
type Checked = Readonly<Record<string, unknown>>;

async function checkFile(path: string, file: ModelFile, checked: Checked): Promise<{ readonly is: 'sound' | 'damaged' | 'unreadable' | 'absent'; readonly stamp: string }> {
  try {
    const { size, mtimeMs, ctimeMs } = await stat(path);
    const stamp = `${size} ${mtimeMs} ${ctimeMs} ${file.sha256}`;
    if (checked[path] === stamp) return { is: 'sound', stamp };
    if (size !== file.bytes) return { is: 'damaged', stamp };
    const hash = createHash('sha256');
    for await (const part of createReadStream(path, { highWaterMark: 1 << 20 })) hash.update(part as Buffer);
    return { is: hash.digest('hex') === file.sha256 ? 'sound' : 'damaged', stamp };
  } catch (error) {
    const { code } = error as { code?: unknown };
    return { is: code === 'ENOENT' ? 'absent' : code === 'EACCES' || code === 'EPERM' ? 'unreadable' : 'damaged', stamp: '' };
  }
}

export async function replaceFile(path: string, content: string | Buffer): Promise<void> {
  // Not a private folder: the image is built by root and read by another user. A
  // store is private by its own folder.
  await mkdir(dirname(path), { recursive: true, mode: 0o755 });
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, content);
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

// The folder whose files are all the pinned ones, or the name of a file that is
// damaged or that this user may not read, or nothing when the model is not here. `again` reads each file whatever the
// store remembers.
export async function findModel(
  stateRoot: string, again = false, files: readonly ModelFile[] = BUILT_IN_MODEL.files, folders: readonly string[] = modelFolders(stateRoot),
): Promise<{ readonly folder?: string; readonly damaged?: string; readonly unreadable?: string }> {
  const memory = join(stateRoot, 'models', 'checked.json');
  const text = await readFile(memory, 'utf8').catch(() => '{}');
  let checked: Checked = {};
  try { checked = JSON.parse(text) as Checked ?? {}; } catch { /* It is written again below. */ }
  let damaged: string | undefined;
  let unreadable: string | undefined;
  for (const folder of folders) {
    const found = await Promise.all(files.map(async (file) => ({ path: join(folder, file.name), name: file.name, ...await checkFile(join(folder, file.name), file, again ? {} : checked) })));
    damaged ??= found.find((file) => file.is === 'damaged')?.name;
    unreadable ??= found.find((file) => file.is === 'unreadable')?.name;
    if (!found.every((file) => file.is === 'sound')) continue;
    // The other model keeps what is known of its files.
    const now = JSON.stringify({ ...checked, ...Object.fromEntries(found.map((file) => [file.path, file.stamp])) });
    // A store that cannot keep it reads the files again at the next start.
    if (now !== text) await replaceFile(memory, now).catch(() => undefined);
    return { folder };
  }
  return damaged !== undefined ? { damaged } : unreadable !== undefined ? { unreadable } : {};
}

// The store refuses to write when less is left on its disk (storage/database.ts).
const ROOM = 64 * 1_024 * 1_024;

// Fetches one built-in model into the store. It says the size and the source
// before the first byte, and what a failure means after it.
export async function getModel(stateRoot: string, model: BuiltInModel, tell: (line: string) => void, fetchImpl: typeof fetch = fetch, free?: number): Promise<void> {
  const folder = modelFolders(stateRoot, model).at(-1) as string;
  const absent = (await Promise.all(model.files.map(async (file) => (await checkFile(join(folder, file.name), file, {})).is === 'sound' ? [] : [file]))).flat();
  if (absent.length === 0) return;
  const size = absent.reduce((all, file) => all + file.bytes, 0);
  const left = free ?? await statfs(stateRoot).then((disk) => disk.bavail * disk.bsize, () => Infinity);
  if (left < size + ROOM) throw new Error(`The model needs ${megabytes(size + ROOM)} MB on the disk of the store, and ${megabytes(left)} MB are free. Nothing was fetched.`);
  tell(`Fetching ${model.title}: ${megabytes(size)} MB, one time, from ${model.source.split('/resolve/')[0]}`);
  tell('Nothing of your store is sent. A file that is not the expected one is not kept.');
  try {
    await fetchModel(folder, fetchImpl, model.files, model.source);
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    throw new Error('The model did not come: huggingface.co cannot be reached, or the connection was lost. The files that came whole are kept. Run the same command again when you have internet.', { cause: error });
  }
}

// Fetches the files of the model that are absent or damaged into `folder`. It
// sends nothing of the store.
export async function fetchModel(
  folder: string, fetchImpl: typeof fetch = fetch, files: readonly ModelFile[] = BUILT_IN_MODEL.files, source: string = BUILT_IN_MODEL.source,
): Promise<void> {
  for (const file of files) {
    const path = join(folder, file.name);
    if ((await checkFile(path, file, {})).is === 'sound') continue;
    const response = await fetchImpl(`${source}/${file.from}`);
    if (!response.ok) throw new Error(`The model file ${file.name} was not found (HTTP ${response.status}).`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (createHash('sha256').update(bytes).digest('hex') !== file.sha256) throw new Error(`The model file ${file.name} is not the expected one. It is not kept.`);
    await replaceFile(path, bytes);
  }
}

type Job = { readonly text: string; readonly question: boolean; readonly done: (vector: readonly number[]) => void; readonly failed: (error: Error) => void };

// One worker, one text at a time. It starts with the first text and stops after
// ten minutes without one, so the memory of the model goes back to the machine.
export function workerModel(id: string, folder: string, idleMs: number = IDLE_MS, script: URL = new URL('./meaning-worker.ts', import.meta.url)): MeaningModel {
  const waiting: Job[] = [];
  let worker: Worker | undefined;
  let current: Job | undefined;
  let idle: NodeJS.Timeout | undefined;
  const stop = async (): Promise<void> => {
    clearTimeout(idle);
    const held = worker;
    worker = undefined;
    await held?.terminate();
  };
  const fail = (from: Worker, error: Error): void => {
    if (from !== worker) return;
    worker = undefined;
    for (const job of [...(current === undefined ? [] : [current]), ...waiting.splice(0)]) job.failed(error);
    current = undefined;
  };
  const next = (): void => {
    if (current !== undefined) return;
    current = waiting.shift();
    if (current === undefined) {
      // A process with nothing else to do may end; the worker does not hold it.
      worker?.unref();
      idle = setTimeout(() => { void stop(); }, idleMs);
      idle.unref();
      return;
    }
    clearTimeout(idle);
    if (worker === undefined) {
      const started = new Worker(script, { workerData: { folder, google: id === GOOGLE.id }, resourceLimits: { maxOldGenerationSizeMb: 512, maxYoungGenerationSizeMb: 16 } });
      worker = started;
      started.on('message', (answer: { readonly vector?: readonly number[]; readonly error?: string }) => {
        const job = current;
        current = undefined;
        if (answer.vector !== undefined) job?.done(answer.vector);
        else job?.failed(new Error(answer.error ?? 'The model gave no answer.'));
        next();
      });
      started.on('error', (error) => fail(started, error instanceof Error ? error : new Error(String(error))));
      started.on('exit', () => fail(started, new Error('The model stopped.')));
    }
    worker.ref();
    worker.postMessage({ text: current.text, question: current.question });
  };
  return {
    id,
    embed: (text, first = false) => new Promise((done, failed) => {
      waiting[first ? 'unshift' : 'push']({ text, question: first, done, failed });
      next();
    }),
    close: stop,
  };
}

// The model of a server on this machine, when the person named one. The clients
// refuse an address that is not loopback.
export function serverModel(environment: Readonly<Record<string, string | undefined>>): MeaningModel | undefined {
  const named = environment['MANA_MODEL_PROVIDER']?.trim();
  if (named === undefined || named === '') return undefined;
  if (named !== 'ollama' && named !== 'lmstudio') throw new Error('MANA_MODEL_PROVIDER is ollama or lmstudio. Mana Memory uses a model on this machine only.');
  const provider = createEmbeddingProvider(localModelOptionsFromEnvironment(environment as NodeJS.ProcessEnv));
  return {
    id: `${provider.providerId}/${provider.embedModel}`,
    embed: async (text) => {
      const [vector] = await provider.embed([text]);
      if (vector === undefined) throw new Error('The model server gave no vector.');
      return vector;
    },
    close: async () => undefined,
  };
}
