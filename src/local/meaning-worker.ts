// Mana Memory: the worker thread that runs the built-in model. It reads the
// files of the model and answers each text with one unit vector. ONNX Runtime
// runs as WebAssembly, so the same file works on every machine.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';

// Only what this file uses. The two packages are dependencies of Mana Memory,
// and the repository that this file is written in does not install them.
type Tensor = { readonly dims: readonly number[]; readonly data: Float32Array };
type Runtime = {
  readonly env: { readonly wasm: { numThreads: number; wasmBinary?: Uint8Array } };
  readonly Tensor: new (type: 'int64' | 'float32', data: BigInt64Array | Float32Array, dims: readonly number[]) => unknown;
  readonly InferenceSession: { create(model: Uint8Array, options: object): Promise<{ run(feeds: object): Promise<Record<string, Tensor>> }> };
};
type Tokenizers = { readonly Tokenizer: new (tokenizer: object, config: object) => { encode(text: string): { readonly ids: readonly number[] } } };

// The model reads the start of a long memory: 512 parts of words, about 350 words.
const MAXIMUM_TOKENS = 512;

const { folder, google } = workerData as { readonly folder: string; readonly google: boolean };
const packages: readonly [string, string] = ['onnxruntime-web/wasm', '@huggingface/tokenizers'];

// The model of Google was trained with these two forms, one for a question and one
// for a text with its title.
function formOf(text: string, question: boolean): string {
  if (!google) return text;
  if (question) return `task: search result | query: ${text}`;
  const end = text.indexOf('\n');
  return `title: ${end > 0 ? text.slice(0, end) : 'none'} | text: ${text.slice(end + 1)}`;
}

async function start(): Promise<(text: string, question: boolean) => Promise<readonly number[]>> {
  const [runtime, { Tokenizer }] = await Promise.all([import(packages[0]), import(packages[1])]) as [Runtime, Tokenizers];
  runtime.env.wasm.numThreads = 1;
  // The runtime reads this file and fetches nothing.
  runtime.env.wasm.wasmBinary = readFileSync(createRequire(import.meta.url).resolve('onnxruntime-web/ort-wasm-simd-threaded.wasm'));
  const tokenizer = new Tokenizer(JSON.parse(readFileSync(join(folder, 'tokenizer.json'), 'utf8')) as object, {});
  const session = await runtime.InferenceSession.create(readFileSync(join(folder, 'model.onnx')), {
    executionProviders: ['wasm'],
    ...(google ? { externalData: [{ path: 'model_q4.onnx_data', data: readFileSync(join(folder, 'model_q4.onnx_data')) }] } : {}),
  });
  // The model of Google can also read a picture, a film or a sound. A memory has none.
  const none = google ? new runtime.Tensor('float32', new Float32Array(0), [0, 512]) : undefined;
  const others = google ? { image_features: none, video_features: none, audio_features: none } : {};
  return async (text, question) => {
    const all = tokenizer.encode(formOf(text, question)).ids;
    const ids = all.length <= MAXIMUM_TOKENS ? all : [...all.slice(0, MAXIMUM_TOKENS - 1), all.at(-1) as number];
    const tensor = (values: readonly number[]): unknown => new runtime.Tensor('int64', BigInt64Array.from(values, BigInt), [1, values.length]);
    const answer = await session.run({ input_ids: tensor(ids), attention_mask: tensor(ids.map(() => 1)), ...others });
    const parts = google ? answer['sentence_embedding'] : answer['token_embeddings'];
    if (parts === undefined) throw new Error('The model gave no vector.');
    // With Granite the first part stands for the whole text.
    const vector = Array.from(parts.data.subarray(0, parts.dims.at(-1)));
    const length = Math.hypot(...vector);
    return vector.map((value) => value / length);
  };
}

const ready = start();
// A failed start answers each text with its reason.
ready.catch(() => undefined);
parentPort?.on('message', ({ text, question }: { readonly text: string; readonly question: boolean }) => {
  ready.then(async (embed) => embed(text, question)).then(
    (vector) => parentPort?.postMessage({ vector }),
    (error: unknown) => parentPort?.postMessage({ error: error instanceof Error ? error.message : 'The model did not start.' }),
  );
});
