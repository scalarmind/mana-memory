// Mana Memory: search by meaning. Each memory gets one vector from a model on
// this machine, written behind the store in the background. The vectors are
// derived: they are deleted and written again when the model changes, and a
// search without them is the search by words. The store never waits for the model.
//
// When the person changes from one built-in model to the other, both are held for
// a time: the first one goes on answering, and reads each new memory first, until
// the second one has read them all.
import { AsyncLocalStorage } from 'node:async_hooks';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { sha256Hex } from '../knowledge/artifact-identity.ts';
import { activeGenerationId } from '../search/search.ts';
import type { DatabaseHandle } from '../storage/database.ts';
import { firstChoice, hasVectors, readChoice, writeChoice, type Choice } from './meaning-choice.ts';
import {
  BUILT_IN_MODELS, findModel, GOOGLE, GRANITE, lacksMemory, machineMemory, modelFolders, replaceFile, serverModel, workerModel,
  type BuiltInModel, type MeaningModel, type ModelName,
} from './meaning-model.ts';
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

// Longer than the longest text that the model reads, so a machine that has too
// little memory for it shows that at the first start, and not months later.
const FIRST_TEXT = 'a long memory '.repeat(300);
// A process that ended so many times during a first start is not tried again.
const FIRST_STARTS = 2;
// What Granite needs beside the model of Google while one takes the place of the other.
const BESIDE = 600_000_000;

// A text that the model did not read: how often, and when it was tried last.
type Miss = { readonly times: number; readonly at: number };

function isDue(miss: Miss): boolean {
  const rest = TRY_AGAIN_MS[miss.times - 1];
  const passed = Date.now() - miss.at;
  // A clock that was put back does not make a text wait longer.
  return rest !== undefined && (passed >= rest || passed < 0);
}

// `unread` names the documents that the model did not read twice, a rest apart: a search does not wait for them.
export type AskedMeaning = { readonly model: string; readonly vector: readonly number[]; readonly unread: readonly string[]; readonly weight?: number };
export type MeaningView = {
  readonly state: 'on' | 'off' | 'no-model';
  readonly model: string | null;
  // The built-in model, when it is one, and why it is not the one of Google.
  readonly name?: ModelName;
  readonly why?: string;
  // The model that `mana meaning get` fetches. A model server that the person named has none.
  readonly wanted?: ModelName;
  // The model that takes the place of this one when it has read every memory.
  readonly next?: { readonly name: ModelName; readonly ready: number; readonly problem?: string };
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

// The model that reads the memories to take the place of the other one.
type Next = { readonly name: ModelName; readonly model: MeaningModel; readonly missed: Map<string, Miss>; problem?: string; failedAt?: number };
type Held = {
  // The built-in model, when it is one; `why` it is not the one of Google.
  name?: ModelName; why?: string; next?: Next | undefined;
  // The first start of a model in this store, when it is still to do.
  trial?: Promise<void>; toTry?: boolean;
  // The work reads for the next model, and no text waits for this one.
  moving?: boolean; old?: MeaningModel;
  readonly root: string; model: MeaningModel | undefined; missed: Map<string, Miss>; loaded?: Promise<void>; problem?: string; said?: string | undefined; failedAt?: number; waits?: Store; work?: Promise<void>; again?: boolean; last?: boolean; stopping?: boolean; started?: boolean };
const held = new Map<string, Held>();

// What a test gives in place of the machine and of the files.
export const parts = { memory: machineMemory, find: findModel, start: workerModel };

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

async function heldFor(stateRoot: string, store?: Store, environment: Readonly<Record<string, string | undefined>> = process.env): Promise<Held | undefined> {
  const one = await modelFor(stateRoot, environment, store);
  if (one?.model !== undefined) await (one.loaded ??= loadMissed(one, one.model.id));
  return one;
}

// The choice of the store, made one time. Without `store` it is not made for a
// store that could have vectors of an earlier version.
const choosing = new Map<string, Promise<Choice | undefined>>();
async function choiceOf(stateRoot: string, store: Store | undefined): Promise<Choice | undefined> {
  const kept = await readChoice(stateRoot);
  if (kept !== undefined) return kept;
  const asked = choosing.get(stateRoot) ?? (async () => {
    const made = await firstChoice(stateRoot, parts.memory(), parts.find, store?.open);
    // A store that cannot keep it chooses again.
    if (made !== undefined) await writeChoice(stateRoot, made).catch(() => undefined);
    return made;
  })().finally(() => { choosing.delete(stateRoot); });
  choosing.set(stateRoot, asked);
  return asked;
}

// The built-in model from its files, or undefined when they are not here.
async function builtIn(stateRoot: string, { id, files, ...model }: BuiltInModel): Promise<MeaningModel | undefined> {
  const { folder, damaged, unreadable } = await parts.find(stateRoot, false, files, modelFolders(stateRoot, { id, files, ...model }));
  if (folder !== undefined) return parts.start(id, folder);
  if (damaged !== undefined) throw new Error(`The model file ${damaged} is damaged. Next: mana meaning get.`);
  if (unreadable !== undefined) throw new Error(`Mana Memory may not read the model file ${unreadable}. Check the permissions of the file and its folder.`);
  return undefined;
}

async function takeBuiltIn(made: Held, store: Store | undefined): Promise<void> {
  const choice = await choiceOf(made.root, store);
  if (choice === undefined) {
    // A damaged file says so. A sound one is here only when nothing could choose yet.
    for (const model of [GOOGLE, GRANITE]) await (await builtIn(made.root, model))?.close();
    return;
  }
  Object.assign(made, { name: choice.now, toTry: choice.tries !== undefined, ...(choice.why === undefined ? {} : { why: choice.why }) });
  const lacks = lacksMemory(BUILT_IN_MODELS[choice.now], parts.memory());
  // A machine that became smaller. Granite would have to read every memory first.
  if (lacks !== undefined) throw new Error(choice.now === 'google' ? `${lacks} Next: mana meaning use granite.` : lacks);
  made.model = await builtIn(made.root, BUILT_IN_MODELS[choice.now]);
  if (made.model === undefined || choice.next === undefined) return;
  const next = await builtIn(made.root, BUILT_IN_MODELS[choice.next]).catch(() => undefined);
  if (next !== undefined) made.next = { name: choice.next, model: next, missed: new Map() };
}

// The first start of the model of Google in this store, with a long text. When it
// fails, or ended the process before, the store has Granite, and `why` says so.
function firstStart(one: Held): Promise<void> {
  if (one.toTry !== true) return Promise.resolve();
  return one.trial ??= tryModel(one).then(() => { one.toTry = false; }).finally(() => { delete one.trial; });
}

async function tryModel(one: Held): Promise<void> {
  const choice = await readChoice(one.root);
  const model = one.next?.model ?? one.model;
  if (choice?.tries === undefined || model === undefined) return;
  const { tries, ...rest } = choice;
  let failure = tries < FIRST_STARTS ? undefined : 'Mana Memory ended two times while it started, so this machine may have too little memory for it';
  if (failure === undefined) {
    await writeChoice(one.root, { ...rest, tries: tries + 1 });
    failure = await model.embed(FIRST_TEXT).then(() => undefined, reasonOf);
  }
  if (failure === undefined) return writeChoice(one.root, rest);
  const why = `The model of Google does not work on this machine: ${failure.replace(/\.$/u, '')}.`;
  one.why = why;
  await writeChoice(one.root, { now: one.next === undefined ? 'granite' : choice.now, why });
  await model.close();
  if (one.next !== undefined) { one.next = undefined; return; }
  one.name = 'granite';
  one.model = undefined;
  one.model = await builtIn(one.root, GRANITE);
  if (one.model === undefined) throw new Error(`${why} Next: mana meaning get, for Granite.`);
}

async function modelFor(stateRoot: string, environment: Readonly<Record<string, string | undefined>>, store: Store | undefined): Promise<Held | undefined> {
  if ((await readSettings(stateRoot)).meaning === 'off') return undefined;
  const known = held.get(stateRoot);
  if (known !== undefined && (known.model !== undefined || resting(known))) return known;
  const made: Held = { root: stateRoot, model: undefined, missed: new Map(), said: known?.said };
  try {
    made.model = serverModel(environment);
    if (made.model === undefined) await takeBuiltIn(made, store);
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

const resting = (one: Pick<Held, 'failedAt'>): boolean => one.failedAt !== undefined && Date.now() - one.failedAt < RETRY_MS;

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
export async function askedMeaning(stateRoot: string, question: string, onWordsAlone?: (why: string) => void, store?: Store): Promise<AskedMeaning | undefined> {
  const one = await heldFor(stateRoot, store);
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
    const answer = (async () => {
      // During a change the first start is one of the next model, and no question waits for it.
      if (one.next === undefined) await firstStart(one);
      const { model, missed } = one;
      if (model === undefined) throw new Error(one.problem ?? 'The model is not here.');
      // The model that answered goes with the vector: another one may take its place meanwhile.
      return { model, missed, vector: await readText(model, question.slice(0, MAXIMUM_CHARACTERS), true) };
    })();
    const given = await Promise.race([answer, late]);
    if (given === 'late') return void onWordsAlone?.(`the model was not ready in ${QUESTION_MS / 1_000} seconds`);
    // The model works, so an earlier problem is over.
    delete one.problem;
    delete one.failedAt;
    const { model, missed, vector } = given;
    if (vector === undefined) return void onWordsAlone?.('the model could not read this question');
    if (one.next === undefined && one.work !== undefined && one.last === true) {
      clearTimeout(timer);
      await Promise.race([one.work, new Promise((done) => { timer = setTimeout(done, LAST_MS); })]);
    }
    // The same while the next model reads: there a new memory goes first, and the work goes on.
    const newOne = (): boolean => one.next !== undefined && one.work !== undefined && (one.again === true || (one.moving !== true && one.last === true));
    const until = Date.now() + LAST_MS;
    while (newOne() && Date.now() < until) await new Promise((done) => { setTimeout(done, 20); });
    const weight = Object.values(BUILT_IN_MODELS).find(({ id }) => id === model.id)?.weight;
    return { model: model.id, vector, ...(weight === undefined ? {} : { weight }), unread: [...missed].filter(([, miss]) => miss.times > 1).map(([documentId]) => documentId) };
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
  for (const model of [GOOGLE, GRANITE]) if ((await parts.find(stateRoot, false, model.files, modelFolders(stateRoot, model))).folder !== undefined) return false;
  return true;
}

// The model that `mana meaning get` fetches: the one that the store has, and for a
// new store the one of Google when this machine has the memory for it.
const wantedModel = (choice: Choice | undefined): ModelName => choice?.now ?? (lacksMemory(GOOGLE, parts.memory()) === undefined ? 'google' : 'granite');

export async function chooseMeaning(stateRoot: string, store: Store): Promise<ModelName> {
  return wantedModel(await choiceOf(stateRoot, store));
}

// A session opened: the model starts now, so the first question does not wait
// for it. It reads one fixed word and nothing of the store, and it rests again
// after its idle time.
export async function wakeMeaning(stateRoot: string): Promise<void> {
  const one = await heldFor(stateRoot);
  if (one?.model === undefined || resting(one)) return;
  try {
    if (one.toTry === true && one.next === undefined) await firstStart(one);
    else await one.model.embed('ready');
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

async function nextWaiting(database: DatabaseHandle, model: string, missed: ReadonlyMap<string, Miss>, limit: number): Promise<readonly Waiting[]> {
  const generationId = await activeGenerationId(database);
  if (generationId === null) return [];
  const rows = await database.query<Waiting>(
    `SELECT d.artifact_id, d.document_id, d.title, left(d.body, ${MAXIMUM_CHARACTERS}) AS body FROM ${WITH_VECTOR}
     AND NOT EXISTS (SELECT 1 FROM derived.embedding_document e WHERE e.model = $2 AND e.document_id = d.document_id)
     AND NOT (d.document_id = ANY($3::text[])) ORDER BY d.document_id = ANY($4::text[]), d.document_id LIMIT ${limit}`,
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
  // The vectors of another model say nothing about these.
  const kept = [model.id, ...(one.next === undefined ? [] : [one.next.model.id])];
  await store.open(async (database) => database.query('DELETE FROM derived.embedding_document WHERE NOT (model = ANY($1::text[]))', [kept]));
  await forgetMissed(store, one, model.id);
  const [reader, nextReader] = [{ works: false }, { works: false }];
  const stops = (): boolean => one.stopping === true;
  for (;;) {
    // A new memory waits for the model that the search asks, so it goes first.
    one.moving = false;
    one.again = false;
    while (await writeSome(store, one, model, one.missed, reader, CHUNK)) { /* The next ones. */ }
    const { next } = one;
    if (next === undefined || stops() || resting(next)) return;
    one.moving = true;
    try {
      delete next.problem;
      await firstStart(one);
      // It does not work here: the store stays with the model that it has.
      if (one.next === undefined) return;
      if (await writeSome(store, one, next.model, next.missed, nextReader, 1)) continue;
      if (stops() || one.again) continue;
      await writeChoice(one.root, { now: next.name });
    } catch (error) {
      // The search goes on with its own model, and a later one goes on here.
      Object.assign(next, { problem: reasonOf(error), failedAt: Date.now() });
      return;
    }
    // From here on the search asks the new model. The vectors of the old one go with
    // the next change: a question may still be on its way with them.
    if (one.old !== undefined) await one.old.close();
    Object.assign(one, { old: model, model: next.model, name: next.name, missed: next.missed, next: undefined });
    delete one.why;
    await keepMissed(one, next.model.id);
    return;
  }
}

// Reads and writes the next few memories. It says whether there were any.
async function writeSome(store: Store, one: Held, model: MeaningModel, misses: Map<string, Miss>, reader: { works: boolean }, limit: number): Promise<boolean> {
  const waiting = one.stopping === true ? [] : await store.open(async (database) => nextWaiting(database, model.id, misses, limit));
  if (misses === one.missed) one.last = waiting.length < CHUNK;
  if (waiting.length === 0) return false;
  // A text is at fault only when the model worked before it. So a model that is
  // down blames no text, and a text that takes the model down does not hold up
  // the others: the next run begins behind it.
  if (!reader.works) await model.embed('ready');
  reader.works = true;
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
      missed = misses.delete(row.document_id) || missed;
      continue;
    }
    misses.set(row.document_id, { times: (misses.get(row.document_id)?.times ?? 0) + 1, at: Date.now() });
    missed = true;
    if (failure !== undefined) break;
  }
  // What the next model missed is kept when it takes the place.
  if (missed && misses === one.missed) await keepMissed(one, model.id);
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
  return true;
}

// Deletes the vectors that must not be, before it returns, and writes those that
// are missing, behind the caller or when it settles.
// One run at a time for one store; a change during a run starts one more.
export async function noteMeaningChange(stateRoot: string, store: Store): Promise<void> {
  await dropVectors(store);
  await writeVectors(stateRoot, store);
}

async function writeVectors(stateRoot: string, store: Store): Promise<void> {
  const one = await heldFor(stateRoot, store);
  if (one?.model === undefined) sayProblem(one);
  if (one?.model === undefined) return;
  // What waits during a rest is written by a later search.
  one.started = !resting(one);
  if (!one.started) return;
  if (one.work !== undefined) { one.again = true; return; }
  if (!store.held) { one.waits = store; return; }
  run(one, store);
}

function run(one: Held, store: Store): void {
  const asCaller = AsyncLocalStorage.snapshot();
  one.stopping = false;
  one.work = (async () => {
    if (one.next === undefined) await firstStart(one);
    do {
      one.again = false;
      if (one.model !== undefined) await asCaller(writeWaiting, store, one, one.model);
      delete one.problem;
    } while (one.again && !one.stopping);
  })().catch((error: unknown) => {
    noteFailure(one, error);
    // A later search begins again, after the rest.
    one.started = false;
  }).finally(() => { one.moving = false; delete one.work; });
}

// The first search of a process writes what an earlier process left undone, and a
// later one begins again when a text that the model did not read has rested.
export async function startMeaning(stateRoot: string, store: Store): Promise<void> {
  const one = held.get(stateRoot);
  const goesOn = one?.next?.failedAt !== undefined && !resting(one.next) && one.work === undefined;
  if (one?.started !== true || goesOn || [...one.missed.values()].some(isDue)) await writeVectors(stateRoot, store);
}

// Before the store closes: gives the open run `patienceMs`, then stops it after
// the text in hand. What is left is written at the next start.
export async function settleMeaning(patienceMs = 0): Promise<void> {
  for (const [root, one] of held) {
    let timer: NodeJS.Timeout | undefined;
    if (one.waits !== undefined && one.model !== undefined && patienceMs > 0) run(one, one.waits);
    if (one.work !== undefined && patienceMs > 0) await Promise.race([one.work, new Promise((done) => { timer = setTimeout(done, patienceMs); })]);
    clearTimeout(timer);
    one.stopping = true;
    await one.work;
    await one.trial?.catch(() => undefined);
    for (const model of [one.model, one.next?.model, one.old]) await model?.close();
    held.delete(root);
  }
}

export async function meaningView(stateRoot: string, store: Store): Promise<MeaningView> {
  const one = await heldFor(stateRoot, store);
  const model = one?.model?.id ?? null;
  const next = one?.next;
  const wanted = one?.name ?? (model === null ? await chooseMeaning(stateRoot, store) : undefined);
  const count = await store.open(async (database) => database.query<{ memories: number; ready: number; unread: number; moved: number }>(
    `SELECT count(*)::int AS memories, count(e.document_id)::int AS ready, count(n.document_id)::int AS moved, count(*) FILTER (WHERE d.document_id = ANY($3::text[]))::int AS unread FROM (SELECT d.document_id FROM ${WITH_VECTOR}) d
     LEFT JOIN derived.embedding_document e ON e.model = $2 AND e.document_id = d.document_id
     LEFT JOIN derived.embedding_document n ON n.model = $4 AND n.document_id = d.document_id`,
    [await activeGenerationId(database), model, [...one?.missed.keys() ?? []], next?.model.id ?? null],
  ));
  const unread = count.rows[0]?.unread ?? 0;
  return {
    state: one === undefined ? 'off' : model === null ? 'no-model' : 'on', model,
    ...(wanted === undefined ? {} : { wanted }), ...(one?.name === undefined || model === null ? {} : { name: one.name }), ...(one?.why === undefined ? {} : { why: one.why }),
    ...(next === undefined ? {} : { next: { name: next.name, ready: count.rows[0]?.moved ?? 0, ...(next.problem === undefined ? {} : { problem: next.problem }) } }),
    ready: count.rows[0]?.ready ?? 0, memories: count.rows[0]?.memories ?? 0,
    ...(unread === 0 ? {} : { unread }), ...(one?.problem === undefined ? {} : { problem: one.problem }),
  };
}

export async function switchMeaning(stateRoot: string, on: boolean, store: Store): Promise<void> {
  const { meaning: _held, ...settings } = await readSettings(stateRoot);
  await writeSettings(stateRoot, { ...settings, ...(on ? {} : { meaning: 'off' as const }) });
  // The person repaired something, or wants nothing kept: each text begins anew.
  if (!on) await settleMeaning();
  // Every vector goes, so nothing has to serve until the next model has read all.
  const choice = on ? undefined : await readChoice(stateRoot);
  if (choice?.next !== undefined) await writeChoice(stateRoot, { now: choice.next, ...(choice.tries === undefined ? {} : { tries: choice.tries }) });
  held.get(stateRoot)?.missed.clear();
  await rm(missedFile(stateRoot), { force: true });
  if (on) {
    // Look at the model again now.
    const known = held.get(stateRoot);
    if ((known?.failedAt ?? known?.next?.failedAt) !== undefined && known?.work === undefined) {
      for (const model of [known?.model, known?.next?.model, known?.old]) await model?.close();
      held.delete(stateRoot);
    }
    return noteMeaningChange(stateRoot, store);
  }
  await store.open(async (database) => database.query('DELETE FROM derived.embedding_document'));
}

// Why a store that one model serves cannot change to the other one, `name`, or undefined.
export function lacksBoth(name: ModelName): string | undefined {
  if (lacksMemory(GOOGLE, parts.memory() - BESIDE) === undefined) return undefined;
  return `This machine has too little memory for both models at once. To change without the old one: mana meaning off, then mana meaning use ${name}. The words search alone until all memories are read.`;
}

// The person names the built-in model of this store. When the store has vectors of
// the other one, that one goes on answering until this one has read every memory.
export async function useBuiltIn(stateRoot: string, name: ModelName, store: Store, environment: Readonly<Record<string, string | undefined>> = process.env): Promise<void> {
  if ((environment['MANA_MODEL_PROVIDER']?.trim() ?? '') !== '') throw new Error('MANA_MODEL_PROVIDER names the model of this store. Remove it first.');
  const isHere = async (one: ModelName): Promise<boolean> => (await parts.find(stateRoot, false, BUILT_IN_MODELS[one].files, modelFolders(stateRoot, BUILT_IN_MODELS[one]))).folder !== undefined;
  if (!await isHere(name)) throw new Error('The files of this model are not here.');
  const before = await choiceOf(stateRoot, store);
  const { meaning, ...settings } = await readSettings(stateRoot);
  const old = before === undefined || before.now === name ? undefined : before.now;
  const serves = old !== undefined && meaning !== 'off' && lacksMemory(BUILT_IN_MODELS[old], parts.memory()) === undefined && await isHere(old) && await store.open(async (database) => hasVectors(database, old));
  const lacks = lacksMemory(BUILT_IN_MODELS[name], parts.memory()) ?? (serves ? lacksBoth(name) : undefined);
  if (lacks !== undefined) throw new Error(`${lacks} Nothing was changed.`);
  // The model that goes on answering stays awake, so no question waits for it.
  const one = held.get(stateRoot);
  const awake = one?.model !== undefined && one.name === (serves ? old : name) && !resting(one) ? one : undefined;
  if (awake === undefined) await settleMeaning();
  else {
    awake.stopping = true;
    await awake.work;
    await awake.trial?.catch(() => undefined);
    await awake.next?.model.close();
    awake.next = undefined;
    delete awake.why;
  }
  // A first start is tried when the store never had one that ended well.
  const tries: { readonly tries?: number } = name === 'google' && (old !== undefined || before?.tries !== undefined || before === undefined) ? { tries: 0 } : {};
  await writeChoice(stateRoot, { now: serves ? old : name, ...(serves ? { next: name } : {}), ...tries });
  if (awake !== undefined) {
    awake.toTry = tries.tries !== undefined;
    const model = serves ? await builtIn(stateRoot, BUILT_IN_MODELS[name]) : undefined;
    if (model !== undefined) awake.next = { name, model, missed: new Map() };
  }
  if (meaning === 'off') await writeSettings(stateRoot, settings);
  return noteMeaningChange(stateRoot, store);
}
