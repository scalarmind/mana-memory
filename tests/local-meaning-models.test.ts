// The two built-in models of the search by meaning: which one a store takes, the
// change from one to the other, a small machine, and the download.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { dismissMemoryMana, initializeMana, meaningMana, rememberInteractionMana, searchMana } from '../src/application.ts';
import { main } from '../src/cli.ts';
import { readChoice, writeChoice } from '../src/local/meaning-choice.ts';
import { getModel, GOOGLE, GRANITE, lacksMemory, modelFolders, sizeOf, type BuiltInModel, type ModelName } from '../src/local/meaning-model.ts';
import { askedMeaning, parts, settleMeaning } from '../src/local/meaning.ts';
import { createDatabaseRuntime, openDatabase } from '../src/storage/database.ts';
import { assertPrivateStateDirectory } from '../src/storage/state-directory.ts';

const SUBJECTS = [/overtime|extra hours|time off/iu, /welder|workshop/iu, /payroll|salary/iu, /lease|rent/iu];
const LARGE = 16e9;
const real = { ...parts };
const nameOf = (id: string): ModelName => id === GOOGLE.id ? 'google' : 'granite';

// A machine with these models on its disk. `read` holds what each model read, and
// `before` runs before each text of one, so a test can hold it up or let it fail.
async function machine(t: TestContext, files: readonly ModelName[] = ['google', 'granite'], memory = LARGE) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mana-memory-models-')));
  const stateDirectory = join(root, 'store');
  await initializeMana(stateDirectory);
  const at = {
    stateDirectory, files: [...files], memory, closed: 0,
    read: { google: [] as string[], granite: [] as string[] },
    before: async (_name: ModelName, _text: string): Promise<void> => undefined,
  };
  parts.memory = () => at.memory;
  parts.find = async (_root, _again, _files, folders = []) => at.files.some((name) => folders[0]?.endsWith(name === 'google' ? GOOGLE.folder : GRANITE.folder)) ? { folder: folders[0] as string } : {};
  parts.start = (id) => {
    const name = nameOf(id);
    return {
      id, close: async () => { at.closed += 1; },
      embed: async (text) => {
        await at.before(name, text);
        at.read[name].push(text);
        // Two lengths, as the real ones have.
        return [...SUBJECTS.map((subject) => subject.test(text) ? 1 : 0), 0.2, ...(name === 'google' ? [0, 0] : [])];
      },
    };
  };
  t.after(async () => { await settleMeaning(); Object.assign(parts, real); await rm(root, { recursive: true, force: true }); });
  return at;
}
type Machine = Awaited<ReturnType<typeof machine>>;

const remember = async (at: Machine, memoryKey: string, text: string) => rememberInteractionMana({
  stateDirectory: at.stateDirectory, interactionId: memoryKey.replaceAll('/', '-'), memoryType: 'case', memoryKey, title: memoryKey, text, audience: 'private',
});
const view = async (at: Machine) => meaningMana({ stateDirectory: at.stateDirectory });
async function ask(at: Machine, query: string) {
  const said: string[] = [];
  const say = (line: string): void => { said.push(line); };
  const found = await searchMana({ stateDirectory: at.stateDirectory, query, onWordsAlone: say, onUnread: say });
  return { keys: found.map((one) => one.memoryKey), said };
}
// The server that holds the store. A second one is a restart.
async function serving(at: Machine, work: () => Promise<void>): Promise<void> {
  const server = await createDatabaseRuntime((await assertPrivateStateDirectory(at.stateDirectory)).database);
  try { await server.run(work); } finally { await settleMeaning(); await server.close(); }
}
async function until(done: () => Promise<boolean>): Promise<void> {
  for (let turn = 0; turn < 3_000; turn += 1) {
    if (await done()) return;
    await new Promise((next) => { setTimeout(next, 10); });
  }
  assert.fail('It did not come.');
}
const ready = async (at: Machine): Promise<void> => until(async () => { const now = await view(at); return now.next === undefined && now.ready === now.memories; });
async function vectors(at: Machine): Promise<Readonly<Record<string, number>>> {
  const database = await openDatabase((await assertPrivateStateDirectory(at.stateDirectory)).database);
  try {
    const rows = await database.query<{ model: string; count: number }>('SELECT model, count(*)::int AS count FROM derived.embedding_document GROUP BY model ORDER BY model');
    return Object.fromEntries(rows.rows.map((row) => [nameOf(row.model), row.count]));
  } finally { await database.close(); }
}
async function command(at: Machine, ...args: string[]) {
  const [out, err]: [string[], string[]] = [[], []];
  const code = await main([...args, '--state', at.stateDirectory], {}, { log: (line) => { out.push(line); }, error: (line) => { err.push(line); } });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

// A store of an earlier version: Granite wrote its vectors, and no choice is kept.
async function olderStore(at: Machine, count = 4): Promise<void> {
  const both = at.files;
  at.files = ['granite'];
  await serving(at, async () => {
    await remember(at, 'note/leave', 'Employees get time off for each hour of overtime.');
    await remember(at, 'note/rent', 'The lease of the office ends in May.');
    for (let one = 2; one < count; one += 1) await remember(at, `note/other-${one}`, `The backup number ${one} runs at night.`);
    await ready(at);
  });
  await rm(join(at.stateDirectory, 'models', 'choice.json'));
  at.files = both;
  at.read.granite.length = 0;
}
const QUESTION = 'What happens when I do extra hours?';

test('A new store takes the model of Google, and its first start is made one time.', async (t) => {
  const at = await machine(t);
  await serving(at, async () => {
    await remember(at, 'note/leave', 'Employees get time off for each hour of overtime.');
    await ready(at);
    assert.equal((await view(at)).name, 'google');
    assert.deepEqual((await ask(at, QUESTION)).keys, ['note/leave']);
    assert.equal((await askedMeaning(at.stateDirectory, QUESTION))?.weight, 14);
  });
  assert.equal(at.read.google.filter((text) => text.length > 3_000).length, 1);
  assert.deepEqual(await readChoice(at.stateDirectory), { now: 'google' });
  await serving(at, async () => { assert.deepEqual((await ask(at, QUESTION)).keys, ['note/leave']); });
  assert.equal(at.read.google.filter((text) => text.length > 3_000).length, 1);
  assert.deepEqual(at.read.granite, []);
});

test('A store that Granite read stays on Granite, finds by meaning at once, and reads nothing again.', async (t) => {
  const at = await machine(t);
  await olderStore(at);
  await serving(at, async () => {
    assert.deepEqual(await ask(at, QUESTION), { keys: ['note/leave'], said: [] });
    const now = await view(at);
    assert.deepEqual([now.name, now.next, now.ready, now.memories], ['granite', undefined, 4, 4]);
    assert.equal((await askedMeaning(at.stateDirectory, QUESTION))?.weight, 6);
  });
  assert.deepEqual(at.read, { google: [], granite: [QUESTION, QUESTION] });
  assert.match((await command(at, 'meaning')).out, /To change: mana meaning use google/u);
});

test('During a change the search is as good as before, also for a new memory, and a restart goes on where it was.', async (t) => {
  const at = await machine(t);
  await olderStore(at, 8);
  let gate = 0;
  const google = (): number => at.read.google.filter((text) => text.startsWith('note/')).length;
  let start = (): void => undefined;
  const started = new Promise<void>((done) => { start = done; });
  // The new model starts when the test says so, reads three memories, and then it is slow.
  at.before = async (name, text) => { if (name === 'google' && text.length > 3_000) await started; if (name === 'google' && text.startsWith('note/')) { if (gate >= 3) await new Promise((done) => { setTimeout(done, 300); }); gate += 1; } };
  await serving(at, async () => {
    await ask(at, QUESTION);
    const { closed } = at;
    await meaningMana({ stateDirectory: at.stateDirectory, use: 'google' });
    assert.deepEqual(await ask(at, QUESTION), { keys: ['note/leave'], said: [] });
    assert.equal(at.closed, closed, 'the old model stayed awake');
    start();
    await until(async () => google() >= 3);
    for (let turn = 0; turn < 3; turn += 1) assert.deepEqual(await ask(at, QUESTION), { keys: ['note/leave'], said: [] });
    await remember(at, 'note/pay', 'The salary comes on the last Friday.');
    const asked = await ask(at, 'When does the payroll run?');
    assert.deepEqual([asked.keys[0], asked.said], ['note/pay', []]);
    const now = await view(at);
    assert.deepEqual([now.name, now.next?.name, now.ready], ['granite', 'google', 9]);
    assert.ok((now.next?.ready ?? 0) < 9);
  });
  const before = google();
  assert.ok(before < 9, `${before} were read before the restart`);
  at.before = async () => undefined;
  await serving(at, async () => {
    assert.deepEqual(await ask(at, QUESTION), { keys: ['note/leave'], said: [] });
    await ready(at);
    assert.equal((await view(at)).name, 'google');
    assert.deepEqual(await ask(at, QUESTION), { keys: ['note/leave'], said: [] });
    await remember(at, 'note/last', 'The welder starts on Monday.');
    await until(async () => (await view(at)).ready === 10);
  });
  assert.equal(google(), 10, 'no memory was read two times by the new model');
  assert.deepEqual(await vectors(at), { google: 10 });
  assert.deepEqual(await readChoice(at.stateDirectory), { now: 'google' });
});

test('A change that finds no room on the disk leaves the search as it was, says so, and goes on later.', async (t) => {
  const at = await machine(t);
  await olderStore(at);
  const alter = async (sql: string): Promise<void> => {
    const database = await openDatabase((await assertPrivateStateDirectory(at.stateDirectory)).database);
    try { for (const one of sql.split(';;')) await database.query(one); } finally { await database.close(); }
  };
  await alter(`CREATE FUNCTION derived.full_disk() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'The disk of the store has less than 64 MB left.'; END $$;;
    CREATE TRIGGER full_disk BEFORE INSERT ON derived.embedding_document FOR EACH ROW WHEN (NEW.model = '${GOOGLE.id}') EXECUTE FUNCTION derived.full_disk()`);
  await serving(at, async () => {
    await meaningMana({ stateDirectory: at.stateDirectory, use: 'google' });
    await until(async () => (await view(at)).next?.problem !== undefined);
    const now = await view(at);
    assert.match(now.next?.problem ?? '', /less than 64 MB/u);
    assert.equal(now.problem, undefined);
    assert.deepEqual(await ask(at, QUESTION), { keys: ['note/leave'], said: [] });
  });
  await alter('DROP TRIGGER full_disk ON derived.embedding_document');
  await serving(at, async () => { await ask(at, QUESTION); await ready(at); assert.equal((await view(at)).name, 'google'); });
});

test('A change that rests after a failure goes on with a later search, without a restart.', async (t) => {
  const at = await machine(t);
  await olderStore(at);
  let up = false;
  at.before = async (name, text) => { if (name === 'google' && !up && text.length < 3_000) throw new Error('No room.'); };
  await serving(at, async () => {
    await meaningMana({ stateDirectory: at.stateDirectory, use: 'google' });
    await until(async () => (await view(at)).next?.problem === 'No room.');
    up = true;
    const now = Date.now.bind(Date);
    const clock = t.mock.method(Date, 'now', () => now() + 61_000);
    try { assert.deepEqual(await ask(at, QUESTION), { keys: ['note/leave'], said: [] }); await ready(at); } finally { clock.mock.restore(); }
    assert.equal((await view(at)).name, 'google');
  });
});

test('The person can end a change, and turn the meaning off during one.', async (t) => {
  const at = await machine(t);
  await olderStore(at);
  let slow = true;
  at.before = async (name, text) => { if (slow && name === 'google' && text.startsWith('note/')) await new Promise((done) => { setTimeout(done, 100); }); };
  await serving(at, async () => {
    await meaningMana({ stateDirectory: at.stateDirectory, use: 'google' });
    const now = await meaningMana({ stateDirectory: at.stateDirectory, use: 'granite' });
    assert.deepEqual([now.name, now.next, now.ready], ['granite', undefined, 4]);
  });
  assert.deepEqual(await vectors(at), { granite: 4 });
  await serving(at, async () => {
    await meaningMana({ stateDirectory: at.stateDirectory, use: 'google' });
    assert.equal((await meaningMana({ stateDirectory: at.stateDirectory, on: false })).state, 'off');
    slow = false;
    await meaningMana({ stateDirectory: at.stateDirectory, on: true });
    await ready(at);
    assert.equal((await view(at)).name, 'google');
  });
  assert.deepEqual(await vectors(at), { google: 4 });
});

test('A small machine takes Granite and says why, and refuses what does not fit before it changes something.', async (t) => {
  const at = await machine(t, ['google', 'granite'], 1.5e9);
  await serving(at, async () => {
    await remember(at, 'note/leave', 'Employees get time off for each hour of overtime.');
    await ready(at);
    assert.deepEqual(await ask(at, QUESTION), { keys: ['note/leave'], said: [] });
  });
  assert.deepEqual(at.read.google, []);
  assert.match((await command(at, 'meaning')).out, /This machine has 1\.5 GB of memory, and the model of Google needs a machine with .* GB\. Mana Memory uses Granite\./u);
  await assert.rejects(meaningMana({ stateDirectory: at.stateDirectory, use: 'google' }), /has 1\.5 GB.*Nothing was changed/u);
  // Enough for one model, and not for two.
  at.memory = GOOGLE.machine;
  await assert.rejects(meaningMana({ stateDirectory: at.stateDirectory, use: 'google' }), /both models at once.*mana meaning off, then mana meaning use google/u);
  // The command says it before the download.
  at.files = ['granite'];
  const refused = await command(at, 'meaning', 'use', 'google');
  assert.equal(refused.code, 1);
  assert.match(`${refused.out}${refused.err}`, /^This machine has too little memory for both models at once.*Nothing was changed\.$/u);
  at.files = ['google', 'granite'];
  assert.equal((await readChoice(at.stateDirectory))?.now, 'granite');
  await serving(at, async () => {
    await meaningMana({ stateDirectory: at.stateDirectory, on: false });
    await meaningMana({ stateDirectory: at.stateDirectory, use: 'google' });
    await ready(at);
    assert.equal((await view(at)).name, 'google');
  });
  // The machine became smaller: no start of a model that ends the process.
  at.memory = 1.5e9;
  const read = at.read.google.length;
  await serving(at, async () => { assert.match((await ask(at, 'overtime')).said[0] ?? '', /Next: mana meaning use granite/u); });
  assert.equal(at.read.google.length, read);
  await serving(at, async () => { await meaningMana({ stateDirectory: at.stateDirectory, use: 'granite' }); await ready(at); assert.equal((await view(at)).name, 'granite'); });
  // Too small for each model: the words go on, and no model is started.
  at.memory = 1e9;
  at.read.granite.length = 0;
  await serving(at, async () => {
    const asked = await ask(at, 'overtime');
    assert.deepEqual(asked.keys, ['note/leave']);
    assert.match(asked.said[0] ?? '', /has 1\.0 GB of memory, and Granite needs a machine with 1\.5 GB\.$/u);
  });
  assert.deepEqual(at.read.granite, []);
  assert.equal(lacksMemory(GRANITE, 1.5e9), undefined);
});

test('A first start that fails, or that ends the process two times, gives Granite and the reason.', async (t) => {
  const at = await machine(t);
  at.before = async (name) => { if (name === 'google') throw new Error('Out of memory.'); };
  await serving(at, async () => {
    await remember(at, 'note/leave', 'Employees get time off for each hour of overtime.');
    await ready(at);
    assert.deepEqual(await ask(at, QUESTION), { keys: ['note/leave'], said: [] });
    assert.equal((await view(at)).why, 'The model of Google does not work on this machine: Out of memory.');
  });
  // The same during a change: the old model never stopped.
  await serving(at, async () => {
    await meaningMana({ stateDirectory: at.stateDirectory, use: 'google' });
    await until(async () => (await view(at)).next === undefined);
    assert.deepEqual(await ask(at, QUESTION), { keys: ['note/leave'], said: [] });
  });
  const other = await machine(t);
  await writeChoice(other.stateDirectory, { now: 'google', tries: 2 });
  await serving(other, async () => {
    await remember(other, 'note/leave', 'Employees get time off for each hour of overtime.');
    await ready(other);
    assert.match((await view(other)).why ?? '', /ended two times/u);
  });
  assert.deepEqual(other.read.google, []);
});

test('A store without the files of Granite says what to fetch, and a damaged choice is made again from the vectors.', async (t) => {
  const at = await machine(t, ['google']);
  at.before = async () => { throw new Error('Out of memory.'); };
  await serving(at, async () => {
    await remember(at, 'note/leave', 'Employees get time off for each hour of overtime.');
    await until(async () => (await readChoice(at.stateDirectory))?.now === 'granite');
    assert.match((await ask(at, 'overtime')).said[0] ?? '', /mana meaning get/u);
    assert.equal((await view(at)).wanted, 'granite');
  });
  const other = await machine(t);
  await olderStore(other);
  await writeFile(join(other.stateDirectory, 'models', 'choice.json'), 'cut');
  await serving(other, async () => { assert.deepEqual((await ask(other, QUESTION)).keys, ['note/leave']); });
  assert.deepEqual(await readChoice(other.stateDirectory), { now: 'granite' });
});

test('A memory that is dismissed during a change has no vector of either model.', async (t) => {
  const at = await machine(t);
  await olderStore(at);
  await serving(at, async () => {
    await meaningMana({ stateDirectory: at.stateDirectory, use: 'google' });
    const [hit] = await searchMana({ stateDirectory: at.stateDirectory, query: 'lease' });
    await dismissMemoryMana({ stateDirectory: at.stateDirectory, artifactId: hit?.artifactId as string, reason: 'It ended.' });
    await ready(at);
  });
  assert.equal((await vectors(at))['google'], 3);
  await serving(at, async () => { await remember(at, 'note/new', 'A new one.'); await ready(at); });
  assert.deepEqual(await vectors(at), { google: 4 });
});

test('The download says its size and its source first, keeps whole files, and says what to do without internet.', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mana-memory-get-')));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const file = (name: string) => ({ name, from: `onnx/${name}`, bytes: name.length, sha256: createHash('sha256').update(name).digest('hex') });
  const model: BuiltInModel = { ...GOOGLE, files: [file('one'), file('two!')] };
  const folder = modelFolders(root, model)[1] as string;
  const steps: string[] = [];
  const tell = (line: string): void => { steps.push(line); };
  await assert.rejects(getModel(root, model, tell, async () => assert.fail('no fetch'), 1_000), /needs 67 MB on the disk.*Nothing was fetched/u);
  assert.equal(steps.length, 0);
  let online = 1;
  const net = (async (address: string) => {
    steps.push(address);
    if (online-- <= 0) throw new TypeError('fetch failed');
    return new Response(address.split('/').at(-1));
  }) as typeof fetch;
  await assert.rejects(getModel(root, model, tell, net), /huggingface\.co cannot be reached.*same command again/u);
  assert.match(steps[0] ?? '', /^Fetching EmbeddingGemma 2, by Google: 0 MB, one time, from https:\/\/huggingface\.co\/onnx-community\/embeddinggemma-2-ONNX$/u);
  assert.equal(steps[2], `${GOOGLE.source}/onnx/one`);
  assert.deepEqual(await readdir(folder), ['one']);
  online = 1;
  await getModel(root, model, tell, net);
  assert.equal(await readFile(join(folder, 'two!'), 'utf8'), 'two!');
  assert.equal(steps.filter((line) => line.endsWith('/one')).length, 1);
  await getModel(root, model, tell, async () => assert.fail('all are here'));
  for (const one of [GOOGLE, GRANITE]) assert.match(one.source, /\/resolve\/[0-9a-f]{40}$/u);
  assert.deepEqual([sizeOf(GOOGLE), sizeOf(GRANITE)], [206_690_052, 86_551_180]);
});

const here = await access(new URL(`../models/${GOOGLE.folder}/tokenizer.json`, import.meta.url)).then(() => true, () => false);
test('Each real model puts a French question near its English memory, and one takes the place of the other.', { skip: here ? false : 'the models are not in this tree' }, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mana-memory-real-')));
  t.after(async () => { await settleMeaning(); await rm(root, { recursive: true, force: true }); });
  const at = { stateDirectory: join(root, 'store') } as Machine;
  await initializeMana(at.stateDirectory);
  const asked = async (): Promise<void> => {
    let keys: readonly (string | undefined)[] = [];
    for (let turn = 0; turn < 20 && keys[0] !== 'note/leave'; turn += 1) ({ keys } = await ask(at, 'Que se passe-t-il quand je travaille trop tard le soir ?'));
    assert.equal(keys[0], 'note/leave');
  };
  await serving(at, async () => {
    await meaningMana({ stateDirectory: at.stateDirectory, use: 'granite' });
    await remember(at, 'note/leave', 'Employees get time off for each hour of overtime.');
    await remember(at, 'note/rent', 'The lease of the office ends in May.');
    await remember(at, 'note/backup', 'The backup runs each night at two.');
    await ready(at);
    await asked();
    await meaningMana({ stateDirectory: at.stateDirectory, use: 'google' });
    await ready(at);
    assert.equal((await view(at)).name, 'google');
    await asked();
  });
});
