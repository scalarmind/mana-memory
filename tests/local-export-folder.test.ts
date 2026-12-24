import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { dismissMemoryMana, listMemoriesMana, localRequester, recordMcpSessionOpenedMana, rememberBatchMana, rememberInteractionMana } from '../src/application.ts';
import { main } from '../src/cli.ts';
import { exportNow, exportProblem, exportFolderOf, setExportFolder, settleExports } from '../src/local/export-folder.ts';
import { keylessPath, readExportMemories, type ExportedMemory } from '../src/local/export-read.ts';
import { startLocalHttpServer } from '../src/mcp/local-http.ts';
import { createDatabaseRuntime, openDatabase } from '../src/storage/database.ts';
import { assertPrivateStateDirectory } from '../src/storage/state-directory.ts';

// One runtime for the whole test, as a server or a session holds: a delayed
// export then shares the store with the next call.
async function held(t: TestContext, check: (store: Awaited<ReturnType<typeof setup>>) => Promise<void>): Promise<void> {
  const store = await setup(t);
  const runtime = await createDatabaseRuntime((await assertPrivateStateDirectory(store.stateDirectory)).database);
  try {
    await runtime.run(async () => {
      await check(store);
      await settleExports();
    });
  } finally {
    await runtime.close();
  }
}

async function setup(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mana-memory-export-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDirectory = join(root, 'store');
  // The folder that the person names, and the one that Mana Memory makes in it.
  const named = join(root, 'Notes');
  const folder = join(named, 'Mana Memory');
  const lines: string[] = [];
  const output = { log: (line: string) => lines.push(line), error: (line: string) => lines.push(line) };
  const cli = async (...args: string[]) => {
    lines.length = 0;
    const status = await main([...args, '--state', stateDirectory], {}, output);
    return { status, text: lines.join('\n') };
  };
  assert.equal((await cli('init')).status, 0);
  let id = 0;
  const remember = async (text: string, extra: Partial<Parameters<typeof rememberInteractionMana>[0]> = {}) => {
    id += 1;
    return rememberInteractionMana({ stateDirectory, interactionId: `t-${id}`, memoryType: 'case', text, ...extra });
  };
  const text = (path: string) => readFile(join(folder, path), 'utf8');
  return { root, stateDirectory, named, folder, cli, remember, text };
}

test('Each memory is one Markdown file with its key, title, dates, audience and version, and follows each change.', async (t) => held(t, async ({ named, stateDirectory, folder, cli, remember, text }) => {
  await remember('The API uses snake_case.', { memoryKey: 'config/api/names', title: 'API names', now: '2026-12-01T10:00:00.000Z' });
  await remember('A private note.', { memoryKey: 'note/one', title: 'One' });
  await remember('No key here.', { title: 'Été: no key!' });
  const set = await cli('export', 'folder', named);
  assert.equal(set.status, 0, set.text);
  assert.match(set.text, /^memories: 3$/mu);
  const first = await text('config/api/names.md');
  assert.match(first, /^---\nkey: "config\/api\/names"\n[\s\S]*version: 1\ntitle: "API names"\n[\s\S]*created: "2026-12-01T10:00:00.000Z"\nobserved: "2026-12-01T10:00:00.000Z"\n[\s\S]*audience: \["tenant"\]\n[\s\S]*---\n\nThe API uses snake_case\.\n$/u);
  assert.match(await text('note/one.md'), /audience: \["private"\]/u);
  const [keyless] = await readdir(join(folder, '_no-key'));
  assert.match(keyless ?? '', /^ete-no-key-[0-9a-f]{12}\.md$/u);

  await remember('The API uses camelCase.', { memoryKey: 'config/api/names', title: 'API names', changeReason: 'New rule', now: '2026-12-02T10:00:00.000Z' });
  await settleExports();
  assert.match(await text('config/api/names.md'), /version: 2\n[\s\S]*created: "2026-12-01T10:00:00.000Z"\nobserved: "2026-12-02T10:00:00.000Z"\n[\s\S]*camelCase\.\n$/u);

  const [note] = await listMemoriesMana({ stateDirectory, memoryKey: 'note/one', state: 'active' });
  await dismissMemoryMana({ stateDirectory, artifactId: note?.artifactId ?? '', reason: 'done' });
  await settleExports();
  assert.deepEqual((await readdir(folder)).sort(), ['.mana-mirror.json', '_about.md', '_no-key', 'config'], 'the file and its empty folder are gone');

  await rememberBatchMana({ stateDirectory, entries: [
    { interactionId: 'b-1', memoryType: 'case', memoryKey: 'learning/b1', text: 'Batch one.' },
    { interactionId: 'b-2', memoryType: 'case', memoryKey: 'learning/b2', text: 'Batch two.' },
  ] });
  await settleExports();
  assert.deepEqual((await readdir(join(folder, 'learning'))).sort(), ['b1.md', 'b2.md']);

  const off = await cli('export', 'off');
  assert.match(off.text, /files stay/u);
  await remember('After off.', { memoryKey: 'learning/b3' });
  await settleExports();
  assert.equal((await readdir(join(folder, 'learning'))).length, 2);
  assert.match((await cli('export', 'status')).text, /No export folder is set/u);
}));

test('A restricted memory is never exported: the folder says how many are missing, and never which.', async (t) => held(t, async ({ named, stateDirectory, folder, cli, remember, text }) => {
  await remember('Open words.', { memoryKey: 'note/open' });
  await remember('Marker-restricted-zqx salary list.', { memoryKey: 'note/pay', title: 'Marker-title-zqx', classification: 'restricted', audience: 'private' });
  const set = await cli('export', 'folder', named);
  assert.match(set.text, /^memories: 1$/mu);
  assert.match(set.text, /not exported \(restricted\): 1/u);
  const all = await Promise.all((await readdir(folder, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile()).map((entry) => readFile(join(entry.parentPath, entry.name), 'utf8')));
  assert.equal(/zqx|note\/pay/u.test(all.join('\n')), false);
  assert.match(await text('_about.md'), /One memory is not here: a restricted memory is never exported/u);
  // A memory that becomes restricted leaves the folder.
  await remember('Marker-restricted-zqx now.', { memoryKey: 'note/open', changeReason: 'raise', classification: 'restricted' });
  await settleExports();
  assert.deepEqual((await readdir(folder)).sort(), ['.mana-mirror.json', '_about.md']);
  assert.ok(stateDirectory);
}));

test('A file that the person changed or added stays, and the status names it.', async (t) => held(t, async ({ named, folder, cli, remember, text }) => {
  await remember('One.', { memoryKey: 'note/one' });
  await cli('export', 'folder', named);
  await writeFile(join(folder, 'note/one.md'), 'my words');
  await writeFile(join(folder, 'note/two.md'), 'my own file');
  await remember('One again.', { memoryKey: 'note/one', changeReason: 'x' });
  await remember('Two.', { memoryKey: 'note/two' });
  await settleExports();
  assert.deepEqual([await text('note/one.md'), await text('note/two.md')], ['my words', 'my own file']);
  const { text: shown } = await cli('export', 'status');
  assert.match(shown, /files left as they are: 2\n {2}note\/one\.md \(you changed it\)\n {2}note\/two\.md \(a file of yours has this name; rename it\)/u);
}));

test('Mana Memory writes only in the folder that it made, and refuses one that it did not make, a store, and another store.', async (t) => held(t, async ({ root, stateDirectory, named, folder, cli, remember }) => {
  await remember('One.', { memoryKey: 'note/one' });
  const refused = async (path: string, message: RegExp) => {
    const { status, text } = await cli('export', 'folder', path);
    assert.equal(status, 1);
    assert.match(text, message);
    assert.match((await cli('export', 'status')).text, /No export folder is set/u);
  };
  // A folder with notes is fine: nothing outside the own folder changes.
  await mkdir(named);
  await writeFile(join(named, 'note.md'), 'mine');
  await mkdir(join(named, 'mana memory'));
  await writeFile(join(named, 'mana memory/mine.md'), 'mine');
  if ((await readdir(join(named, 'Mana Memory')).catch(() => [])).length > 0) {
    await refused(named, /Mana Memory is there and Mana Memory did not make it\. Rename it, or choose another folder\./u);
  }
  await rm(join(named, 'mana memory'), { recursive: true });
  await mkdir(join(root, 'elsewhere'));
  await symlink(join(root, 'elsewhere'), folder);
  await refused(named, /did not make it/u);
  await rm(folder);
  await mkdir(folder);
  await writeFile(join(folder, 'mine.md'), 'mine');
  await refused(named, /did not make it/u);
  await rm(folder, { recursive: true });
  await refused(join(root, 'no/such/place'), /is missing/u);
  await refused(join(stateDirectory, 'out'), /must be apart/u);
  await refused(stateDirectory, /must be apart/u);
  await assert.rejects(setExportFolder(stateDirectory, 'relative'), /absolute path/u);
  assert.equal((await cli('export', 'folder', folder)).status, 0, 'its own folder names the one that holds it');
  assert.deepEqual((await readdir(named)).sort(), ['Mana Memory', 'note.md']);
  assert.deepEqual(await readdir(join(root, 'elsewhere')), []);
  // The home folder holds the store and can hold the export too.
  assert.equal((await cli('export', 'folder', root)).status, 0);
  assert.ok((await readdir(join(root, 'Mana Memory/note'))).includes('one.md'));
  // A second store asks for the same folder.
  const other = join(root, 'other');
  const lines: string[] = [];
  const output = { log: (line: string) => lines.push(line), error: (line: string) => lines.push(line) };
  await main(['init', '--state', other], {}, output);
  assert.equal(await main(['export', 'folder', named, '--state', other], {}, output), 1);
  assert.match(lines.at(-1) ?? '', /another Mana store/u);
  assert.ok((await readdir(join(folder, 'note'))).includes('one.md'));
}));

test('A key that an agent stores never reaches a file of the person, in another case or through a link.', async (t) => held(t, async ({ root, named, folder, cli, remember }) => {
  await cli('export', 'folder', named);
  await writeFile(join(folder, 'Ideas.md'), 'my ideas');
  await mkdir(join(root, 'work'));
  await writeFile(join(root, 'work/plan.md'), 'my plan');
  await symlink(join(root, 'work'), join(folder, 'Projects'));
  await symlink(join(root, 'work/plan.md'), join(folder, 'linked.md'));
  for (const key of ['ideas', 'projects/plan', 'linked']) await remember(`Agent text for ${key}.`, { memoryKey: key });
  await settleExports();
  assert.equal(await readFile(join(folder, 'Ideas.md'), 'utf8'), 'my ideas');
  assert.equal(await readFile(join(root, 'work/plan.md'), 'utf8'), 'my plan');
  assert.deepEqual(await readdir(join(root, 'work')), ['plan.md']);
  const { text: shown } = await cli('export', 'status');
  for (const key of ['ideas', 'projects/plan', 'linked']) assert.ok(shown.includes(`  ${key}.md (a file of yours has this name; rename it)`), shown);
}));

test('A folder whose name holds an accent works in both of its forms.', async (t) => held(t, async ({ root, cli, remember }) => {
  await remember('One.', { memoryKey: 'note/one' });
  await mkdir(join(root, 'Cafe\u0301'));
  const composed = join(root, 'Caf\u00E9');
  const set = await cli('export', 'folder', composed);
  assert.equal(set.status, 0, set.text);
  const again = await cli('export', 'now');
  assert.match(again.text, /memories: 1/u);
  assert.doesNotMatch(again.text, /left as they are|problem/u);
  assert.deepEqual(await readdir(join(composed, 'Mana Memory/note')), ['one.md']);
}));

test('A folder that goes away or refuses a write is a named problem, never a failed change, and it recovers.', async (t) => held(t, async ({ named, root, folder, cli, remember }) => {
  await remember('One.', { memoryKey: 'note/one' });
  await cli('export', 'folder', named);
  await rm(named, { recursive: true });
  const stored = await remember('Two.', { memoryKey: 'note/two' });
  assert.equal(stored.outcome, 'created');
  await settleExports();
  const missing = await cli('export', 'status');
  assert.equal(missing.status, 1);
  assert.match(missing.text, /memories: 1\n[\s\S]*problem: The export folder .* is missing\. Connect its disk or create it again\./u);
  assert.equal((await readdir(root)).includes('Notes'), false, 'a folder whose disk is away is not created on another disk');
  await mkdir(named);
  assert.match((await cli('export', 'now')).text, /memories: 2/u);
  if (process.getuid?.() !== 0) {
    await chmod(folder, 0o500);
    await remember('Three.', { memoryKey: 'note/three' });
    await settleExports();
    assert.match((await cli('export', 'status')).text, /problem: Mana Memory may not write/u);
    await chmod(folder, 0o700);
    assert.equal((await cli('export', 'now')).status, 0);
  }
}));

test('In a container the folder is the mount, and each failure says what to change.', async (t) => {
  const { stateDirectory } = await setup(t);
  const container = { MANA_IN_CONTAINER: '1' };
  assert.equal(await exportFolderOf(stateDirectory, container), null);
  const environment = { ...container, MANA_EXPORT_FOLDER: '~/Documents/Mana' };
  assert.deepEqual(await exportFolderOf(stateDirectory, environment), { path: '/export', shown: '~/Documents/Mana', inContainer: true });
  await assert.rejects(setExportFolder(stateDirectory, '/tmp/x', environment), /set MANA_EXPORT_FOLDER in the \.env file/u);
  const status = await exportNow(stateDirectory, async () => { throw new Error('no read before the folder is there'); }, true, environment);
  assert.match(status?.problem ?? '', /The container has no folder at \/export\. Mount ~\/Documents\/Mana there/u);
  const error = (code: string) => Object.assign(new Error('x'), { code });
  const folder = { shown: '/f', inContainer: false };
  assert.match(exportProblem(error('EROFS'), folder), /is read-only/u);
  assert.match(exportProblem(error('ENOSPC'), folder), /is full/u);
  assert.match(exportProblem(error('EPERM'), folder, 'darwin'), /Privacy & Security/u);
  assert.match(exportProblem(error('EACCES'), { ...folder, inContainer: true }), /uid 1000/u);
});

test('While the server runs, the command line sets the folder through it, and closing it finishes the export.', async (t) => {
  const { named, stateDirectory, folder, cli } = await setup(t);
  const server = await startLocalHttpServer({ stateDirectory, port: 0 });
  let open = true;
  const close = async () => { if (open) { open = false; await server.close(); } };
  t.after(close);
  assert.equal((await cli('export', 'folder', named)).status, 0);
  assert.equal((await cli('remember', '--key', 'note/served', '--text', 'Served.')).status, 0);
  await close();
  assert.deepEqual(await readdir(join(folder, 'note')), ['served.md']);
  // A process that stopped before its export: the next start catches up.
  await rm(join(folder, 'note/served.md'));
  const next = await startLocalHttpServer({ stateDirectory, port: 0 });
  await next.close();
  assert.deepEqual(await readdir(join(folder, 'note')), ['served.md']);
});

test('An export after a change reads only that memory, and a file that went away is read and written again.', async (t) => held(t, async ({ named, stateDirectory, folder, cli, remember, text }) => {
  await remember('One.', { memoryKey: 'note/one' });
  await remember('Two.', { memoryKey: 'note/two' });
  await cli('export', 'folder', named);
  const memory = async (key: string) => (await listMemoriesMana({ stateDirectory, memoryKey: key, state: 'active' }))[0]?.artifactId ?? '';
  const { root, database: path } = await assertPrivateStateDirectory(stateDirectory);
  const read = async (last?: ReadonlyMap<string, ExportedMemory>) => {
    const now = new Date().toISOString();
    const database = await openDatabase(path);
    try {
      return await readExportMemories({ database, now, requester: localRequester(now), ...(last === undefined ? {} : { last }) });
    } finally {
      await database.close();
    }
  };
  const first = await read();
  assert.equal(first.read.size, 2);
  await remember('Two again.', { memoryKey: 'note/two', changeReason: 'x' });
  const second = await read(first.read);
  assert.deepEqual([[...second.read.keys()], [...second.same.keys()]], [[await memory('note/two')], [await memory('note/one')]]);
  assert.equal(JSON.stringify(second.files).includes('One.'), false);
  await settleExports();
  await rm(join(folder, 'note/one.md'));
  assert.equal((await exportNow(root, read, false))?.memories, 2);
  assert.match(await text('note/one.md'), /\n\nOne\.\n$/u);
  assert.match(await text('note/two.md'), /\n\nTwo again\.\n$/u);
}));

test('The first session of a process brings the folder up to date, and a later one exports nothing.', async (t) => held(t, async ({ named, stateDirectory, folder, cli, remember }) => {
  await remember('One.', { memoryKey: 'note/one' });
  await cli('export', 'folder', named);
  const open = async () => {
    await rm(join(folder, 'note/one.md'), { force: true });
    await recordMcpSessionOpenedMana({ stateDirectory, grantId: 'g', principalId: 'p', actingAgent: 'a', now: '' });
    await settleExports();
    return (await readdir(join(folder, 'note'))).length;
  };
  assert.deepEqual([await open(), await open()], [1, 0]);
}));

test('A key that is no plain path, and a title with no letter, still give one safe name.', () => {
  assert.equal(keylessPath('a/../../etc', `art_${'0'.repeat(64)}`), '_no-key/a-etc-000000000000.md');
  assert.equal(keylessPath('…', `art_${'f'.repeat(64)}`), '_no-key/memory-ffffffffffff.md');
});
