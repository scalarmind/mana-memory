import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { access, chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  dismissMemoryMana, grantLocalAgentMana, initializeMana, LOCAL_PERSON, meaningMana, rememberInteractionMana, requesterForGrantMana, retrieveContextMana, searchMana,
} from '../src/application.ts';
import { main } from '../src/cli.ts';
import { settleMeaning, useMeaningModel } from '../src/local/meaning.ts';
import { fetchModel, findModel, modelFolders, serverModel, workerModel, type MeaningModel } from '../src/local/meaning-model.ts';
import { createDatabaseRuntime, openDatabase } from '../src/storage/database.ts';
import { assertPrivateStateDirectory } from '../src/storage/state-directory.ts';

// The real model, when its files are here: the image has them, the source repository does not.
const here = await access(new URL('../models/', import.meta.url)).then(() => true, () => false);

// A model of four subjects: a text about one of them points in its direction.
const SUBJECTS = [/overtime|extra hours|time off/iu, /welder|workshop/iu, /payroll|salary/iu, /lease|rent/iu];
function fakeModel(id = 'test/subjects'): MeaningModel & { readonly read: string[] } {
  const read: string[] = [];
  return {
    id, read, close: async () => undefined,
    embed: async (text) => { read.push(text); return [...SUBJECTS.map((subject) => subject.test(text) ? 1 : 0), 0.2]; },
  };
}

async function store(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mana-memory-meaning-')));
  t.after(async () => { await settleMeaning(); await rm(root, { recursive: true, force: true }); });
  const stateDirectory = join(root, 'store');
  await initializeMana(stateDirectory);
  const remember = async (memoryKey: string, text: string, extra: object = {}) => rememberInteractionMana({
    stateDirectory, interactionId: memoryKey.replaceAll('/', '-'), memoryType: 'case', memoryKey, title: memoryKey, text, audience: 'private', ...extra,
  });
  const keys = async (query: string, extra: object = {}) => (await searchMana({ stateDirectory, query, ...extra })).map((result) => result.memoryKey);
  // A one-shot command settles the same way; the next call gives the model again.
  const settle = async (model: MeaningModel) => { await settleMeaning(20_000); useMeaningModel(stateDirectory, model); };
  return { stateDirectory, remember, keys, settle };
}

// The server that holds the store. One question gives the memories and what the
// search says; `read` waits until no text waits for the model; `later` moves the clock.
async function serving(t: TestContext, stateDirectory: string, work: (at: {
  readonly ask: (query: string) => Promise<{ readonly keys: readonly (string | undefined)[]; readonly said: readonly string[] }>;
  readonly read: () => Promise<Awaited<ReturnType<typeof meaningMana>>>;
  readonly later: (ms: number) => void;
}) => Promise<void>): Promise<void> {
  const server = await createDatabaseRuntime((await assertPrivateStateDirectory(stateDirectory)).database);
  let ahead = 0;
  const now = Date.now.bind(Date);
  const clock = t.mock.method(Date, 'now', () => now() + ahead);
  try {
    await server.run(async () => work({
      ask: async (query) => {
        const said: string[] = [];
        const say = (line: string): void => { said.push(line); };
        const found = await searchMana({ stateDirectory, query, onWordsAlone: say, onUnread: say });
        return { keys: found.map((result) => result.memoryKey), said };
      },
      read: async () => {
        for (;;) {
          const view = await meaningMana({ stateDirectory });
          if (view.problem !== undefined || view.ready + (view.unread ?? 0) >= view.memories) return view;
          await new Promise((done) => { setTimeout(done, 10); });
        }
      },
      later: (ms) => { ahead += ms; },
    }));
  } finally {
    clock.mock.restore();
    await settleMeaning();
    await server.close();
  }
}
const UNREAD = (count: number): string => `Memories that the model has not read, so only their own words find them: ${count}.`;
const MINUTE = 61_000;

test('A model that fails one time on a memory reads it at once, and the search finds it by its meaning.', async (t) => {
  const { stateDirectory, remember } = await store(t);
  await remember('note/leave', 'Overtime is paid back as leave.');
  await remember('note/long', `Payroll runs on day three. ${'And so on. '.repeat(300)} The last line names a welder.`);
  await settleMeaning();
  const good = fakeModel();
  const failed = new Set<string>();
  useMeaningModel(stateDirectory, { ...good, embed: async (text, asked) => {
    if (asked !== true && text.startsWith('note/') && text.length !== 2_000 && !failed.has(text)) { failed.add(text); throw new Error('Ollama answered HTTP 500.'); }
    return good.embed(text, asked);
  } });
  await serving(t, stateDirectory, async ({ ask, read }) => {
    await ask('anything');
    assert.deepEqual(await read(), { state: 'on', model: 'test/subjects', ready: 2, memories: 2 });
    assert.equal(failed.size, 2);
    const answer = await ask('compensation for extra hours');
    assert.deepEqual([answer.keys[0], answer.said], ['note/leave', []]);
    assert.equal((await ask('workshop')).keys[0], 'note/long', 'the vector is of the whole text, not of its start');
  });
});

test('A model that reads no memory for a while reads them all later, and until then the words decide and say so.', async (t) => {
  const { stateDirectory, remember } = await store(t);
  await remember('note/leave', 'Overtime is paid back as leave.');
  await remember('note/rent', 'The lease ends in May.');
  await settleMeaning();
  const good = fakeModel();
  let busy = true;
  let tries = 0;
  // It answers one word and a question, and no memory: a server with too much to do.
  useMeaningModel(stateDirectory, { ...good, embed: async (text, asked) => {
    if (text.startsWith('note/')) { tries += 1; if (busy) throw new Error('Ollama answered HTTP 503.'); }
    return good.embed(text, asked);
  } });
  await serving(t, stateDirectory, async ({ ask, read, later }) => {
    await ask('anything');
    assert.equal((await read()).unread, 2);
    assert.equal(tries, 4);
    assert.deepEqual(await ask('extra hours'), { keys: [], said: ['the model has not read all your memories yet'] });
    assert.deepEqual((await ask('lease')).keys, ['note/rent']);
    assert.equal(tries, 4, 'it rests');
    busy = false;
    later(MINUTE);
    await ask('extra hours');
    for (let view = await read(); view.unread !== undefined; view = await read()) await new Promise((done) => { setTimeout(done, 10); });
    assert.deepEqual(await ask('extra hours'), { keys: ['note/leave'], said: [] });
  });
});

test('A memory that the model never reads is tried five times, also over restarts, holds up no other, and each search says that it is there.', async (t) => {
  const { stateDirectory, remember } = await store(t);
  await remember('note/cursed', 'The cursed note is on floor two.');
  for (let place = 0; place < 9; place += 1) await remember(`note/rent-${place}`, `The lease of house ${place} ends in May.`);
  await remember('note/leave', 'Overtime is paid back as leave.');
  await settleMeaning();
  const good = fakeModel();
  let tries = 0;
  let cured = false;
  const model: MeaningModel = { ...good, embed: async (text, asked) => {
    if (text.includes('cursed') && !cured) { tries += 1; throw new Error('Ollama answered HTTP 400.'); }
    return good.embed(text, asked);
  } };
  // The run ends, then a new process begins: it knows what was tried.
  const restart = async (): Promise<void> => { await settleMeaning(60_000); useMeaningModel(stateDirectory, model); };
  await restart();
  await serving(t, stateDirectory, async ({ ask, read, later }) => {
    const [hour, day] = [60 * MINUTE, 24 * 60 * MINUTE];
    // One round is two tries: the text, and the text again when the model answers another one.
    for (const [rest, all] of [[0, 2], [0, 2], [MINUTE, 4], [MINUTE, 4], [10 * MINUTE, 6], [10 * MINUTE, 6], [hour, 8], [hour, 8], [day, 10], [day, 10], [30 * day, 10]] as const) {
      later(rest);
      await ask('anything');
      await restart();
      assert.equal(tries, all);
      assert.deepEqual(await meaningMana({ stateDirectory }), { state: 'on', model: 'test/subjects', ready: 10, memories: 11, unread: 1 });
      const answer = await ask('extra hours');
      await restart();
      // The first time it can be a brief failure, so the words decide. Then the others count by their meaning again.
      if (all === 2) assert.deepEqual(answer, { keys: [], said: ['the model has not read all your memories yet'] });
      else assert.deepEqual([answer.keys[0], answer.said], ['note/leave', [UNREAD(1)]]);
    }
    assert.ok((await ask('floor two')).keys.includes('note/cursed'), 'its words find it');
    // The person repaired the model.
    cured = true;
    await meaningMana({ stateDirectory, on: true });
    assert.equal((await read()).ready, 11);
    assert.deepEqual((await ask('extra hours')).said, []);
  });
});

test('A memory that takes the model down does not hold up the others, and a model that is down blames no memory.', async (t) => {
  const { stateDirectory, remember } = await store(t);
  for (let place = 0; place < 5; place += 1) await remember(`note/rent-${place}`, `The lease of house ${place} ends in May.`);
  await remember('note/heavy', 'The heavy note is on floor two.');
  await remember('note/leave', 'Overtime is paid back as leave.');
  await settleMeaning();
  const good = fakeModel();
  let down = true;
  const model: MeaningModel = { ...good, embed: async (text, asked) => {
    if (text.includes('heavy')) down = true;
    if (down && asked !== true) throw new Error('The model stopped.');
    return good.embed(text, asked);
  } };
  useMeaningModel(stateDirectory, model);
  await serving(t, stateDirectory, async ({ ask, later }) => {
    const round = async () => {
      later(MINUTE);
      const answer = await ask('extra hours');
      await settleMeaning(60_000);
      useMeaningModel(stateDirectory, model);
      const { ready, unread } = await meaningMana({ stateDirectory });
      return { answer, ready, unread };
    };
    for (let turn = 0; turn < 3; turn += 1) {
      const { answer, ready, unread } = await round();
      assert.deepEqual([answer.said, ready, unread], [['the model has not read all your memories yet'], 0, undefined]);
    }
    // The model comes back within a minute after each stop.
    down = false;
    assert.equal((await round()).unread, 1);
    down = false;
    assert.equal((await round()).ready, 6);
    const { answer } = await round();
    assert.deepEqual([answer.keys[0], answer.said], ['note/leave', [UNREAD(1)]]);
  });
});

test('A question in other words finds the memory, in search and in a context pack.', async (t) => {
  const { stateDirectory, remember, keys, settle } = await store(t);
  assert.equal((await meaningMana({ stateDirectory, on: false })).state, 'off');
  await remember('note/leave', 'Overtime is paid back as leave.');
  await remember('note/advert', 'The advert for a welder is online.');
  await remember('note/rent', 'The lease ends in May.');
  assert.deepEqual(await keys('compensation for extra hours'), [], 'the words alone find nothing');
  await meaningMana({ stateDirectory, on: true });
  await settleMeaning();
  const model = fakeModel();
  useMeaningModel(stateDirectory, model);
  await keys('anything');
  await settle(model);
  assert.deepEqual(await meaningMana({ stateDirectory }), { state: 'on', model: 'test/subjects', ready: 3, memories: 3 });
  assert.equal((await keys('compensation for extra hours'))[0], 'note/leave');
  assert.equal((await keys('advert extra'))[0], 'note/advert', 'a word still counts');
  const pack = await retrieveContextMana({ stateDirectory, query: 'compensation for extra hours' });
  assert.match(JSON.stringify(pack), /Overtime is paid back as leave/u);
});

test('While the model still reads the memories, the words decide alone.', async (t) => {
  const { stateDirectory, remember, keys, settle } = await store(t);
  const model = fakeModel();
  useMeaningModel(stateDirectory, model);
  for (let place = 0; place < 12; place += 1) await remember(`note/lease-${place}`, `The lease of house ${place} ends in May.`);
  await remember('note/leave', 'Extra hours are paid back as leave.');
  await remember('note/printer', 'The printer stands on floor two.');
  await settle(model);
  assert.equal((await meaningMana({ stateDirectory })).ready, 14);
  assert.ok((await keys('overtime printer')).includes('note/leave'));
  // As after an upgrade or an import: the model has not reached one memory yet.
  await settleMeaning();
  const paths = await assertPrivateStateDirectory(stateDirectory);
  const database = await openDatabase(paths.database, paths.tenant);
  await database.query("DELETE FROM derived.embedding_document WHERE artifact_id IN (SELECT artifact_id FROM canon.memory_record WHERE memory_key = 'note/printer')");
  await database.close();
  useMeaningModel(stateDirectory, { ...model, embed: async (text, asked) => {
    if (asked !== true) throw new Error('The model still reads.');
    return model.embed(text, asked);
  } });
  assert.deepEqual(await keys('overtime printer'), ['note/printer'], 'the memory that holds the word is not hidden');
  // The model never reads a restricted memory, so nobody waits for it.
  useMeaningModel(stateDirectory, model);
  await remember('note/safe', 'The code of the safe is in the office.', { classification: 'restricted' });
  await settle(model);
  assert.ok((await keys('overtime printer')).includes('note/leave'));
});

test('One memory that the model cannot read does not hold up the others, and the search does not wait for it.', async (t) => {
  const { stateDirectory, remember, keys } = await store(t);
  const good = fakeModel();
  // As a model server on this machine: it refuses a text that is too long, and one text at every length.
  const model: MeaningModel = { ...good, embed: async (text, asked) => {
    if (text.length > 2_000 || text.includes('cursed')) throw new Error('Ollama answered HTTP 400.');
    return good.embed(text, asked);
  } };
  useMeaningModel(stateDirectory, model);
  for (let place = 0; place < 10; place += 1) await remember(`note/cursed-${place}`, `The cursed note ${place} on floor two.`);
  await remember('note/long', `Extra hours are paid back as leave. ${'And so on. '.repeat(400)}`);
  await remember('note/rent', 'The lease ends in May.');
  await settleMeaning();
  useMeaningModel(stateDirectory, model);
  const server = await createDatabaseRuntime((await assertPrivateStateDirectory(stateDirectory)).database);
  t.after(async () => { await settleMeaning(); await server.close(); });
  await server.run(async () => {
    await keys('anything');
    await settleMeaning(60_000);
    useMeaningModel(stateDirectory, model);
    const now = Date.now();
    t.mock.method(Date, 'now', () => now + MINUTE);
    await keys('anything');
    await settleMeaning(60_000);
    useMeaningModel(stateDirectory, model);
    assert.deepEqual(await meaningMana({ stateDirectory }), { state: 'on', model: 'test/subjects', ready: 2, memories: 12, unread: 10 }, 'no problem: the model works');
    const why: string[] = [];
    const unread: string[] = [];
    const found = await searchMana({ stateDirectory, query: 'compensation for overtime', onWordsAlone: (line) => { why.push(line); }, onUnread: (line) => { unread.push(line); } });
    assert.deepEqual(unread, [UNREAD(10)]);
    assert.equal(found[0]?.memoryKey, 'note/long', 'the start of a long memory is read');
    assert.equal(why.length, 0);
    assert.ok((await keys('cursed')).includes('note/cursed-3'), 'the words find it');
    await searchMana({ stateDirectory, query: 'cursed', onWordsAlone: (line) => { why.push(line); } });
    assert.deepEqual(why, ['the model could not read this question']);
    assert.equal((await keys('compensation for overtime'))[0], 'note/long', 'and the next question is read');
    const state = await command(t, stateDirectory, 'meaning');
    assert.deepEqual([state.code, state.err], [0, []]);
    assert.match(state.out, /not read by the model, found by their words: 10\. To try them again now: mana meaning on/u);
  });
});

test('A memory that was stored just before a question in other words is found, and a slow model is not waited for.', async (t) => {
  const { stateDirectory, remember } = await store(t);
  const good = fakeModel();
  let held: Promise<void> = Promise.resolve();
  let begun = (): void => undefined;
  const beginning = async (work: Promise<unknown>): Promise<void> => { const first = new Promise<void>((done) => { begun = done; }); await work; await first; };
  useMeaningModel(stateDirectory, { ...good, embed: async (text, asked) => {
    if (asked !== true) begun();
    if (asked !== true) await held.then(async () => new Promise((done) => { setTimeout(done, 40); }));
    return good.embed(text, asked);
  } });
  const server = await createDatabaseRuntime((await assertPrivateStateDirectory(stateDirectory)).database);
  t.after(async () => { await settleMeaning(); await server.close(); });
  await server.run(async () => {
    const asked = async () => {
      const why: string[] = [];
      const found = await searchMana({ stateDirectory, query: 'compensation for extra hours', onWordsAlone: (line) => { why.push(line); } });
      return [found[0]?.memoryKey, ...why];
    };
    await beginning(remember('note/leave', 'Overtime is paid back as leave.'));
    assert.deepEqual(await asked(), ['note/leave']);
    let release = (): void => undefined;
    held = new Promise((done) => { release = done; });
    await beginning(remember('note/shelf', 'The shelf is empty.'));
    assert.equal((await asked()).at(-1), 'the model has not read all your memories yet', 'it answers while the model still reads');
    release();
  });
});

test('A model that comes back reads what waited, with no new memory and no restart.', async (t) => {
  const { stateDirectory, remember, keys } = await store(t);
  await remember('note/leave', 'Overtime is paid back as leave.');
  await settleMeaning();
  const good = fakeModel();
  let up = false;
  useMeaningModel(stateDirectory, { ...good, embed: async (text) => { if (!up) throw new Error('Ollama is not running.'); return good.embed(text); } });
  const server = await createDatabaseRuntime((await assertPrivateStateDirectory(stateDirectory)).database);
  t.after(async () => { await settleMeaning(); await server.close(); });
  await server.run(async () => {
    const asked = async () => {
      const why: string[] = [];
      await searchMana({ stateDirectory, query: 'extra hours', onWordsAlone: (line) => { why.push(line); } });
      return why;
    };
    assert.deepEqual(await asked(), ['Ollama is not running.']);
    up = true;
    assert.deepEqual(await asked(), ['Ollama is not running.'], 'it rests for a minute');
    const now = Date.now();
    t.mock.method(Date, 'now', () => now + 61_000);
    assert.deepEqual(await asked(), ['the model has not read all your memories yet']);
    for (let turn = 0; turn < 200 && (await meaningMana({ stateDirectory })).ready === 0; turn += 1) await new Promise((done) => { setTimeout(done, 25); });
    assert.deepEqual(await asked(), []);
    assert.deepEqual(await keys('extra hours'), ['note/leave']);
    assert.equal((await meaningMana({ stateDirectory })).problem, undefined);
  });
});

test('A search with no model says so each time, and not when the person turned the meaning off.', { skip: here ? 'the image has a good model' : false }, async (t) => {
  const { stateDirectory, remember } = await store(t);
  await remember('note/rent', 'The lease ends in May.');
  for (let turn = 0; turn < 2; turn += 1) {
    assert.deepEqual((await command(t, stateDirectory, 'search', 'lease')).err,
      ['not judged: judged search is off', 'searched by words alone: the model of the search by meaning is not here. Next: mana meaning get']);
  }
  await meaningMana({ stateDirectory, on: false });
  assert.deepEqual((await command(t, stateDirectory, 'search', 'lease')).err, ['not judged: judged search is off']);
});

test('The vector of a memory that the requester may not read changes nothing for them.', async (t) => {
  const { stateDirectory, remember, keys, settle } = await store(t);
  const model = fakeModel();
  useMeaningModel(stateDirectory, model);
  await remember('note/leave', 'Overtime is paid back as leave.');
  await remember('note/rent', 'The lease ends in May.');
  const { grantId } = await grantLocalAgentMana({ stateDirectory, actingAgent: 'agent:codex' });
  const requester = await requesterForGrantMana({ stateDirectory, grantId, principalId: LOCAL_PERSON, actingAgent: 'agent:codex' });
  assert.ok(requester);
  await settle(model);
  const before = await searchMana({ stateDirectory, query: 'salary and extra hours', requester });
  await remember('note/closed', 'The salary of each person. Marker-restricted.', { classification: 'restricted' });
  const old = await remember('note/old', 'Payroll ran on day three.');
  await dismissMemoryMana({ stateDirectory, artifactId: old.artifactId, reason: 'It is not true.' });
  await settle(model);
  assert.deepEqual(await searchMana({ stateDirectory, query: 'salary and extra hours', requester }), before);
  const mine = await keys('what do people earn as a salary');
  assert.equal(mine[0], 'note/closed', 'the person reads it');
  assert.ok(!mine.includes('note/old'), 'a dismissed memory is not found');
});

test('A dismissed, superseded or restricted memory has no vector, and off then on makes none.', async (t) => {
  const { stateDirectory, remember, keys, settle } = await store(t);
  const paths = await assertPrivateStateDirectory(stateDirectory);
  const query = async <Row>(sql: string) => {
    const database = await openDatabase(paths.database, paths.tenant);
    try { return (await database.query<Row>(sql)).rows; } finally { await database.close(); }
  };
  const vectors = async () => (await query<{ title: string }>(
    'SELECT v.title FROM derived.embedding_document e JOIN canon.document_version v ON v.document_id = e.document_id ORDER BY 1')).map((row) => row.title);
  const model = fakeModel();
  useMeaningModel(stateDirectory, model);
  const secret = await remember('note/secret', 'The salary of each person.', { classification: 'restricted' });
  const old = await remember('note/old', 'Payroll ran on day three.');
  await remember('note/rent', 'The lease ends in May.', { title: 'rent, first' });
  await remember('note/leave', 'Overtime is paid back as leave.');
  await settle(model);
  assert.deepEqual(await vectors(), ['note/leave', 'note/old', 'rent, first']);
  assert.ok(!model.read.some((text) => text.includes('salary')), 'the model never reads a restricted memory');
  // At once: the model is not asked first, and this process has written nothing behind the call.
  await dismissMemoryMana({ stateDirectory, artifactId: old.artifactId, reason: 'It is not true.' });
  await dismissMemoryMana({ stateDirectory, artifactId: secret.artifactId, reason: 'It is not true.' });
  assert.deepEqual(await vectors(), ['note/leave', 'rent, first']);
  await remember('note/rent', 'The lease ends in June.', { interactionId: 'rent-2', title: 'rent, second', changeReason: 'The date moved.' });
  assert.deepEqual(await vectors(), ['note/leave']);
  await settle(model);
  assert.deepEqual(await vectors(), ['note/leave', 'rent, second']);
  await meaningMana({ stateDirectory, on: false });
  assert.deepEqual(await vectors(), []);
  await meaningMana({ stateDirectory, on: true });
  const again = fakeModel();
  useMeaningModel(stateDirectory, again);
  await keys('anything');
  await settle(again);
  assert.deepEqual(await vectors(), ['note/leave', 'rent, second']);
  assert.equal(again.read.filter((text) => !['anything', 'ready'].includes(text)).length, 2);
  assert.deepEqual(await meaningMana({ stateDirectory }), { state: 'on', model: 'test/subjects', ready: 2, memories: 2 });
  // A memory that is deleted, whatever deleted it.
  await query("UPDATE canon.artifact SET deleted_seq = created_seq WHERE artifact_id IN (SELECT artifact_id FROM canon.document_version WHERE title = 'note/leave')");
  await remember('note/advert', 'The advert for a welder is online.', { classification: 'restricted' });
  assert.deepEqual(await vectors(), ['rent, second']);
});

test('Another model writes every vector again, and off deletes them.', async (t) => {
  const { stateDirectory, remember, keys, settle } = await store(t);
  const first = fakeModel('test/one');
  useMeaningModel(stateDirectory, first);
  await remember('note/leave', 'Overtime is paid back as leave.');
  await remember('note/rent', 'The lease ends in May.');
  await settle(first);
  assert.equal(first.read.filter((text) => text !== 'ready').length, 2, 'a memory is read one time');
  const second = fakeModel('test/two');
  useMeaningModel(stateDirectory, second);
  assert.equal((await meaningMana({ stateDirectory })).ready, 0, 'a vector of another model does not count');
  await keys('lease');
  await settle(second);
  assert.equal((await meaningMana({ stateDirectory })).ready, 2);
  useMeaningModel(stateDirectory, first);
  assert.equal((await meaningMana({ stateDirectory })).ready, 0, 'the vectors of the first model are gone');
  const off = await meaningMana({ stateDirectory, on: false });
  assert.deepEqual([off.state, off.ready], ['off', 0]);
  assert.deepEqual(await keys('extra hours'), []);
  assert.deepEqual(await keys('lease'), ['note/rent']);
});

test('A model that fails leaves the search to the words, and the reason is shown.', async (t) => {
  const { stateDirectory, remember, keys } = await store(t);
  useMeaningModel(stateDirectory, { id: 'test/broken', embed: async () => { throw new Error('The model is broken.'); }, close: async () => undefined });
  await remember('note/rent', 'The lease ends in May.');
  assert.deepEqual(await keys('lease'), ['note/rent']);
  assert.equal((await meaningMana({ stateDirectory })).problem, 'The model is broken.');
});

test('A model file with another content is refused and not kept.', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'mana-memory-model-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = [{ name: 'model.onnx', from: 'model.onnx', bytes: 1, sha256: '0'.repeat(64) }];
  await assert.rejects(fetchModel(root, async () => new Response('other'), files), /not the expected one/u);
  await assert.rejects(fetchModel(root, async () => new Response('', { status: 404 }), files), /HTTP 404/u);
  assert.deepEqual(await readdir(root), []);
});

test('A damaged model file is not used, and the next fetch replaces it.', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mana-memory-model-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const good = Buffer.from('the good model');
  const files = [{ name: 'model.onnx', from: 'model.onnx', bytes: good.length, sha256: createHash('sha256').update(good).digest('hex') }];
  const folder = join(root, 'image');
  const path = join(folder, 'model.onnx');
  const find = async (again = false) => findModel(root, again, files, [folder]);
  let fetched = 0;
  const get = async () => fetchModel(folder, async () => { fetched += 1; return new Response(good); }, files);
  assert.deepEqual(await find(), {});
  await get();
  // The image is built by root, and the server runs as another user.
  assert.equal((await stat(folder)).mode & 0o777, 0o755);
  assert.equal((await stat(path)).mode & 0o444, 0o444);
  assert.deepEqual(await find(), { folder });
  if (process.getuid?.() !== 0) {
    await chmod(folder, 0o000);
    assert.deepEqual(await find(), { unreadable: 'model.onnx' }, 'a file that may not be read is not called damaged');
    await chmod(folder, 0o755);
  }
  // The result is kept beside the size and the times: the same file is not read again.
  const kept = join(root, 'models', 'checked.json');
  const stamp = (JSON.parse(await readFile(kept, 'utf8')) as Record<string, string>)[path];
  assert.match(stamp ?? '', new RegExp(`^${good.length} .+ ${files[0]?.sha256}$`, 'u'));
  // Same size, and the time of the file put back.
  const { atime, mtime } = await stat(path);
  await writeFile(path, 'the evil model');
  await utimes(path, atime, mtime);
  assert.deepEqual(await find(), { damaged: 'model.onnx' });
  // Even a store that says the file is good does not help a fetch.
  const { size, mtimeMs, ctimeMs } = await stat(path);
  await writeFile(kept, JSON.stringify({ [path]: `${size} ${mtimeMs} ${ctimeMs} ${files[0]?.sha256}` }));
  assert.deepEqual(await find(), { folder }, 'a later start is cheap');
  assert.deepEqual(await find(true), { damaged: 'model.onnx' });
  await get();
  assert.equal(await readFile(path, 'utf8'), 'the good model');
  await get();
  assert.equal(fetched, 2, 'a good file is not fetched again');
  assert.deepEqual(await find(), { folder });
  await writeFile(path, 'cut');
  assert.deepEqual(await find(), { damaged: 'model.onnx' });
});

// One command, with what it writes to the two outputs. The process writes some lines itself.
async function command(t: TestContext, stateDirectory: string, ...args: readonly string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const write = t.mock.method(process.stderr, 'write', (line: string) => { err.push(line.trimEnd()); return true; });
  try {
    const code = await main([...args, '--state', stateDirectory], {}, { log: (line) => { out.push(line); }, error: (line) => { err.push(line); } });
    return { code, out: out.join('\n'), err };
  } finally {
    write.mock.restore();
  }
}

test('A search with a damaged model file says so in one line, and the state names the repair.', { skip: here ? 'the image has a good model' : false }, async (t) => {
  const { stateDirectory, remember } = await store(t);
  await remember('note/rent', 'The lease ends in May.');
  const folder = modelFolders(stateDirectory)[1] as string;
  await mkdir(folder, { recursive: true });
  for (const name of ['model.onnx', 'tokenizer.json']) await writeFile(join(folder, name), 'cut');
  const damaged = 'The model file model.onnx is damaged. Next: mana meaning get.';
  const searched = await command(t, stateDirectory, 'search', 'lease');
  assert.equal(searched.code, 0);
  assert.match(searched.out, /note\/rent/u);
  assert.deepEqual(searched.err.filter((line) => line.includes('model')), [`searched by words alone: ${damaged}`]);
  const state = await command(t, stateDirectory, 'meaning');
  assert.deepEqual([state.code, state.out, state.err], [1, 'search by meaning: off', [`problem: ${damaged}`]]);
});

test('agent add says that the model is not here, unless the person chose to have none.', { skip: here ? 'the image has a good model' : false }, async (t) => {
  const { stateDirectory } = await store(t);
  const added = async (name: string, environment: Record<string, string> = {}) => {
    const out: string[] = [];
    assert.equal(await main(['agent', 'add', name, '--state', stateDirectory], environment, { log: (line) => { out.push(line); }, error: () => undefined }), 0);
    return out.some((line) => line.startsWith('Search finds words only') && line.endsWith('Next: mana meaning get'));
  };
  assert.equal(await added('absent'), true);
  assert.equal(await added('server', { MANA_MODEL_PROVIDER: 'ollama' }), false);
  const folder = modelFolders(stateDirectory)[1] as string;
  await mkdir(folder, { recursive: true });
  for (const name of ['model.onnx', 'tokenizer.json']) await writeFile(join(folder, name), 'cut');
  assert.equal(await added('damaged'), true);
  assert.equal((await command(t, stateDirectory, 'meaning', 'off')).code, 0);
  assert.equal(await added('off'), false);
});

test('A search that did not wait for the model says so in one line.', async (t) => {
  const { stateDirectory, remember } = await store(t);
  await remember('note/rent', 'The lease ends in May.');
  await settleMeaning();
  const slow = () => ({ id: 'test/slow', close: async () => undefined, embed: async () => new Promise<readonly number[]>((done) => { setTimeout(() => done([1]), 3_300); }) });
  useMeaningModel(stateDirectory, slow());
  const late = await command(t, stateDirectory, 'search', 'lease');
  assert.match(late.out, /note\/rent/u);
  assert.deepEqual(late.err, ['not judged: judged search is off', 'searched by words alone: the model was not ready in 3 seconds']);
  useMeaningModel(stateDirectory, fakeModel());
  assert.deepEqual((await command(t, stateDirectory, 'search', 'lease')).err, ['not judged: judged search is off', 'searched by words alone: the model has not read all your memories yet']);
  useMeaningModel(stateDirectory, fakeModel());
  await command(t, stateDirectory, 'meaning', 'on');
  useMeaningModel(stateDirectory, fakeModel());
  assert.deepEqual((await command(t, stateDirectory, 'search', 'lease')).err, ['not judged: judged search is off']);
});

test('A model server is one on this machine only.', async (t) => {
  assert.equal(serverModel({}), undefined);
  for (const provider of ['bedrock', 'remote', 'other']) assert.throws(() => serverModel({ MANA_MODEL_PROVIDER: provider }), /this machine only/u);
  assert.throws(() => serverModel({ MANA_MODEL_PROVIDER: 'ollama', MANA_OLLAMA_URL: 'http://192.168.1.4:11434' }), /local HTTP URL/u);
  assert.throws(() => serverModel({ MANA_MODEL_PROVIDER: 'lmstudio', MANA_LM_STUDIO_URL: 'https://models.example', MANA_LM_STUDIO_EMBED_MODEL: 'm' }), /local HTTP URL/u);
  const asked: unknown[] = [];
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (part) => { body += String(part); }).on('end', () => { asked.push(JSON.parse(body)); response.end(JSON.stringify({ embeddings: [[0.6, 0.8]] })); });
  });
  await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done); });
  t.after(() => server.close());
  const address = server.address() as { port: number };
  const model = serverModel({ MANA_MODEL_PROVIDER: 'ollama', MANA_OLLAMA_URL: `http://127.0.0.1:${address.port}` });
  assert.equal(model?.id, 'ollama/embeddinggemma');
  assert.deepEqual(await model?.embed('a text'), [0.6, 0.8]);
  assert.deepEqual(asked, [{ model: 'embeddinggemma', input: ['a text'], truncate: false }]);
});

test('The worker takes a question first, starts again after it stopped, and reports a crash.', async () => {
  const script = new URL(`data:text/javascript,${encodeURIComponent(`
    import { parentPort } from 'node:worker_threads'; let count = 0;
    parentPort.on('message', ({ text }) => { if (text === 'crash') process.exit(3); count += 1; setTimeout(() => parentPort.postMessage({ vector: [count] }), 5); });`)}`);
  const model = workerModel('test/worker', '/nowhere', 60_000, script);
  const order: string[] = [];
  const ask = async (text: string, first = false) => model.embed(text, first).then((vector) => { order.push(text); return vector; });
  await Promise.all([ask('one'), ask('two'), ask('three'), ask('question', true)]);
  assert.deepEqual(order, ['one', 'question', 'two', 'three']);
  await model.close();
  assert.deepEqual(await ask('again'), [1], 'a new worker counts from one');
  await assert.rejects(model.embed('crash'), /stopped/u);
  assert.deepEqual(await ask('after'), [1]);
  await model.close();
});

test('The built-in model puts a French question near its English memory.', { skip: here ? false : 'the model is not in this tree' }, async (t) => {
  const { stateDirectory, remember, keys } = await store(t);
  await remember('note/leave', 'Employees get time off for each hour of overtime.');
  await remember('note/rent', 'The lease of the office ends in May.');
  await remember('note/backup', 'The backup runs each night at two.');
  await settleMeaning(120_000);
  assert.equal((await meaningMana({ stateDirectory })).ready, 3);
  // A question waits three seconds for the model to start, then the words decide: a busy machine needs more turns.
  let found: readonly (string | undefined)[] = [];
  for (let turn = 0; turn < 20 && found.length === 0; turn += 1) found = await keys('Que se passe-t-il quand je travaille trop tard le soir ?');
  assert.equal(found[0], 'note/leave');
});
