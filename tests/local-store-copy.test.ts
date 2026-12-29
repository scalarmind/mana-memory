import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import promises, { access, chmod, cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite-pgvector';
import { main } from '../src/cli.ts';
import { applyMigrations, LOCAL_TENANT_ID } from '../src/storage/database.ts';
import { CANONICAL_MIGRATIONS } from '../src/storage/migrations.ts';

const NEWEST = CANONICAL_MIGRATIONS.slice(-2).map((migration) => migration.id) as [string, string];
const exists = async (path: string) => access(path).then(() => true, () => false);

async function sqlOf(folder: string, text: string): Promise<readonly string[]> {
  const database = new PGlite(join(folder, 'pglite'));
  try { return (await database.query<{ text: string }>(text)).rows.map((row) => row.text); } finally { await database.close(); }
}
const appliedOf = async (folder: string) => sqlOf(folder, 'SELECT id AS text FROM canon.schema_migration ORDER BY id');
// Runs the migrations but the last `left` ones, as an earlier version did.
async function migrate(folder: string, left: number): Promise<void> {
  const database = new PGlite(join(folder, 'pglite'), { extensions: { vector } });
  try {
    await database.query("SELECT set_config('app.tenant_id', $1, false)", [LOCAL_TENANT_ID]);
    await applyMigrations(database, CANONICAL_MIGRATIONS.slice(0, -left));
  } finally { await database.close(); }
}
// One more event of the ledger, as each stored memory writes. The first tests only write in a table of their own.
const addEvent = async (folder: string, seq: number) => sqlOf(folder, `INSERT INTO canon.event
  (tenant_id, seq, type, payload, recorded_at, valid_from, actor_principal, policy_epoch, canonical_form_version, prev_hash, hash)
  VALUES ('${LOCAL_TENANT_ID}', ${seq}, 'artifact_added', '{}', now(), now(), 'person:local', 1, 1, ${seq === 1 ? 'NULL' : `'${String(seq - 1).repeat(64)}'`}, '${String(seq).repeat(64)}')`);

// A store of an earlier version is one that lacks the newest migrations. The
// test reads and writes it beside the CLI, which would apply them.
async function olderStore(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mana-memory-copy-')));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const store = join(root, 'store');
  const copies = join(root, 'store-copies');
  const run = async (...args: string[]) => {
    const lines: string[] = [];
    const say = (line: string) => { lines.push(line); };
    const code = await main([...args, '--state', store], {}, { log: say, error: say });
    return { code, text: lines.join('\n') };
  };
  const sql = async (text: string, folder = store) => {
    const database = new PGlite(join(folder, 'pglite'));
    try { return (await database.query<{ text: string }>(text)).rows.map((row) => row.text); } finally { await database.close(); }
  };
  assert.equal((await run('init')).code, 0);
  await sql(`DELETE FROM canon.schema_migration WHERE id IN ('${NEWEST.join("','")}')`);
  await sql('CREATE TABLE note (text text)');
  return {
    store, copies, copy: join(copies, 'before-upgrade'), run,
    note: async (text: string) => sql(`INSERT INTO note VALUES ('${text}')`),
    notes: async (folder = store) => sql('SELECT text FROM note ORDER BY text', folder),
    // The upgrade, or its first half.
    upgrade: async (...ids: readonly string[]) => { for (const id of ids) await sql(`INSERT INTO canon.schema_migration (id) VALUES ('${id}')`); },
    asides: async () => (await readdir(copies)).filter((name) => name.startsWith('aside-')).map((name) => join(copies, name)),
  };
}

test('The way back puts the copy back, moves the store aside, and can run again.', async (t) => {
  const { store, copies, copy, run, note, notes, upgrade, asides } = await olderStore(t);
  await note('before');
  await writeFile(join(store, 'pglite.mana.lock.left'), '');
  const copied = await run('store', 'copy');
  assert.equal(copied.code, 0, copied.text);
  assert.equal((await stat(join(copy, 'store'))).mode & 0o777, 0o700);
  assert.deepEqual((await readdir(join(copy, 'store'))).filter((name) => name.includes('lock')), []);
  await upgrade(...NEWEST);
  await note('later');
  const again = await run('store', 'copy');
  assert.equal(again.code, 0);
  assert.match(again.text, /nothing to copy[\s\S]*stays as it is/u);
  assert.deepEqual(await notes(join(copy, 'store')), ['before'], 'the copy is not written over');
  const back = await run('store', 'back');
  assert.equal(back.code, 0, back.text);
  assert.deepEqual(await notes(), ['before']);
  const [aside] = await asides();
  assert.deepEqual(await notes(aside), ['before', 'later'], 'the store of the new version is kept');
  assert.ok(back.text.includes(aside as string));
  assert.deepEqual((await readdir(aside as string)).filter((name) => name.includes('lock')), []);
  const twice = await run('store', 'back');
  assert.equal(twice.code, 0);
  assert.match(twice.text, /Nothing was moved/u);
  assert.deepEqual(await notes(), ['before']);
  // The new version opened the store once more, before the earlier one started.
  await upgrade(...NEWEST);
  assert.equal((await run('store', 'back')).code, 0);
  assert.deepEqual(await notes(), ['before']);
  assert.equal((await asides()).length, 2);
  assert.equal(await exists(join(copies, 'unfinished')), false);
});

test('With no copy, the way back moves nothing and says so.', async (t) => {
  const { copies, run, note, notes, upgrade } = await olderStore(t);
  await note('before');
  await upgrade(...NEWEST);
  const back = await run('store', 'back');
  assert.equal(back.code, 1);
  assert.match(back.text, /There is no copy from before the upgrade/u);
  assert.deepEqual(await notes(), ['before']);
  assert.equal(await exists(copies), false);
});

test('An upgrade that stopped is copied again before the store changed, and never after.', async (t) => {
  const { copies, copy, run, note, notes, upgrade, asides } = await olderStore(t);
  await note('before');
  assert.equal((await run('store', 'copy')).code, 0);
  // The new version never started, and the earlier one was used again.
  await note('between');
  assert.equal((await run('store', 'copy')).code, 0);
  assert.deepEqual(await notes(join(copy, 'store')), ['before', 'between']);
  assert.deepEqual(await notes(join((await asides())[0] as string, 'store')), ['before'], 'the first copy is moved, not deleted');
  // A way back now has nothing to do.
  assert.match((await run('store', 'back')).text, /Nothing was moved/u);
  // The new version stopped between two migrations.
  await upgrade(NEWEST[0]);
  const halfway = await run('store', 'copy');
  assert.equal(halfway.code, 0);
  assert.match(halfway.text, /began and did not end/u);
  assert.equal((await run('store', 'back')).code, 0);
  assert.deepEqual(await notes(), ['before', 'between']);
  assert.equal(await exists(join(copies, 'unfinished')), false);
  // The next upgrade makes its own copy.
  assert.equal((await run('store', 'copy')).code, 0);
  await upgrade(...NEWEST);
  assert.equal((await run('store', 'back')).code, 0);
  assert.deepEqual(await notes(), ['before', 'between']);
});

test('A way back ends when it stopped between its two moves, or when the store no longer opens.', async (t) => {
  const { store, copies, run, note, notes, upgrade } = await olderStore(t);
  await note('before');
  assert.equal((await run('store', 'copy')).code, 0);
  await upgrade(...NEWEST);
  await rename(store, join(copies, 'aside-stopped'));
  assert.equal((await run('store', 'back')).code, 0);
  assert.deepEqual(await notes(), ['before']);
  assert.equal((await run('store', 'copy')).code, 0);
  await rm(join(store, 'pglite', 'PG_VERSION'));
  assert.equal((await run('store', 'copy')).code, 1);
  assert.equal((await run('store', 'back')).code, 0);
  assert.deepEqual(await notes(), ['before']);
});

test('A store that a session holds is not copied and not moved.', async (t) => {
  const { store, copies, run, upgrade } = await olderStore(t);
  await upgrade(...NEWEST);
  assert.equal((await run('agent', 'add', 'claude-code')).code, 0);
  const session = spawn(process.execPath, [fileURLToPath(new URL('../src/cli.ts', import.meta.url)), 'mcp', '--agent', 'claude-code', '--state', store], { stdio: ['pipe', 'pipe', 'ignore'] });
  t.after(() => { session.kill('SIGKILL'); });
  session.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' } } })}\n`);
  await once(session.stdout, 'data');
  for (const what of ['copy', 'back']) {
    const refused = await run('store', what);
    assert.equal(refused.code, 1);
    assert.ok(refused.text.includes(`open in another session (pid ${session.pid})`), refused.text);
  }
  assert.equal(await exists(copies), false);
  session.stdin.end();
  await once(session, 'exit');
});

// The command as a person runs it: standard output is the file of the backup.
function backUp(t: TestContext, store: string, environment: Readonly<Record<string, string>> = {}) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/cli.ts', import.meta.url)), 'store', 'backup', '--state', store], {
    stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...environment },
  });
  t.after(() => { child.kill('SIGKILL'); });
  let said = '';
  child.stderr.on('data', (chunk: Buffer) => { said += chunk.toString(); });
  return { child, done: async () => {
    const parts: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => { parts.push(chunk); });
    child.stdout.resume();
    const [code] = await once(child, 'close') as [number | null];
    return { code, said, file: Buffer.concat(parts) };
  } };
}

test('A backup keeps every command out until it is written, and the file opens with its memories.', async (t) => {
  const { store, run, upgrade } = await olderStore(t);
  await upgrade(...NEWEST);
  assert.equal((await run('remember', '--key', 'note/one', '--text', 'The first note.')).code, 0);
  const backup = backUp(t, store);
  // Nobody reads the pipe yet, so tar waits in the middle of the store.
  await once(backup.child.stdout, 'readable');
  for (const command of [['memory', 'list'], ['remember', '--key', 'note/two', '--text', 'The second note.'], ['store', 'copy']]) {
    const refused = await run(...command);
    assert.equal(refused.code, 1, refused.text);
    assert.match(refused.text, new RegExp(`open in another session \\(pid ${backup.child.pid}\\).*If it makes a backup, wait until it ends`, 'u'));
  }
  const { code, said, file } = await backup.done();
  assert.equal(code, 0, said);
  assert.equal(said, 'The whole store is written.\n');
  assert.match((await run('memory', 'list')).text, /note\/one/u, 'the store is free again');
  const back = join(store, '..', 'back');
  await mkdir(back);
  await writeFile(join(back, 'file.tgz'), file);
  await once(spawn('tar', ['-C', back, '-xzf', join(back, 'file.tgz')], { stdio: 'inherit' }), 'close');
  assert.deepEqual((await readdir(join(back, 'store'))).filter((name) => /lock|sock/u.test(name)), []);
  const lines: string[] = [];
  const say = (line: string) => { lines.push(line); };
  assert.equal(await main(['memory', 'list', '--state', join(back, 'store')], {}, { log: say, error: say }), 0, lines.join('\n'));
  assert.deepEqual(lines.map((line) => line.split('\t')[0]), ['note/one']);
});

test('A backup that cannot be whole says so and fails.', async (t) => {
  const { store, run, upgrade } = await olderStore(t);
  await upgrade(...NEWEST);
  // Another command came first.
  const first = backUp(t, store);
  await once(first.child.stdout, 'readable');
  const held = await backUp(t, store).done();
  assert.equal(held.code, 1);
  assert.match(held.said, /No backup was made[\s\S]*open in another session/u);
  assert.equal(held.file.length, 0);
  assert.equal((await first.done()).code, 0);
  // tar stops in the middle.
  const bin = join(store, '..', 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'tar'), '#!/bin/sh\necho half\nexit 1\n', { mode: 0o755 });
  const cut = await backUp(t, store, { PATH: `${bin}:${process.env['PATH']}` }).done();
  assert.equal(cut.code, 1);
  assert.match(cut.said, /No backup was made[\s\S]*tar stopped before the end \(1\)/u);
  assert.equal((await run('memory', 'list')).code, 0, 'the store is free again');
  // The store itself does not open.
  await rm(join(store, 'pglite', 'global', 'pg_control'));
  const broken = await backUp(t, store).done();
  assert.equal(broken.code, 1);
  assert.match(broken.said, /No backup was made/u);
  assert.equal(broken.file.length, 0);
});

// A command as a process of its own, with the exit code that a person gets. PGlite
// sets the exit code of its process when a store does not open.
async function runAlone(...args: string[]) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('../src/cli.ts', import.meta.url)), ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  let text = '';
  for (const from of [child.stdout, child.stderr]) from.on('data', (chunk: Buffer) => { text += chunk.toString(); });
  const [code] = await once(child, 'close') as [number | null];
  return { code, text };
}

// The keys of the memories of a store.
async function keysOf(run: (...args: string[]) => Promise<{ code: number; text: string }>): Promise<readonly string[]> {
  const listed = await run('memory', 'list');
  assert.equal(listed.code, 0, listed.text);
  return listed.text.split('\n').filter((line) => line !== '').map((line) => line.split('\t')[0] as string).sort();
}

test('A named backup gets its name when it is whole, for its owner only, and a restore puts it back.', async (t) => {
  const { store, copies, run, upgrade, asides } = await olderStore(t);
  await upgrade(...NEWEST);
  const place = join(store, '..', 'a: disk');
  await mkdir(place);
  // The name of the person is a link to another place, and the file there was open to all.
  const file = join(store, '..', 'mana backup.tgz');
  await writeFile(join(place, 'kept.tgz'), 'the earlier backup', { mode: 0o644 });
  await symlink(join(place, 'kept.tgz'), file);
  assert.equal((await run('remember', '--key', 'note/one', '--text', 'The first note.')).code, 0);
  const made = await run('store', 'backup', file);
  assert.equal(made.code, 0, made.text);
  assert.equal(made.text, `The backup is complete: ${join(place, 'kept.tgz')}`);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(place), ['kept.tgz'], 'no other file is left');

  assert.equal((await run('remember', '--key', 'note/two', '--text', 'The second note.')).code, 0);
  const back = await run('store', 'restore', file);
  assert.equal(back.code, 0, back.text);
  assert.deepEqual(await keysOf(run), ['note/one']);
  const [aside] = await asides();
  assert.ok(back.text.includes(aside as string), back.text);
  assert.deepEqual(await readdir(copies), [(aside as string).split('/').at(-1)], 'nothing else is left');
  assert.deepEqual((await readdir(aside as string)).filter((name) => name.includes('lock')), []);
  // The store that was there is whole, also after it moved.
  await rm(store, { recursive: true });
  await cp(aside as string, store, { recursive: true });
  await chmod(store, 0o700);
  assert.deepEqual(await keysOf(run), ['note/one', 'note/two']);
  // A machine with no store, and a store with another name.
  const lines: string[] = [];
  const say = (line: string) => { lines.push(line); };
  const other = join(store, '..', 'new', '.mana-memory');
  await mkdir(join(store, '..', 'new'));
  assert.equal(await main(['store', 'restore', file, '--state', other], {}, { log: say, error: say }), 0, lines.join('\n'));
  assert.deepEqual(lines, ['The store of the backup is in place.']);
  assert.equal(await main(['memory', 'list', '--state', other], {}, { log: say, error: say }), 0);
  assert.match(lines.at(-1) as string, /^note\/one\t/u);
});

test('A named backup that fails leaves the earlier file, and never says that it is complete.', async (t) => {
  const { store, run, upgrade } = await olderStore(t);
  await upgrade(...NEWEST);
  const place = join(store, '..', 'files');
  const file = join(place, 'mana.tgz');
  await mkdir(join(place, 'folder'), { recursive: true });
  await writeFile(file, 'the earlier backup');
  const refused = async (reason: RegExp, ...args: string[]) => {
    const { code, text } = await run('store', 'backup', ...args);
    assert.equal(code, 1, text);
    assert.match(text, /No backup was made/u);
    assert.doesNotMatch(text, /complete/u);
    assert.match(text, reason);
    assert.equal(await readFile(file, 'utf8'), 'the earlier backup');
    assert.deepEqual((await readdir(place)).sort(), ['folder', 'mana.tgz']);
  };
  await refused(/is not a file/u, join(place, 'folder'));
  await refused(/no such file or directory/u, join(place, 'absent', 'mana.tgz'));
  await refused(/in the folder of the store/u, join(store, 'mana.tgz'));
  await refused(/Name one file/u, file, 'two');
  // tar stops in the middle, and then a tar that says all is well after half a file.
  const bin = join(store, '..', 'bin');
  await mkdir(bin);
  const path = process.env['PATH'] as string;
  t.after(() => { process.env['PATH'] = path; });
  for (const [ending, reason] of [['exit 1', /tar stopped before the end/u], ['exit 0', /tar stopped before the end/u]] as const) {
    await writeFile(join(bin, 'tar'), `#!/bin/sh\ncase "$*" in *-tzf*) PATH='${path}' exec tar "$@";; esac\nPATH='${path}' tar "$@" | head -c 3000\n${ending}\n`, { mode: 0o755 });
    process.env['PATH'] = `${bin}:${path}`;
    await refused(reason, file);
    process.env['PATH'] = path;
  }
  // The program is in a container, and the file would go away with it.
  const lines: string[] = [];
  const say = (line: string) => { lines.push(line); };
  assert.equal(await main(['store', 'backup', file, '--state', store], { MANA_IN_CONTAINER: '1' }, { log: say, error: say }), 1);
  assert.match(lines.join('\n'), /stay in the container/u);
  assert.equal(await readFile(file, 'utf8'), 'the earlier backup');
});

test('A restore that fails leaves the store in its place.', async (t) => {
  const { store, copies, run, upgrade } = await olderStore(t);
  await upgrade(...NEWEST);
  assert.equal((await run('remember', '--key', 'note/one', '--text', 'The first note.')).code, 0);
  const file = join(store, '..', 'good.tgz');
  assert.equal((await run('store', 'backup', file)).code, 0);
  assert.equal((await run('remember', '--key', 'note/two', '--text', 'The second note.')).code, 0);
  const whole = await readFile(file);
  const put = async (name: string, content: Buffer) => { await writeFile(join(store, '..', name), content); return join(store, '..', name); };
  const pack = async (name: string, folder: string) => {
    await once(spawn('tar', ['-C', join(store, '..'), '-czf', join(store, '..', name), folder], { stdio: 'inherit' }), 'close');
    return join(store, '..', name);
  };
  await mkdir(join(store, '..', 'photos'));
  // A store that does not open: its folder has the right name and a file is gone.
  await once(spawn('tar', ['-C', join(store, '..', 'photos'), '-xzf', file], { stdio: 'inherit' }), 'close');
  await rm(join(store, '..', 'photos', 'store', 'pglite', 'global', 'pg_control'));
  await once(spawn('tar', ['-C', join(store, '..', 'photos'), '-czf', join(store, '..', 'broken.tgz'), 'store'], { stdio: 'inherit' }), 'close');
  for (const bad of [
    await put('cut.tgz', whole.subarray(0, whole.length / 2)), await put('empty.tgz', Buffer.alloc(0)), await put('text.tgz', Buffer.from('text')),
    await pack('photos.tgz', 'photos'), join(store, '..', 'broken.tgz'), join(store, '..', 'absent.tgz'),
  ]) {
    const refused = await runAlone('store', 'restore', bad, '--state', store);
    assert.equal(refused.code, 1, bad);
    assert.match(refused.text, /^Nothing was put back\. The store is as it was\./mu, bad);
    assert.deepEqual(await keysOf(run), ['note/one', 'note/two'], bad);
    assert.deepEqual(await readdir(copies), [], bad);
    // The same on a machine with no store: nothing is made there, and the reason is the file.
    const alone = await runAlone('store', 'restore', bad, '--state', join(store, '..', 'none'));
    assert.equal(alone.code, 1, bad);
    assert.doesNotMatch(alone.text, /mana init/u);
    assert.equal(await exists(join(store, '..', 'none')), false);
  }
  // A restore that was killed left the texts of its file. The next one removes them, and no folder of the person.
  const killed = spawn(process.execPath, [fileURLToPath(new URL('../src/cli.ts', import.meta.url)), 'store', 'restore', '--state', store], { stdio: ['pipe', 'ignore', 'ignore'] });
  killed.stdin.on('error', () => undefined);
  killed.stdin.write(whole.subarray(0, whole.length / 2));
  while ((await readdir(copies)).length === 0) await new Promise((go) => { setTimeout(go, 20); });
  killed.kill('SIGKILL');
  await once(killed, 'exit');
  killed.stdin.destroy();
  assert.match((await readdir(copies)).join(), /^unfinished-restore-[\da-f-]{36}$/u);
  await mkdir(join(copies, 'unfinished-restore-photos'));
  await mkdir(join(copies, 'restore-photos'));
  assert.equal((await run('store', 'restore', join(store, '..', 'text.tgz'))).code, 1);
  assert.deepEqual((await readdir(copies)).sort(), ['restore-photos', 'unfinished-restore-photos']);
  // A backup holds the store: a restore waits for nobody and moves nothing.
  const backup = backUp(t, store);
  await once(backup.child.stdout, 'readable');
  assert.match((await run('store', 'restore', file)).text, /open in another session/u);
  assert.equal((await backup.done()).code, 0);
  assert.deepEqual(await keysOf(run), ['note/one', 'note/two']);
});

// What a folder holds, with the rights, the size and the time of each entry. A link is not followed.
async function lookOf(folder: string): Promise<readonly string[]> {
  const lines = [];
  for (const name of ['', ...await readdir(folder, { recursive: true })].sort()) {
    const found = await lstat(join(folder, name));
    lines.push(`${name} ${found.mode} ${found.size} ${found.mtimeMs}`);
  }
  return lines;
}

test('A backup that this version cannot open, or that holds a link, is refused before anything moves.', async (t) => {
  const { store, copies, run, upgrade } = await olderStore(t);
  await upgrade(...NEWEST);
  assert.equal((await run('remember', '--key', 'note/one', '--text', 'The first note.')).code, 0);
  const root = join(store, '..');
  // A folder that a crafted file leads to: a whole store of another person, with a lock.
  const other = join(root, 'other');
  await cp(store, other, { recursive: true });
  await chmod(other, 0o755);
  await writeFile(join(other, 'pglite.mana.lock.left'), '');
  const before = await lookOf(other);
  // A file of a store that `change` made different.
  const bad = async (name: string, change: (folder: string) => Promise<unknown>) => {
    const from = join(root, name);
    await mkdir(from);
    await cp(store, join(from, 'store'), { recursive: true });
    await change(join(from, 'store'));
    await once(spawn('tar', ['-C', from, '-czf', `${from}.tgz`, 'store'], { stdio: 'inherit' }), 'close');
    return `${from}.tgz`;
  };
  const leadTo = (target: string, ...name: string[]) => async (folder: string) => {
    await rm(join(folder, ...name), { recursive: true, force: true });
    await symlink(target, join(folder, ...name));
  };
  const cases: readonly (readonly [string, RegExp])[] = [
    [await bad('newer', async (folder) => {
      const database = new PGlite(join(folder, 'pglite'));
      try { await database.query("INSERT INTO canon.schema_migration (id) VALUES ('9999-of-tomorrow')"); } finally { await database.close(); }
    }), /newer version of Mana Memory.*9999-of-tomorrow.*Install the newer version/u],
    [await bad('blobs', leadTo(join(other, 'blobs'), 'blobs')), /In this file, store\/blobs is a link\..*mana store backup/u],
    [await bad('database', leadTo(join(other, 'pglite'), 'pglite')), /store\/pglite is a link/u],
    [await bad('deep', leadTo('nowhere', 'pglite', 'base', 'link')), /store\/pglite\/base\/link is a link/u],
    [await bad('crafted', leadTo(other)), /In this file, store is a link/u],
    [await bad('itself', leadTo(store)), /In this file, store is a link/u],
    [await bad('pipe', async (folder) => once(spawn('mkfifo', [join(folder, 'pipe')], { stdio: 'inherit' }), 'close')), /store\/pipe is not a plain file or a folder/u],
    [await bad('texts', async (folder) => rm(join(folder, 'blobs'), { recursive: true })), /not a backup of Mana Memory/u],
  ];
  const present = await lookOf(join(store, 'pglite'));
  for (const [file, reason] of cases) {
    const refused = await run('store', 'restore', file);
    assert.equal(refused.code, 1, file);
    assert.match(refused.text, reason);
    assert.match(refused.text, /^Nothing was put back\. The store is as it was\./mu);
    assert.doesNotMatch(refused.text, /in place\./u);
    assert.deepEqual(await readdir(copies), [], file);
    assert.deepEqual(await lookOf(other), before, file);
    assert.deepEqual(await lookOf(join(store, 'pglite')), present, file);
    // The same on a machine with no store.
    const lines: string[] = [];
    const say = (line: string) => { lines.push(line); };
    assert.equal(await main(['store', 'restore', file, '--state', join(root, 'none')], {}, { log: say, error: say }), 1);
    assert.match(lines.join('\n'), reason);
    assert.equal(await exists(join(root, 'none')), false);
  }
  assert.deepEqual(await keysOf(run), ['note/one']);
});

test('A store with a link in it, or that is one, is not written to a backup and not moved.', async (t) => {
  const { store, copies, run, upgrade } = await olderStore(t);
  await upgrade(...NEWEST);
  assert.equal((await run('remember', '--key', 'note/one', '--text', 'The first note.')).code, 0);
  const root = join(store, '..');
  const file = join(root, 'mana.tgz');
  assert.equal((await run('store', 'backup', file)).code, 0);
  const earlier = await readFile(file);
  const refused = async (reason: RegExp, also: 'restore' | 'backup only' = 'restore') => {
    for (const command of also === 'restore' ? ['backup', 'restore'] : ['backup']) {
      const { code, text } = await run('store', command, file);
      assert.equal(code, 1, text);
      assert.match(text, reason);
      assert.doesNotMatch(text, /complete|in place\.$/mu);
    }
    const piped = await backUp(t, store).done();
    assert.equal(piped.code, 1);
    assert.equal(piped.file.length, 0);
    assert.deepEqual(await readFile(file), earlier);
    assert.deepEqual(await readdir(copies).catch(() => []), []);
  };
  for (const name of ['blobs', 'pglite']) {
    const disk = join(root, `disk-${name}`);
    await rename(join(store, name), disk);
    await symlink(disk, join(store, name));
    const before = await lookOf(disk);
    await refused(new RegExp(`/store/${name} is a link\\. Put the file or the folder itself in its place`, 'u'));
    assert.deepEqual(await lookOf(disk), before);
    await rm(join(store, name));
    await rename(disk, join(store, name));
  }
  // The texts are gone, and the database still opens.
  await rename(join(store, 'blobs'), join(root, 'texts'));
  await refused(/The folder with the texts of the memories is not there: .*\/store\/blobs/u, 'backup only');
  await rename(join(root, 'texts'), join(store, 'blobs'));
  // The store is a link to another disk; the message names the command that works.
  const real = join(root, 'real store');
  await rename(store, real);
  await symlink(real, store);
  await refused(/\/store is a link\. Name the folder that it leads to: --state '.*\/real store'/u);
  const lines: string[] = [];
  const say = (line: string) => { lines.push(line); };
  for (const command of ['backup', 'restore']) assert.equal(await main(['store', command, file, '--state', real], {}, { log: say, error: say }), 0, lines.join('\n'));
  assert.deepEqual(await keysOf(run), ['note/one']);
});

// A tar file with one plain file under any name, which no tar program would write.
function tarOf(name: string, content: string): Buffer {
  const head = Buffer.alloc(512);
  for (const [at, text] of [[0, name], [100, '0000644\0'], [108, '0000000\0'], [116, '0000000\0'], [124, `${content.length.toString(8).padStart(11, '0')}\0`], [136, '00000000000\0'], [148, '        '], [156, '0'], [257, 'ustar\x0000']] as const) head.write(text, at, 'latin1');
  head.write(`${head.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
  const body = Buffer.alloc(512);
  body.write(content);
  return gzipSync(Buffer.concat([head, body, Buffer.alloc(1024)]));
}

test('A file that is not a backup says so, writes nothing outside, and stops no later restore.', async (t) => {
  const { store, copies, run, upgrade } = await olderStore(t);
  await upgrade(...NEWEST);
  assert.equal((await run('remember', '--key', 'note/one', '--text', 'The first note.')).code, 0);
  const root = join(store, '..');
  const good = join(root, 'good.tgz');
  assert.equal((await run('store', 'backup', good)).code, 0);
  const file = join(root, 'other.tgz');
  const refused = async (reason: RegExp) => {
    const { code, text } = await run('store', 'restore', file);
    assert.equal(code, 1, text);
    assert.match(text, reason);
  };
  // One plain file, and a plain file in the place of the database.
  for (const name of ['f', 'store/pglite']) {
    await writeFile(file, tarOf(name, 'text'));
    await refused(/This file is not a backup of Mana Memory\.$/u);
    assert.deepEqual(await readdir(copies), []);
  }
  // Paths that lead to the copies folder, beside the store, and into it. One tar stops, and another one cuts the path.
  for (const name of ['../escaped', '../../escaped', '../../store/escaped', 'store/../../../escaped']) {
    await writeFile(file, tarOf(name, 'text'));
    await refused(/^Nothing was put back\..*\n.*(?:not a backup of Mana Memory|tar stopped before the end)/u);
    assert.deepEqual([...await readdir(root), ...await readdir(store), ...await readdir(copies)].filter((found) => found.includes('escaped')), [], name);
  }
  // Folders that nobody can write in: in the file, and in what a killed restore left. A link there is not followed.
  const closed = async (folder: string) => {
    await mkdir(join(folder, 'deep'), { recursive: true });
    await writeFile(join(folder, 'deep', 'text'), 'text');
    for (const one of [join(folder, 'deep'), folder]) await chmod(one, 0o500);
  };
  const project = join(root, 'project');
  await closed(project);
  await once(spawn('tar', ['-C', root, '-czf', file, 'project'], { stdio: 'inherit' }), 'close');
  await refused(/This file is not a backup of Mana Memory\.$/u);
  assert.deepEqual(await readdir(copies), []);
  const left = join(copies, 'unfinished-restore-01234567-89ab-cdef-0123-456789abcdef');
  await mkdir(left);
  await symlink(project, join(left, 'link'));
  await closed(join(left, 'store'));
  const back = await run('store', 'restore', good);
  assert.equal(back.code, 0, back.text);
  assert.deepEqual((await readdir(copies)).filter((name) => !name.startsWith('aside-')), []);
  assert.equal((await stat(project)).mode & 0o777, 0o500);
  for (const one of [project, join(project, 'deep')]) await chmod(one, 0o700);
  // A Mac can lock a file, and then it cannot be deleted: the restore goes on and names the folder.
  if (process.platform === 'darwin') {
    await mkdir(left);
    await writeFile(join(left, 'text'), 'text');
    const lock = async (flag: string) => once(spawn('chflags', [flag, join(left, 'text')], { stdio: 'inherit' }), 'close');
    await lock('uchg');
    const went = await run('store', 'restore', good);
    await lock('nouchg');
    assert.equal(went.code, 0, went.text);
    assert.ok(went.text.endsWith(`Delete it: ${left}`), went.text);
  }
  assert.deepEqual(await keysOf(run), ['note/one']);
});

test('A restore names each agent that it gives access again, with the command that removes it.', async (t) => {
  const { store, run, upgrade } = await olderStore(t);
  await upgrade(...NEWEST);
  const added: string[] = [];
  for (const name of ['codex', 'kept', 'renewed']) added.push((await run('agent', 'add', name)).text);
  const file = join(store, '..', 'mana.tgz');
  assert.equal((await run('store', 'backup', file)).code, 0);
  const hashes = (JSON.parse(await readFile(join(store, 'agents.json'), 'utf8')) as { agents: { tokenSha256: string }[] }).agents.map((agent) => agent.tokenSha256);
  assert.equal((await run('agent', 'remove', 'codex')).code, 0);
  // The same name with a new grant: the restore brings back the old token.
  assert.equal((await run('agent', 'remove', 'renewed')).code, 0);
  assert.equal((await run('agent', 'add', 'renewed')).code, 0);
  const back = await run('store', 'restore', file);
  assert.equal(back.code, 0, back.text);
  assert.match(back.text, /not in the store that you had, and they have access again/u);
  const commands = back.text.split('\n').filter((line) => line.includes(' agent remove '));
  assert.equal(commands.length, 2, back.text);
  assert.match(commands[0] as string, /^ {2}node \S+cli\.ts agent remove codex --state \S+\/store$/u);
  assert.match(commands[1] as string, / agent remove renewed /u);
  assert.doesNotMatch(back.text, /kept|mana_memory_/u);
  const tokens = added.join('\n').match(/mana_memory_[\w-]+/gu) ?? [];
  assert.equal(tokens.length, 3);
  for (const secret of [...tokens, ...hashes]) assert.ok(!back.text.includes(secret));
  // The printed command does what it says.
  const removed = await once(spawn('sh', ['-c', commands[0] as string], { stdio: 'ignore' }), 'close') as [number | null];
  assert.equal(removed[0], 0);
  assert.doesNotMatch((await run('agent', 'list')).text, /codex/u);
  // The same agents in both stores: nothing to warn about.
  assert.equal((await run('store', 'backup', file)).code, 0);
  const same = await run('store', 'restore', file);
  assert.equal(same.code, 0, same.text);
  assert.doesNotMatch(same.text, /agent/u);
});

test('The way back names each agent that it gives access again, with the command that removes it.', async (t) => {
  const { store, run, upgrade } = await olderStore(t);
  await upgrade(...NEWEST);
  for (const name of ['codex', 'kept']) assert.equal((await run('agent', 'add', name)).code, 0);
  const file = JSON.parse(await readFile(join(store, 'agents.json'), 'utf8')) as { version: number; agents: { name: string }[] };
  const all = file.agents;
  assert.equal(all.length, 2);
  const older = await olderStore(t);
  await writeFile(join(older.store, 'agents.json'), JSON.stringify(file), { mode: 0o600 });
  assert.equal((await older.run('store', 'copy')).code, 0);
  await older.upgrade(...NEWEST);
  await writeFile(join(older.store, 'agents.json'), JSON.stringify({ ...file, agents: all.filter((agent) => agent.name === 'kept') }), { mode: 0o600 });
  const back = await older.run('store', 'back');
  assert.equal(back.code, 0, back.text);
  assert.match(back.text, /not in the store that you had, and they have access again/u);
  const commands = back.text.split('\n').filter((line) => line.includes(' agent remove '));
  assert.equal(commands.length, 1, back.text);
  assert.match(commands[0] as string, /^ {2}node \S+cli\.ts agent remove codex --state \S+\/store$/u);
  // Run by this version, the command would upgrade the store again.
  assert.ok(back.text.indexOf('Go back to the earlier version first') > 0 && back.text.indexOf('Go back to the earlier version first') < back.text.indexOf(commands[0] as string));
  // With Docker, a form that the container of each earlier version knows.
  await older.upgrade(...NEWEST);
  await writeFile(join(older.store, 'agents.json'), JSON.stringify({ ...file, agents: all.filter((agent) => agent.name === 'kept') }), { mode: 0o600 });
  const lines: string[] = [];
  assert.equal(await main(['store', 'back', '--state', older.store], { MANA_IN_CONTAINER: '1' }, { log: (line: string) => void lines.push(line), error: (line: string) => void lines.push(line) }), 0);
  assert.ok(lines.includes('  docker compose stop && docker compose run --rm mana agent remove codex && docker compose up -d'), lines.join('\n'));
  // The same agents in both stores: nothing to warn about.
  await older.upgrade(...NEWEST);
  const same = await older.run('store', 'back');
  assert.equal(same.code, 0, same.text);
  assert.doesNotMatch(same.text, /agent/u);
});

test('With no agents to compare with, a restore names each agent of the backup.', async (t) => {
  const { store, run, upgrade } = await olderStore(t);
  await upgrade(...NEWEST);
  assert.equal((await run('agent', 'add', 'codex')).code, 0);
  const file = join(store, '..', 'mana.tgz');
  assert.equal((await run('store', 'backup', file)).code, 0);
  const restore = async (state: string, environment: Readonly<Record<string, string>> = {}) => {
    const lines: string[] = [];
    const say = (line: string) => { lines.push(line); };
    const code = await main(['store', 'restore', file, '--state', state], environment, { log: say, error: say });
    const text = lines.join('\n');
    assert.equal(code, 0, text);
    return text;
  };
  const nothing = /nothing to compare[\s\S]*tokens in the backup can open the store again[\s\S]*agent remove codex/u;
  // No store yet, in a folder whose name needs quotes.
  const other = join(store, '..', 'new store');
  const fresh = await restore(other);
  assert.match(fresh, nothing);
  assert.ok(fresh.endsWith(`agent remove codex --state '${other}'`), fresh);
  // The agents file of the store that is there is damaged, and that must not stop the restore.
  await writeFile(join(store, 'agents.json'), 'damaged');
  assert.match(await restore(store), nothing);
  const contained = await restore(join(store, '..', 'contained'), { MANA_IN_CONTAINER: '1' });
  assert.ok(contained.endsWith('\n  docker compose exec mana mana agent remove codex'), contained);
  // A backup of a store with a damaged agents file is put back too, and says why no agent is named.
  await writeFile(join(store, 'agents.json'), 'damaged');
  assert.equal((await run('store', 'backup', file)).code, 0);
  assert.match(await restore(store), /agents file of the backup is not valid/u);
});

// A store that an earlier version really made: the migrations of this one did not run on it.
// A command opens a store as the server does, so each command here is a start.
async function realOlderStore(t: TestContext) {
  const held = await olderStore(t);
  await rm(join(held.store, 'pglite'), { recursive: true });
  await migrate(held.store, NEWEST.length);
  await sqlOf(held.store, 'CREATE TABLE note (text text)');
  await held.note('before');
  await addEvent(held.store, 1);
  await writeFile(join(held.store, 'blobs', 'text'), 'The first note.');
  const waiting = async (folder = held.store) => NEWEST.length - (await appliedOf(folder)).filter((id) => NEWEST.includes(id)).length;
  assert.equal(await waiting(), NEWEST.length);
  return { ...held, waiting, start: async () => runAlone('memory', 'list', '--state', held.store) };
}

test('The first start on an older store copies it, and a later start does not.', async (t) => {
  const { store, copies, copy, run, notes, asides, start, waiting } = await realOlderStore(t);
  const first = await start();
  assert.equal(first.code, 0, first.text);
  assert.equal(first.text.split('\n').filter((line) => line !== '').length, 1, 'one line');
  assert.ok(first.text.startsWith(`This version upgrades the store. First it copied the store to ${copy}. `), first.text);
  assert.equal(await waiting(), 0, 'the store is upgraded');
  assert.equal((await stat(copies)).mode & 0o777, 0o700);
  assert.equal((await stat(join(copy, 'store'))).mode & 0o777, 0o700);
  assert.equal(await waiting(join(copy, 'store')), NEWEST.length, 'the earlier version knows each migration of the copy');
  assert.deepEqual(await notes(join(copy, 'store')), ['before']);
  assert.equal(await readFile(join(copy, 'store', 'blobs', 'text'), 'utf8'), 'The first note.');
  assert.deepEqual((await readdir(join(copy, 'store'))).filter((name) => name.includes('lock')), []);
  const second = await start();
  assert.deepEqual(second, { code: 0, text: '' });
  assert.deepEqual(await readdir(copies), ['before-upgrade']);
  // The way back, one more memory in the earlier version, and the new version again.
  assert.equal((await run('store', 'back')).code, 0);
  assert.equal(await waiting(), NEWEST.length);
  await sqlOf(store, "INSERT INTO note VALUES ('later')");
  await addEvent(store, 2);
  const third = await start();
  assert.equal(third.code, 0, third.text);
  assert.deepEqual(await notes(join(copy, 'store')), ['before', 'later'], 'the store changed, so it has a new copy');
  const [, earlier] = await asides();
  assert.ok(third.text.includes(`The copy that was there is now ${earlier}.`), third.text);
});

test('A new store has no copy, also after its next start.', async (t) => {
  const { store, copies } = await olderStore(t);
  const fresh = join(store, '..', 'fresh');
  for (const args of [['init'], ['memory', 'list'], ['memory', 'list']]) {
    const { code, text } = await runAlone(...args, '--state', fresh);
    assert.equal(code, 0, text);
    assert.doesNotMatch(text, /upgrade/u);
  }
  assert.equal(await exists(`${fresh}-copies`), false);
  assert.equal(await exists(copies), false);
});

test('A start that ended after the copy, or between two migrations, keeps that copy and goes on.', async (t) => {
  const { store, copies, copy, run, notes, start, waiting } = await realOlderStore(t);
  // The person ran "store copy" first, as docs/upgrade.md says. Its copy is the one of the upgrade.
  assert.equal((await run('store', 'copy')).code, 0);
  const made = await readFile(join(copy, 'copy.json'), 'utf8');
  for (const left of [NEWEST.length, 1]) {
    if (left < NEWEST.length) {
      assert.equal((await run('store', 'back')).code, 0);
      await migrate(store, left);
    }
    assert.equal(await waiting(), left);
    const began = await start();
    assert.equal(began.code, 0, began.text);
    assert.ok(began.text.startsWith(`This version upgrades the store. The copy from before is in ${copy} (`), began.text);
    assert.equal(await waiting(), 0);
    assert.equal(await readFile(join(copy, 'copy.json'), 'utf8'), made);
  }
  assert.equal(await waiting(join(copy, 'store')), NEWEST.length);
  // A start that was killed in the middle of the copy: what it left is no copy.
  assert.equal((await run('store', 'back')).code, 0);
  await rename(copy, join(copies, 'unfinished'));
  await rm(join(copies, 'unfinished', 'store', 'pglite', 'PG_VERSION'));
  const again = await start();
  assert.equal(again.code, 0, again.text);
  assert.ok(again.text.includes(`First it copied the store to ${copy}.`), again.text);
  assert.deepEqual(await notes(join(copy, 'store')), ['before']);
  assert.equal(await exists(join(copies, 'unfinished')), false);
});

test('With no room or no right for the copy, the start stops, and the older store stays as it is.', async (t) => {
  const { store, copies, copy, run, notes, start, waiting } = await realOlderStore(t);
  const refused = async (reason: RegExp) => {
    for (const command of [['serve', '--port', '8799'], ['memory', 'list']]) {
      const { code, text } = await run(...command);
      assert.equal(code, 1, text);
      assert.ok(text.startsWith(`The store was not upgraded, and nothing in it was changed. This version first copies the store to ${copies}, and that failed: `), text);
      assert.match(text, reason);
      assert.match(text, /Free some space, or give this user the right to write there, and start again\.$/u);
    }
    assert.equal(await waiting(), NEWEST.length);
    assert.deepEqual(await notes(), ['before']);
    assert.equal(await exists(copies), false);
  };
  const full = t.mock.method(promises, 'statfs', async () => ({ blocks: 1_000_000, bsize: 1, bavail: 200 * 1_024 * 1_024 }));
  syncBuiltinESMExports();
  try {
    await refused(/the copy needs \d+ MB of free space, and 200 MB are free\./u);
  } finally {
    full.mock.restore();
    syncBuiltinESMExports();
  }
  // Root may write anywhere.
  if (process.getuid?.() !== 0) {
    await chmod(join(store, '..'), 0o500);
    try { await refused(/EACCES/u); } finally { await chmod(join(store, '..'), 0o700); }
  }
  // The reason is gone: the same start copies and goes on.
  assert.equal((await start()).code, 0);
  assert.equal(await waiting(join(copy, 'store')), NEWEST.length);
});

test('What a killed copy left does not take the room of the next one, and a file of the lock is not measured.', async (t) => {
  const { store, copies, copy, run, waiting } = await realOlderStore(t);
  const left = join(copies, 'unfinished');
  await mkdir(join(left, 'store'), { recursive: true });
  await writeFile(join(left, 'store', 'part'), 'half');
  const passing = join(store, 'pglite.mana.lock.01234567-89ab-cdef-0123-456789abcdef.tmp');
  await writeFile(passing, '');
  const read = promises.lstat;
  const room = t.mock.method(promises, 'statfs', async () => ({ blocks: 1_000_000, bsize: 1, bavail: await exists(left) ? 0 : 4 * 1_024 ** 3 }));
  const gone = t.mock.method(promises, 'lstat', async (path: string) => read(String(path) === passing ? `${path}.gone` : path));
  syncBuiltinESMExports();
  try {
    const { code, text } = await run('memory', 'list');
    assert.equal(code, 0, text);
  } finally {
    room.mock.restore();
    gone.mock.restore();
    syncBuiltinESMExports();
  }
  assert.ok(room.mock.callCount() > 0);
  assert.equal(await exists(left), false);
  assert.equal(await waiting(join(copy, 'store')), NEWEST.length);
});

test('A store of a newer version is refused, and it gets no copy.', async (t) => {
  const { store, copies, run } = await realOlderStore(t);
  await sqlOf(store, "INSERT INTO canon.schema_migration (id) VALUES ('999_later')");
  const refused = await run('memory', 'list');
  assert.equal(refused.code, 1);
  assert.match(refused.text, /does not know: 999_later/u);
  assert.equal(await exists(copies), false);
});
