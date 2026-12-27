// Mana Memory: the model that turns a text into numbers, so a search can find a
// memory by its meaning. It runs inside Mana Memory, in a worker thread, from
// two files on this machine. It opens no connection. A person who has Ollama or
// LM Studio can name a model there instead; those clients refuse any address
// that is not this machine.
//
// The files come from one pinned revision, at the build of the image or with
// `mana meaning get`, and a file with another SHA-256 is refused: at the fetch,
// and before a process uses it for the first time.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { Worker } from 'node:worker_threads';
import { createEmbeddingProvider, localModelOptionsFromEnvironment } from '../model/local-provider.ts';

export type MeaningModel = {
  // The provider and the model, stored with each vector.
  readonly id: string;
  // `first` puts a question before the memories that wait.
  embed(text: string, first?: boolean): Promise<readonly number[]>;
  close(): Promise<void>;
};

export type ModelFile = { readonly name: string; readonly from: string; readonly sha256: string; readonly bytes: number };
export const BUILT_IN_MODEL = {
  id: 'built-in/granite-embedding-97m-multilingual-r2-q4@54db88c5',
  folder: 'granite-embedding-97m-multilingual-r2-q4',
  source: 'https://huggingface.co/tooape/granite-embedding-97m-multilingual-r2-GBQ4-ONNX/resolve/54db88c5667bd79b4aea24ea6027a7ef45a7bbb5',
  files: [
    { name: 'model.onnx', from: 'onnx/model_q4.onnx', bytes: 61_249_509, sha256: '66a0d68f2a56b5de8592ad5beeebe22cc230beb323f174ff2f353df0d581c35a' },
    { name: 'tokenizer.json', from: 'tokenizer.json', bytes: 25_301_671, sha256: '51947676cae1f991fa51c6b9a24e14ee5460e5f0b9f692f13bb3159829d1592a' },
  ] satisfies readonly ModelFile[],
} as const;

const IDLE_MS = 10 * 60_000;
const IMAGE_MODELS = resolve(import.meta.dirname, '../../models');

export function modelFolders(stateRoot: string): readonly string[] {
  return [IMAGE_MODELS, join(stateRoot, 'models')].map((folder) => join(folder, BUILT_IN_MODEL.folder));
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
    const now = JSON.stringify(Object.fromEntries(found.map((file) => [file.path, file.stamp])));
    // A store that cannot keep it reads the files again at the next start.
    if (now !== text) await replaceFile(memory, now).catch(() => undefined);
    return { folder };
  }
  return damaged !== undefined ? { damaged } : unreadable !== undefined ? { unreadable } : {};
}

// Fetches the files of the model that are absent or damaged into `folder`. It
// sends nothing of the store.
export async function fetchModel(folder: string, fetchImpl: typeof fetch = fetch, files: readonly ModelFile[] = BUILT_IN_MODEL.files): Promise<void> {
  for (const file of files) {
    const path = join(folder, file.name);
    if ((await checkFile(path, file, {})).is === 'sound') continue;
    const response = await fetchImpl(`${BUILT_IN_MODEL.source}/${file.from}`);
    if (!response.ok) throw new Error(`The model file ${file.name} was not found (HTTP ${response.status}).`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (createHash('sha256').update(bytes).digest('hex') !== file.sha256) throw new Error(`The model file ${file.name} is not the expected one. It is not kept.`);
    await replaceFile(path, bytes);
  }
}

type Job = { readonly text: string; readonly done: (vector: readonly number[]) => void; readonly failed: (error: Error) => void };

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
      const started = new Worker(script, { workerData: { folder }, resourceLimits: { maxOldGenerationSizeMb: 512, maxYoungGenerationSizeMb: 16 } });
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
    worker.postMessage(current.text);
  };
  return {
    id,
    embed: (text, first = false) => new Promise((done, failed) => {
      waiting[first ? 'unshift' : 'push']({ text, done, failed });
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
