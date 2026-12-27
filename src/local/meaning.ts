// Mana Memory: search by meaning. Each memory gets one vector from a model on
// this machine, written behind the store in the background. The vectors are
// derived: they are deleted and written again when the model changes, and a
// search without them is the search by words. The store never waits for the model.
import { AsyncLocalStorage } from 'node:async_hooks';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { sha256Hex } from '../knowledge/artifact-identity.ts';
import { activeGenerationId } from '../search/search.ts';
import type { DatabaseHandle } from '../storage/database.ts';
import { BUILT_IN_MODEL, findModel, replaceFile, serverModel, workerModel, type MeaningModel } from './meaning-model.ts';
import { readSettings, writeSettings } from './settings.ts';

const CHUNK = 8;
const MAXIMUM_CHARACTERS = 8_000;
// A model server can refuse a text that is too long for it. Then it gets the start.
const SHORT_CHARACTERS = 2_000;
// A question waits this long for the model, then the words decide alone.
const QUESTION_MS = 3_000;
const RETRY_MS = 60_000;
// A search waits this long for the last few memories, such as the one stored just before it.
const LAST_MS = 1_000;
// How long a text rests after each time that the model did not read it. One brief
// failure hides nothing for long, and after the last rest the text is not tried again.
const TRY_AGAIN_MS = [60_000, 10 * 60_000, 60 * 60_000, 24 * 60 * 60_000] as const;

// A text that the model did not read: how often, and when it was tried last.
type Miss = { readonly times: number; readonly at: number };

function isDue(miss: Miss): boolean {
  const rest = TRY_AGAIN_MS[miss.times - 1];
  const passed = Date.now() - miss.at;
  // A clock that was put back does not make a text wait longer.
  return rest !== undefined && (passed >= rest || passed < 0);
}

// `unread` names the documents that the model did not read twice, a rest apart: a search does not wait for them.
export type AskedMeaning = { readonly model: string; readonly vector: readonly number[]; readonly unread: readonly string[] };
export type MeaningView = {
  readonly state: 'on' | 'off' | 'no-model';
  readonly model: string | null;
  readonly ready: number;
  readonly memories: number;
  readonly unread?: number;
  readonly problem?: string;
};
export type Store = {
  readonly open: <T>(action: (database: DatabaseHandle) => Promise<T>) => Promise<T>;
  // Whether this process holds the store open. If not, each call opens it alone,
  // so nothing may run beside the caller: the work waits for settleMeaning.
  readonly held: boolean;
};

type Held = { readonly root: string; model: MeaningModel | undefined; readonly missed: Map<string, Miss>; loaded?: Promise<void>; problem?: string; said?: string | undefined; failedAt?: number; waits?: Store; work?: Promise<void>; again?: boolean; last?: boolean; stopping?: boolean; started?: boolean };
const held = new Map<string, Held>();

// A test gives its own model for a store.
export function useMeaningModel(stateRoot: string, model: MeaningModel): void {
  held.set(stateRoot, { root: stateRoot, model, missed: new Map() });
}

// The texts that the model did not read stay known after a restart, so a store
// that is opened for each command does not try them each time. The file names
// documents by their id and holds no text.
const missedFile = (stateRoot: string): string => join(stateRoot, 'models', 'missed.json');

async function loadMissed(one: Held, model: string): Promise<void> {
  try {
    const kept = JSON.parse(await readFile(missedFile(one.root), 'utf8')) as { readonly model?: unknown; readonly documents?: unknown } | null;
    if (kept?.model !== model) return;
    for (const [documentId, miss] of Object.entries(kept.documents ?? {}) as [string, Partial<Miss> | null][]) {
      if (Number.isInteger(miss?.times) && Number(miss?.times) > 0 && Number.isFinite(miss?.at)) one.missed.set(documentId, { times: Number(miss?.times), at: Number(miss?.at) });
    }
  } catch { /* Absent or damaged: each text is tried again. */ }
}

async function keepMissed(one: Held, model: string): Promise<void> {
  // A store that cannot keep it tries the texts again at the next start.
  await replaceFile(missedFile(one.root), JSON.stringify({ model, documents: Object.fromEntries(one.missed) })).catch(() => undefined);
}

async function heldFor(stateRoot: string, environment: Readonly<Record<string, string | undefined>> = process.env): Promise<Held | undefined> {
  const one = await modelFor(stateRoot, environment);
  if (one?.model !== undefined) await (one.loaded ??= loadMissed(one, one.model.id));
  return one;
}

async function modelFor(stateRoot: string, environment: Readonly<Record<string, string | undefined>>): Promise<Held | undefined> {
  if ((await readSettings(stateRoot)).meaning === 'off') return undefined;
  const known = held.get(stateRoot);
  if (known !== undefined && (known.model !== undefined || resting(known))) return known;
  const made: Held = { root: stateRoot, model: undefined, missed: new Map(), said: known?.said };
  try {
    made.model = serverModel(environment);
    if (made.model === undefined) {
      const { folder, damaged, unreadable } = await findModel(stateRoot);
      if (folder !== undefined) made.model = workerModel(BUILT_IN_MODEL.id, folder);
      if (damaged !== undefined) throw new Error(`The model file ${damaged} is damaged. Next: mana meaning get.`);
      if (unreadable !== undefined) throw new Error(`Mana Memory may not read the model file ${unreadable}. Check the permissions of the file and its folder.`);
    }
  } catch (error) {
    made.problem = error instanceof Error ? error.message : 'The model settings are not valid.';
    made.failedAt = Date.now();
  }
  // Another call may have made it while this one read the disk.
  const now = held.get(stateRoot);
  if (now?.model !== undefined) return now;
  held.set(stateRoot, made);
  return made;
}

const reasonOf = (error: unknown): string => error instanceof Error ? error.message : 'The model failed.';

function noteFailure(one: Held, error: unknown): void {
  one.problem = reasonOf(error);
  one.failedAt = Date.now();
  sayProblem(one);
}

// One line for one problem, however often a search meets it.
function sayProblem(one: Held | undefined): void {
  if (one?.problem === undefined || one.said === one.problem) return;
  process.stderr.write(`Mana Memory search by meaning: ${one.problem} The words decide alone.\n`);
  one.said = one.problem;
}

const resting = (one: Held): boolean => one.failedAt !== undefined && Date.now() - one.failedAt < RETRY_MS;

// The vector of one text, or undefined when the model cannot read this text. A
// model that also fails on one word is itself at fault, and then the run ends.
// When it answers again, the failure may have been a brief one, so the whole text
// goes to it one more time.
async function readText(model: MeaningModel, text: string, first = false): Promise<readonly number[] | undefined> {
  try {
    return await model.embed(text, first);
  } catch (error) {
    const start = text.length > SHORT_CHARACTERS ? await model.embed(text.slice(0, SHORT_CHARACTERS), first).catch(() => undefined) : undefined;
    if (start === undefined && !await model.embed('ready', first).then(() => true, () => false)) throw error;
    return model.embed(text, first).catch(() => start);
  }
}

// The question as a vector, or undefined when the words must decide alone.
// `onWordsAlone` hears why, unless the person turned the meaning off.
export async function askedMeaning(stateRoot: string, question: string, onWordsAlone?: (why: string) => void): Promise<AskedMeaning | undefined> {
  const one = await heldFor(stateRoot);
  if (one === undefined) return undefined;
  const alone = (): undefined => {
    if (onWordsAlone === undefined) sayProblem(one);
    // Who asked reads the reason, so the log does not repeat it.
    else if (one.problem !== undefined) one.said = one.problem;
    onWordsAlone?.(one.problem ?? 'the model of the search by meaning is not here. Next: mana meaning get');
  };
  if (one.model === undefined || resting(one)) return alone();
  let timer: NodeJS.Timeout | undefined;
  try {
    const late = new Promise<'late'>((done) => { timer = setTimeout(() => done('late'), QUESTION_MS); });
    const vector = await Promise.race([readText(one.model, question.slice(0, MAXIMUM_CHARACTERS), true), late]);
    if (vector === 'late') return void onWordsAlone?.(`the model was not ready in ${QUESTION_MS / 1_000} seconds`);
    // The model works, so an earlier problem is over.
    delete one.problem;
    delete one.failedAt;
    if (vector === undefined) return void onWordsAlone?.('the model could not read this question');
    if (one.work !== undefined && one.last === true) {
      clearTimeout(timer);
      await Promise.race([one.work, new Promise((done) => { timer = setTimeout(done, LAST_MS); })]);
    }
    return { model: one.model.id, vector, unread: [...one.missed].filter(([, miss]) => miss.times > 1).map(([documentId]) => documentId) };
  } catch (error) {
    one.problem = reasonOf(error);
    one.failedAt = Date.now();
    return alone();
  } finally {
    clearTimeout(timer);
  }
}

// Whether the search has words alone because nobody fetched the model. Off, and
// a model server that the person named, are their own choice.
export async function meaningIsAbsent(stateRoot: string, environment: Readonly<Record<string, string | undefined>>): Promise<boolean> {
  if ((environment['MANA_MODEL_PROVIDER']?.trim() ?? '') !== '' || (await readSettings(stateRoot)).meaning === 'off') return false;
  return (await findModel(stateRoot)).folder === undefined;
}

// A session opened: the model starts now, so the first question does not wait
// for it. It reads one fixed word and nothing of the store, and it rests again
// after its idle time.
export async function wakeMeaning(stateRoot: string): Promise<void> {
  const one = await heldFor(stateRoot);
  if (one?.model === undefined || resting(one)) return;
  try {
    await one.model.embed('ready');
  } catch (error) {
    noteFailure(one, error);
  }
}

// The documents that may have a vector, for the active generation $1. A vector
// says what its text is about, so a memory that is dismissed, superseded, deleted
// or restricted has none. The words still find a restricted one for its person.
// Three short lists read faster than three joins: 10 ms at 10,000 memories.
const WITH_VECTOR = `derived.search_document d
  WHERE d.generation_id = $1 AND d.required_clearance <> 'restricted' AND d.artifact_id NOT IN (
    SELECT artifact_id FROM canon.memory_record WHERE state <> 'active'
    UNION ALL SELECT artifact_id FROM canon.artifact_label WHERE classification = 'restricted'
    UNION ALL SELECT artifact_id FROM canon.artifact WHERE deleted_seq IS NOT NULL)`;

// Deletes the vectors of every other document. It needs no model, so it also
// runs when the model is off, damaged or resting.
async function dropVectors(store: Store): Promise<void> {
  await store.open(async (database) => database.query(
    `DELETE FROM derived.embedding_document WHERE document_id NOT IN (SELECT d.document_id FROM ${WITH_VECTOR})`, [await activeGenerationId(database)],
  ));
}

type Waiting = { readonly artifact_id: string; readonly document_id: string; readonly title: string; readonly body: string };

async function nextWaiting(database: DatabaseHandle, model: string, missed: ReadonlyMap<string, Miss>): Promise<readonly Waiting[]> {
  const generationId = await activeGenerationId(database);
  if (generationId === null) return [];
  const rows = await database.query<Waiting>(
    `SELECT d.artifact_id, d.document_id, d.title, left(d.body, ${MAXIMUM_CHARACTERS}) AS body FROM ${WITH_VECTOR}
     AND NOT EXISTS (SELECT 1 FROM derived.embedding_document e WHERE e.model = $2 AND e.document_id = d.document_id)
     AND NOT (d.document_id = ANY($3::text[])) ORDER BY d.document_id = ANY($4::text[]), d.document_id LIMIT ${CHUNK}`,
    // What the model did not read before comes last, so it holds up no new text.
    [generationId, model, [...missed].filter(([, miss]) => !isDue(miss)).map(([documentId]) => documentId), [...missed.keys()]],
  );
  return rows.rows;
}

// Forgets a text that no longer waits: its memory was dismissed, corrected or deleted.
async function forgetMissed(store: Store, one: Held, model: string): Promise<void> {
  if (one.missed.size === 0) return;
  const there = await store.open(async (database) => {
    const generationId = await activeGenerationId(database);
    if (generationId === null) return null;
    const rows = await database.query<{ document_id: string }>(`SELECT d.document_id FROM ${WITH_VECTOR} AND d.document_id = ANY($2::text[])`, [generationId, [...one.missed.keys()]]);
    return new Set(rows.rows.map((row) => row.document_id));
  });
  const gone = there === null ? [] : [...one.missed.keys()].filter((documentId) => !there.has(documentId));
  for (const documentId of gone) one.missed.delete(documentId);
  if (gone.length > 0) await keepMissed(one, model);
}

async function writeWaiting(store: Store, one: Held, model: MeaningModel): Promise<void> {
  await dropVectors(store);
  // The vectors of another model say nothing about this one.
  await store.open(async (database) => database.query('DELETE FROM derived.embedding_document WHERE model <> $1', [model.id]));
  await forgetMissed(store, one, model.id);
  let works = false;
  for (;;) {
    const waiting = one.stopping === true ? [] : await store.open(async (database) => nextWaiting(database, model.id, one.missed));
    one.last = waiting.length < CHUNK;
    if (waiting.length === 0) return;
    // A text is at fault only when the model worked before it. So a model that is
    // down blames no text, and a text that takes the model down does not hold up
    // the others: the next run begins behind it.
    if (!works) await model.embed('ready');
    works = true;
    let failure: { readonly error: unknown } | undefined;
    let missed = false;
    const made: { readonly row: Waiting; readonly text: string; readonly vector: readonly number[] }[] = [];
    for (const row of waiting) {
      if (one.stopping === true) break;
      const text = `${row.title}\n${row.body}`;
      let vector: readonly number[] | undefined;
      try {
        vector = await readText(model, text);
      } catch (error) {
        failure = { error };
      }
      // One text that the model cannot read does not hold up the others. The words find it.
      if (vector !== undefined) {
        made.push({ row, text, vector });
        missed = one.missed.delete(row.document_id) || missed;
        continue;
      }
      one.missed.set(row.document_id, { times: (one.missed.get(row.document_id)?.times ?? 0) + 1, at: Date.now() });
      missed = true;
      if (failure !== undefined) break;
    }
    if (missed) await keepMissed(one, model.id);
    await store.open(async (database) => database.transaction(async (transaction) => {
      const generationId = await activeGenerationId(transaction);
      for (const { row, text, vector } of made) {
        // A memory that was dismissed or deleted while the model read it gets no vector.
        await transaction.query(
          `INSERT INTO derived.embedding_document(model, artifact_id, document_id, input_sha256, dimensions, embedding, embedding_vector, created_at)
           SELECT $2, d.artifact_id, d.document_id, $4, $5, '[]'::jsonb, $6::text::vector, $7 FROM ${WITH_VECTOR}
             AND d.document_id = $3
           ON CONFLICT (model, document_id) DO NOTHING`,
          [generationId, model.id, row.document_id, sha256Hex(text), vector.length, JSON.stringify(vector), new Date().toISOString()],
        );
      }
    }));
    if (failure !== undefined) throw failure.error;
  }
}

// Deletes the vectors that must not be, before it returns, and writes those that
// are missing, behind the caller or when it settles.
// One run at a time for one store; a change during a run starts one more.
export async function noteMeaningChange(stateRoot: string, store: Store): Promise<void> {
  await dropVectors(store);
  await writeVectors(stateRoot, store);
}

async function writeVectors(stateRoot: string, store: Store): Promise<void> {
  const one = await heldFor(stateRoot);
  if (one?.model === undefined) sayProblem(one);
  if (one?.model === undefined) return;
  // What waits during a rest is written by a later search.
  one.started = !resting(one);
  if (!one.started) return;
  if (one.work !== undefined) { one.again = true; return; }
  if (!store.held) { one.waits = store; return; }
  run(one, one.model, store);
}

function run(one: Held, model: MeaningModel, store: Store): void {
  const asCaller = AsyncLocalStorage.snapshot();
  one.stopping = false;
  one.work = (async () => {
    do {
      one.again = false;
      await asCaller(writeWaiting, store, one, model);
      delete one.problem;
    } while (one.again && !one.stopping);
  })().catch((error: unknown) => {
    noteFailure(one, error);
    // A later search begins again, after the rest.
    one.started = false;
  }).finally(() => { delete one.work; });
}

// The first search of a process writes what an earlier process left undone, and a
// later one begins again when a text that the model did not read has rested.
export async function startMeaning(stateRoot: string, store: Store): Promise<void> {
  const one = held.get(stateRoot);
  if (one?.started !== true || [...one.missed.values()].some(isDue)) await writeVectors(stateRoot, store);
}

// Before the store closes: gives the open run `patienceMs`, then stops it after
// the text in hand. What is left is written at the next start.
export async function settleMeaning(patienceMs = 0): Promise<void> {
  for (const [root, one] of held) {
    let timer: NodeJS.Timeout | undefined;
    if (one.waits !== undefined && one.model !== undefined && patienceMs > 0) run(one, one.model, one.waits);
    if (one.work !== undefined && patienceMs > 0) await Promise.race([one.work, new Promise((done) => { timer = setTimeout(done, patienceMs); })]);
    clearTimeout(timer);
    one.stopping = true;
    await one.work;
    await one.model?.close();
    held.delete(root);
  }
}

export async function meaningView(stateRoot: string, store: Store): Promise<MeaningView> {
  const one = await heldFor(stateRoot);
  const model = one?.model?.id ?? null;
  const count = await store.open(async (database) => database.query<{ memories: number; ready: number; unread: number }>(
    `SELECT count(*)::int AS memories, count(e.document_id)::int AS ready, count(*) FILTER (WHERE d.document_id = ANY($3::text[]))::int AS unread FROM (SELECT d.document_id FROM ${WITH_VECTOR}) d
     LEFT JOIN derived.embedding_document e ON e.model = $2 AND e.document_id = d.document_id`,
    [await activeGenerationId(database), model, [...one?.missed.keys() ?? []]],
  ));
  const unread = count.rows[0]?.unread ?? 0;
  return {
    state: one === undefined ? 'off' : model === null ? 'no-model' : 'on', model,
    ready: count.rows[0]?.ready ?? 0, memories: count.rows[0]?.memories ?? 0,
    ...(unread === 0 ? {} : { unread }), ...(one?.problem === undefined ? {} : { problem: one.problem }),
  };
}

export async function switchMeaning(stateRoot: string, on: boolean, store: Store): Promise<void> {
  const { meaning: _held, ...settings } = await readSettings(stateRoot);
  await writeSettings(stateRoot, { ...settings, ...(on ? {} : { meaning: 'off' as const }) });
  // The person repaired something, or wants nothing kept: each text begins anew.
  if (!on) await settleMeaning();
  held.get(stateRoot)?.missed.clear();
  await rm(missedFile(stateRoot), { force: true });
  if (on) {
    // Look at the model again now.
    const known = held.get(stateRoot);
    if (known?.failedAt !== undefined && known.work === undefined) {
      await known.model?.close();
      held.delete(stateRoot);
    }
    return noteMeaningChange(stateRoot, store);
  }
  await store.open(async (database) => database.query('DELETE FROM derived.embedding_document'));
}
