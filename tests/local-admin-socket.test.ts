import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { rememberBatchMana } from '../src/application.ts';
import { main } from '../src/cli.ts';
import { parseAdminRequest } from '../src/local/admin-commands.ts';
import { ADMIN_SOCKET, requestAdminSocket, startAdminSocket } from '../src/local/admin-socket.ts';
import { DEFAULT_RETRIEVAL_BOUNDS } from '../src/config/bounds.ts';
import { startLocalHttpServer } from '../src/mcp/local-http.ts';
import { openDatabase, StoreOpenElsewhere } from '../src/storage/database.ts';
import { assertPrivateStateDirectory } from '../src/storage/state-directory.ts';

async function store(t: { after: (fn: () => Promise<void>) => void }) {
  const stateDirectory = await mkdtemp(resolve(tmpdir(), 'mana-memory-admin-'));
  t.after(() => rm(stateDirectory, { recursive: true, force: true }));
  const cli = async (...args: string[]) => {
    const lines: string[] = [];
    const status = await main([...args, '--state', stateDirectory], {}, { log: (line) => lines.push(line), error: (line) => lines.push(line) });
    return { status, text: lines.join('\n') };
  };
  assert.equal((await cli('init')).status, 0);
  const socket = join(stateDirectory, ADMIN_SOCKET);
  return { stateDirectory, socket, cli };
}

async function serve(t: { after: (fn: () => Promise<void>) => void }, stateDirectory: string) {
  const server = await startLocalHttpServer({ stateDirectory, port: 0 });
  let open = true;
  const stop = async () => { if (open) { open = false; await server.close(); } };
  t.after(stop);
  const status = async (token: string) => (await fetch(`http://127.0.0.1:${server.port}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  })).status;
  return { stop, status };
}

test('While the server owns the store, the command line adds, writes, reads and removes over the admin socket.', async (t) => {
  const { stateDirectory, socket, cli } = await store(t);
  const server = await serve(t, stateDirectory);
  assert.equal((await stat(socket)).mode & 0o777, 0o600);
  const paths = await assertPrivateStateDirectory(stateDirectory);
  await assert.rejects(openDatabase(paths.database, paths.tenant), StoreOpenElsewhere, 'only the server opens the store');

  const added = await cli('agent', 'add', 'codex');
  assert.equal(added.status, 0, added.text);
  const token = /Token \(shown once\): (mana_memory_[A-Za-z0-9_-]+)/u.exec(added.text)?.[1];
  assert.ok(token);
  assert.equal(await server.status(token), 200, 'the new token works at once');

  assert.equal((await cli('remember', '--key', 'learning/socket', '--text', 'The admin socket reaches a running server.')).status, 0);
  assert.match((await cli('search', 'admin', 'socket')).text, /reaches a running server/u);
  assert.match((await cli('memory', 'list')).text, /^learning\/socket\t/mu);
  assert.match((await cli('verify')).text, /The ledger is intact/u);

  assert.equal((await cli('agent', 'remove', 'codex')).status, 0);
  assert.equal(await server.status(token), 401, 'a removed agent opens nothing');

  await server.stop();
  await assert.rejects(stat(socket), { code: 'ENOENT' });
  assert.equal((await cli('search', 'admin')).status, 0, 'with no server the command line opens the store');
});

test('The admin socket refuses an unknown command or field, so a read reaches no write.', async (t) => {
  const { stateDirectory, cli } = await store(t);
  await serve(t, stateDirectory);
  const root = (await assertPrivateStateDirectory(stateDirectory)).root;
  const refused = [
    [{ verb: 'search', query: 'x', memoryKey: 'learning/x', text: 'A write through a read.' }, /takes no field memoryKey/u],
    [{ verb: 'grant', actingAgent: 'agent:x' }, /no known command/u],
    [{ verb: 'remember', memoryKey: 'learning/x', text: 'Shared.', memoryType: 'case', audience: 'tenant' }, /takes no field audience/u],
    [{ verb: 'agent-add', name: 'x', tokenSha256: 'not a hash' }, /token hash is not valid/u],
    [{ verb: 'memory-list', prefix: 7 }, /not a text/u],
  ] as const;
  for (const [request, message] of refused) await assert.rejects(requestAdminSocket(root, request), message);
  assert.deepEqual((await requestAdminSocket(root, { verb: 'memory-list', prefix: 'learning/' }))?.result, []);
  assert.equal((await cli('agent', 'list')).text, '', 'no agent was added');
});

test('With no server the socket answers nothing; a stale socket is skipped and a foreign file is refused.', async (t) => {
  const { stateDirectory, socket, cli } = await store(t);
  const root = (await assertPrivateStateDirectory(stateDirectory)).root;
  assert.equal(await requestAdminSocket(root, { verb: 'verify' }), undefined);

  // A server that crashed leaves its socket file, and nothing listens on it.
  const crash = `const net = require('node:net'); const fs = require('node:fs');
    net.createServer().listen(${JSON.stringify(socket)}, () => { fs.chmodSync(${JSON.stringify(socket)}, 0o600); process.kill(process.pid, 'SIGKILL'); });`;
  assert.throws(() => execFileSync(process.execPath, ['-e', crash], { stdio: 'ignore' }), { signal: 'SIGKILL' });
  assert.equal((await stat(socket)).isSocket(), true);
  assert.equal(await requestAdminSocket(root, { verb: 'verify' }), undefined);
  assert.equal((await cli('verify')).status, 0);

  await rm(socket);
  await writeFile(socket, '{}', { mode: 0o600 });
  const refused = await cli('verify');
  assert.equal(refused.status, 1);
  assert.match(refused.text, /not a private socket of this user/u);
});

test('A second server on the same store fails with the name of the first, which keeps its socket.', async (t) => {
  const { stateDirectory, cli } = await store(t);
  await serve(t, stateDirectory);
  await assert.rejects(
    startLocalHttpServer({ stateDirectory, port: 0 }),
    new RegExp(`open in another session \\(pid ${process.pid.toString()}\\)`, 'u'),
  );
  assert.equal((await cli('verify')).status, 0, 'the first server still answers on its socket');
});

test('The server refuses a file at the socket path that is not a socket, and keeps it.', async (t) => {
  const root = await mkdtemp(resolve(tmpdir(), 'mana-memory-admin-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, ADMIN_SOCKET), 'kept', { mode: 0o600 });
  await assert.rejects(startAdminSocket({ root, serve: async () => null }), /not a socket/u);
  assert.equal(await readFile(join(root, ADMIN_SOCKET), 'utf8'), 'kept');
});

test('The server drops a client that sends no request, and a client stops waiting for a server that does not answer.', async (t) => {
  const root = await mkdtemp(resolve(tmpdir(), 'mana-memory-admin-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const admin = await startAdminSocket({ root, serve: async () => new Promise(() => undefined), requestTimeoutMs: 100 });
  t.after(() => admin.close());
  const silent = createConnection(join(root, ADMIN_SOCKET));
  await new Promise<void>((done) => { silent.once('close', () => done()); });
  await assert.rejects(requestAdminSocket(root, { verb: 'verify' }, 100), /did not answer in time\. The command can still finish.*remove the agent and add it again/u);
});

test('The client refuses a listening socket with group or other mode bits, or with another owner.', async (t) => {
  const root = await mkdtemp(resolve(tmpdir(), 'mana-memory-admin-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const admin = await startAdminSocket({ root, serve: async () => null });
  t.after(() => admin.close());
  const socket = join(root, ADMIN_SOCKET);
  const refusal = /not a private socket of this user/u;
  for (const mode of [0o660, 0o606, 0o640]) {
    await chmod(socket, mode);
    await assert.rejects(requestAdminSocket(root, { verb: 'verify' }), refusal, `mode ${mode.toString(8)}`);
  }
  await chmod(socket, 0o600);
  const other = (await stat(socket)).uid + 1;
  const mocked = t.mock.method(process as { getuid: () => number }, 'getuid', () => other);
  await assert.rejects(requestAdminSocket(root, { verb: 'verify' }), refusal);
  mocked.mock.restore();
  assert.deepEqual(await requestAdminSocket(root, { verb: 'verify' }), { result: null });
});

// An object literal would set the prototype; only JSON text makes an own __proto__ key.
test('An admin command refuses a __proto__ field.', () => {
  for (const held of ['{"memoryKey":"learning/x"}', '"x"']) {
    const request: unknown = JSON.parse(`{"verb":"search","query":"x","__proto__":${held}}`);
    assert.throws(() => parseAdminRequest(request), /takes no field __proto__/u);
  }
});

test('memory list names every memory, also after the first hundred.', async (t) => {
  const { stateDirectory, cli } = await store(t);
  assert.equal((await cli('meaning', 'off')).status, 0);
  for (const part of [0, 1]) {
    // A slow machine stores them all too: the batch has no deadline here.
    const stored = await rememberBatchMana({ stateDirectory, bounds: { ...DEFAULT_RETRIEVAL_BOUNDS, batchDeadlineMs: Number.POSITIVE_INFINITY }, entries: Array.from({ length: 60 }, (_, place) => ({
      interactionId: `list-${part}-${place}`, memoryType: 'case' as const, memoryKey: `note/list-${part}-${place}`, text: `Shelf ${part} holds box ${place}.`,
    })) });
    assert.deepEqual([stored.written, stored.unprocessed], [60, 0]);
  }
  const { text } = await cli('memory', 'list');
  assert.equal(new Set(text.split('\n').map((line) => line.split('\t')[0])).size, 120);
  assert.equal((await cli('memory', 'list', '--prefix', 'note/list-1-')).text.split('\n').length, 60);
});
