import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { rememberInteractionMana, revokeLocalAgentMana, searchMana } from '../src/application.ts';
import { main } from '../src/cli.ts';
import { carriesInstructions, startLocalHttpServer } from '../src/mcp/local-http.ts';

type Rpc = { readonly result?: { readonly isError?: boolean; readonly instructions?: string; readonly content?: readonly { readonly text?: string }[];
  readonly tools?: readonly { readonly name: string }[] }; readonly error?: unknown };

// The server holds the store, as one process at a time does (PGlite). A seed
// writes before the server starts; stop() frees the store for the CLI.
async function store(
  t: { after: (fn: () => Promise<void>) => void }, seed?: (stateDirectory: string) => Promise<void>,
  options: Pick<Parameters<typeof startLocalHttpServer>[0], 'instructionsBuild'> = {},
) {
  const stateDirectory = await mkdtemp(resolve(tmpdir(), 'mana-memory-http-'));
  t.after(() => rm(stateDirectory, { recursive: true, force: true }));
  const lines: string[] = [];
  const output = { log: (line: string) => lines.push(line), error: (line: string) => lines.push(line) };
  const run = async (...args: string[]) => main([...args, '--state', stateDirectory], {}, output);
  assert.equal(await run('init'), 0);
  assert.equal(await run('agent', 'add', 'claude-code'), 0);
  const token = /Token \(shown once\): (mana_memory_[A-Za-z0-9_-]+)/u.exec(lines.join('\n'))?.[1];
  assert.ok(token);
  if (seed !== undefined) await seed(stateDirectory);
  let server: Awaited<ReturnType<typeof startLocalHttpServer>> | undefined = await startLocalHttpServer({ stateDirectory, port: 0, ...options });
  const port = server.port;
  const stop = async () => { await server?.close(); server = undefined; };
  const start = async () => { server = await startLocalHttpServer({ stateDirectory, port }); };
  t.after(stop);
  let id = 0;
  const call = async (method: string, params: object, headers: Record<string, string> = {}) => {
    id += 1;
    const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json', accept: 'application/json, text/event-stream',
        authorization: `Bearer ${token}`, ...headers,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    });
    if (response.status !== 200) return { status: response.status, body: null };
    // The answer comes as JSON, or as one server-sent event that carries it.
    const raw = await response.text();
    const data = raw.trimStart().startsWith('{') ? raw
      : raw.split('\n').filter((line) => line.startsWith('data: ')).map((line) => line.slice(6)).at(-1) ?? '{}';
    return { status: response.status, body: JSON.parse(data) as Rpc };
  };
  const tool = async (name: string, args: object) => (await call('tools/call', { name, arguments: args })).body?.result;
  return { stateDirectory, run, call, tool, lines, port, stop, start };
}

test('An agent with its token stores a record over HTTP and finds it.', async (t) => {
  const { call, tool } = await store(t);
  const initialized = await call('initialize', {
    protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' },
  });
  assert.equal(initialized.status, 200);
  const listed = await call('tools/list', {});
  const names = listed.body?.result?.tools?.map((entry) => entry.name) ?? [];
  assert.ok(names.includes('mana_search') && names.includes('mana_remember_interaction'), names.join(','));
  const stored = await tool('mana_remember_interaction', {
    interactionId: 'test-1', memoryType: 'case', memoryKey: 'learning/loopback',
    title: 'Publish on loopback only', text: 'Publish the Mana Memory port on 127.0.0.1 only.',
  });
  assert.notEqual(stored?.isError, true, stored?.content?.[0]?.text);
  const found = await tool('mana_search', { query: 'loopback port' });
  assert.notEqual(found?.isError, true, found?.content?.[0]?.text);
  assert.match(found?.content?.[0]?.text ?? '', /Publish the Mana Memory port/u);
});

test('Only an initialize and a server/discover build the standing instructions, and both carry them.', async (t) => {
  let builds = 0;
  const { call, tool } = await store(t, undefined, {
    instructionsBuild: async () => { builds += 1; return 'The standing text.'; },
  });
  assert.equal((await call('tools/list', {})).status, 200);
  assert.notEqual((await tool('mana_search', { query: 'initialize server/discover' }))?.isError, true);
  assert.equal(builds, 0);
  const clientInfo = { name: 'test', version: '1.0.0' };
  const opened = await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo });
  assert.equal(opened.body?.result?.instructions, 'The standing text.');
  assert.equal(builds, 1);
  const discovered = await call('server/discover', { _meta: {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientInfo': clientInfo, 'io.modelcontextprotocol/clientCapabilities': {},
  } }, { 'mcp-method': 'server/discover', 'mcp-protocol-version': '2026-07-28' });
  assert.equal(discovered.body?.result?.instructions, 'The standing text.', JSON.stringify(discovered));
  assert.equal(builds, 2);
});

test('The method of the message decides, not a text in it.', () => {
  assert.equal(carriesInstructions('[{"method":"initialize"}]'), true);
  for (const body of ['', 'null', '[null]', '"initialize"', '{"method":"tools/call","params":{"arguments":{"method":"initialize"}}}']) {
    assert.equal(carriesInstructions(body), false, body);
  }
});

test('A hosted-only tool answers with its typed gap.', async (t) => {
  const { tool } = await store(t);
  const answered = await tool('mana_answer', { query: 'what is stored' });
  assert.equal(answered?.isError, true);
  assert.deepEqual(JSON.parse(answered?.content?.[0]?.text ?? '{}').status, 'edition_gap');
});

test('A request without a valid token, or with a foreign Host header, is refused.', async (t) => {
  const { call, run, port, stop, start } = await store(t);
  assert.equal((await call('tools/list', {}, { authorization: '' })).status, 401);
  assert.equal((await call('tools/list', {}, { authorization: 'Bearer mana_memory_notavalidtokenatall' })).status, 401);
  // fetch() cannot set a Host header, so this request goes through node:http.
  const foreignHost = await new Promise<number | undefined>((accept, reject) => {
    const sent = httpRequest({ host: '127.0.0.1', port, path: '/mcp', method: 'POST',
      headers: { host: 'attacker.example:8765', 'content-type': 'application/json' } }, (response) => {
      response.resume();
      accept(response.statusCode);
    });
    sent.on('error', reject);
    sent.end('{}');
  });
  assert.equal(foreignHost, 403);
  // A removed agent's token no longer opens the store.
  await stop();
  assert.equal(await run('agent', 'remove', 'claude-code'), 0);
  await start();
  assert.equal((await call('tools/list', {})).status, 401);
});

test('A valid token with the Origin of a browser page is refused, and a request with no Origin is served.', async (t) => {
  const { call, port } = await store(t);
  assert.equal((await call('tools/list', {})).status, 200);
  for (const origin of ['https://attacker.example', 'http://localhost:3000', `https://127.0.0.1:${port}`, 'null', '']) {
    assert.equal((await call('tools/list', {}, { origin })).status, 403, origin);
  }
  assert.equal((await call('tools/list', {}, { origin: `http://127.0.0.1:${port}` })).status, 200);
});

test('A named segment audience is refused in Mana Memory.', async (t) => {
  const { tool } = await store(t);
  const refused = await tool('mana_remember_interaction', {
    interactionId: 'test-2', memoryType: 'case', memoryKey: 'note/x', text: 'A statement.',
    audience: ['seg_000000000000000000000000'],
  });
  assert.equal(refused?.isError, true);
  assert.equal(refused?.content?.[0]?.text, 'The memory audience is not available.');
});

test('Removing an agent revokes its grant in the ledger.', async (t) => {
  const { stateDirectory, run, lines, stop } = await store(t);
  await stop();
  assert.equal(await run('agent', 'list'), 0);
  const grantId = lines.map((line) => line.split('\t')).find((cells) => cells[0] === 'claude-code')?.[1];
  assert.ok(grantId);
  assert.equal(await run('agent', 'remove', 'claude-code'), 0);
  // The CLI revoked the grant, so a second revoke finds nothing to revoke.
  assert.deepEqual(await revokeLocalAgentMana({ stateDirectory, grantId }), { revoked: false });
});

test('A restricted record never reaches an agent, while the person finds it.', async (t) => {
  const { tool } = await store(t, async (stateDirectory) => {
    await rememberInteractionMana({
      stateDirectory, interactionId: 'restricted-1', memoryType: 'case', memoryKey: 'note/salary-band',
      text: 'The restricted salary band marker is qv7zt.', classification: 'restricted',
    });
    const person = await searchMana({ stateDirectory, query: 'salary band marker qv7zt' });
    assert.ok(person.some((result) => JSON.stringify(result).includes('qv7zt')), 'the person cannot find the record');
  });
  const searched = await tool('mana_search', { query: 'salary band marker qv7zt' });
  assert.notEqual(searched?.isError, true, searched?.content?.[0]?.text);
  assert.doesNotMatch(JSON.stringify(searched ?? {}), /qv7zt/u);
  const listed = await tool('mana_memory_list', { memoryKey: 'note/salary-band' });
  assert.doesNotMatch(JSON.stringify(listed ?? {}), /qv7zt/u);
});

test('A token that stays in agents.json after its grant is revoked opens nothing.', async (t) => {
  const { stateDirectory, run, call, tool, lines, stop, start } = await store(t, async (directory) => {
    await rememberInteractionMana({
      stateDirectory: directory, interactionId: 'revoked-1', memoryType: 'case', memoryKey: 'note/kiln-schedule',
      text: 'The kiln schedule marker is zx3pw.',
    });
  });
  // Before the revoke, the same token lists the tools and finds the record.
  const before = await call('tools/list', {});
  assert.equal(before.status, 200);
  assert.ok(before.body?.result?.tools?.some((entry) => entry.name === 'mana_remember_interaction'));
  assert.match(JSON.stringify(await tool('mana_search', { query: 'kiln schedule marker zx3pw' }) ?? {}), /zx3pw/u);
  // The server owns the store, so the grant is revoked while it is stopped.
  await stop();
  assert.equal(await run('agent', 'list'), 0);
  const grantId = lines.map((line) => line.split('\t')).find((cells) => cells[0] === 'claude-code')?.[1];
  assert.ok(grantId);
  const agentsFile = resolve(stateDirectory, 'agents.json');
  const agentsBefore = await readFile(agentsFile);
  assert.deepEqual(await revokeLocalAgentMana({ stateDirectory, grantId }), { revoked: true });
  assert.deepEqual(await readFile(agentsFile), agentsBefore);
  await start();
  // The token is still in the file, so the grant alone decides.
  const after = await call('tools/list', {});
  // A read tool is listed, and each call checks the grant. No write tool is listed.
  const names = after.status === 200 ? after.body?.result?.tools?.map((entry) => entry.name) ?? [] : [];
  assert.ok(!names.includes('mana_remember_interaction') && !names.includes('mana_memory_correct'), names.join(','));
  const searched = await call('tools/call', { name: 'mana_search', arguments: { query: 'kiln schedule marker zx3pw' } });
  assert.doesNotMatch(JSON.stringify(searched), /zx3pw/u);
  assert.ok(searched.status !== 200 || searched.body?.result?.isError === true || searched.body?.error !== undefined);
});
