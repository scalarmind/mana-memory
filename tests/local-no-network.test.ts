import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { InMemoryTransport, LATEST_PROTOCOL_VERSION, type JSONRPCMessage } from '@modelcontextprotocol/server';
import { main } from '../src/cli.ts';
import { LOCAL_PERSON } from '../src/application.ts';
import { readAgents } from '../src/local/agents.ts';
import { createManaMcpServer } from '../src/mcp/server.ts';

// docs/LOCAL-EDITION.md, "Proof of no telemetry": with every network path
// replaced by a stub that fails, the CLI and the MCP tools make zero calls.
test('Mana Memory makes no network call from the CLI or the MCP tools.', async (t) => {
  const calls: string[] = [];
  const originalFetch = globalThis.fetch;
  const originalConnect = net.connect;
  const originalCreateConnection = net.createConnection;
  globalThis.fetch = (async (input: unknown) => {
    calls.push(`fetch ${String(input)}`);
    throw new Error('network refused by the test');
  }) as typeof fetch;
  const refuse = ((...args: unknown[]) => {
    calls.push(`connect ${JSON.stringify(args[0])}`);
    throw new Error('network refused by the test');
  }) as typeof net.connect;
  net.connect = refuse;
  net.createConnection = refuse;
  t.after(() => {
    globalThis.fetch = originalFetch;
    net.connect = originalConnect;
    net.createConnection = originalCreateConnection;
  });
  const stateDirectory = await mkdtemp(resolve(tmpdir(), 'mana-memory-offline-'));
  t.after(() => rm(stateDirectory, { recursive: true, force: true }));
  const output = { log: () => undefined, error: () => undefined };
  const run = async (...args: string[]) => main([...args, '--state', stateDirectory], {}, output);
  assert.equal(await run('init'), 0);
  assert.equal(await run('agent', 'add', 'codex'), 0);
  assert.equal(await run('remember', '--key', 'learning/offline', '--text', 'Mana Memory works offline.'), 0);
  assert.equal(await run('search', 'offline'), 0);

  const [agent] = await readAgents(stateDirectory);
  assert.ok(agent);
  const server = createManaMcpServer({
    stateDirectory, grantId: agent.grantId, principalId: LOCAL_PERSON, actingAgent: agent.actingAgent,
  });
  const [client, served] = InMemoryTransport.createLinkedPair();
  const pending = new Map<number, (message: unknown) => void>();
  client.onmessage = (message) => {
    if ('id' in message && typeof message.id === 'number') pending.get(message.id)?.(message);
  };
  await client.start();
  await server.connect(served);
  t.after(() => server.close());
  let id = 0;
  const request = async (method: string, params: object) => {
    id += 1;
    const answered = new Promise((accept) => pending.set(id, accept));
    await client.send({ jsonrpc: '2.0', id, method, params } as JSONRPCMessage);
    return answered;
  };
  await request('initialize', { protocolVersion: LATEST_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 't', version: '1' } });
  for (const [name, args] of [
    ['mana_search', { query: 'offline' }],
    ['mana_retrieve', { query: 'offline' }],
    ['mana_standing_instructions', {}],
    ['mana_remember_interaction', { interactionId: 'offline-2', memoryType: 'case', memoryKey: 'note/offline', text: 'Stored offline.' }],
    ['mana_answer', { query: 'offline' }],
  ] as const) await request('tools/call', { name, arguments: args });
  assert.deepEqual(calls, []);
});
