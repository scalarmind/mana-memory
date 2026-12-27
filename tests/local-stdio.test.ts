import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { main } from '../src/cli.ts';

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const OPEN = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
  protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' },
} });

async function freePort(): Promise<number> {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as AddressInfo;
  probe.close();
  return port;
}

test('A stdio session ends with its client and leaves the store free.', async (t) => {
  const stateDirectory = await mkdtemp(join(tmpdir(), 'mana-memory-stdio-'));
  t.after(async () => rm(stateDirectory, { recursive: true, force: true }));
  const quiet = { log: () => undefined, error: () => undefined };
  const run = async (...args: string[]) => main([...args, '--state', stateDirectory], {}, quiet);
  assert.equal(await run('init'), 0);
  assert.equal(await run('agent', 'add', 'claude-code'), 0);
  for (const leave of ['the client is gone', 'SIGTERM'] as const) {
    const session = spawn(process.execPath, [CLI, 'mcp', '--agent', 'claude-code', '--state', stateDirectory], { stdio: ['pipe', 'pipe', 'ignore'] });
    t.after(() => { session.kill('SIGKILL'); });
    session.stdin.write(`${OPEN}\n`);
    const [answer] = await once(session.stdout, 'data') as [Buffer];
    assert.match(String(answer), /"serverInfo"/u);
    assert.equal(await run('memory', 'list'), 1, 'the session holds the store');
    if (leave === 'SIGTERM') session.kill('SIGTERM');
    else session.stdin.end();
    const [code] = await once(session, 'exit', { signal: AbortSignal.timeout(20_000) }) as [number | null];
    assert.equal(code, 0, leave);
    assert.equal(await run('memory', 'list'), 0, `${leave}: the store is free`);
  }
});

test('A stop that is asked for more than once closes the store and leaves no lock.', async (t) => {
  const stateDirectory = await mkdtemp(join(tmpdir(), 'mana-memory-stop-'));
  t.after(async () => rm(stateDirectory, { recursive: true, force: true }));
  const quiet = { log: () => undefined, error: () => undefined };
  const run = async (...args: string[]) => main([...args, '--state', stateDirectory], {}, quiet);
  assert.equal(await run('init'), 0);
  assert.equal(await run('agent', 'add', 'claude-code'), 0);
  const left = async () => (await readdir(stateDirectory)).filter((name) => name.includes('.lock') || name.endsWith('.sock'));
  const ends = async (session: ChildProcess, what: string) => {
    const [code] = await once(session, 'exit', { signal: AbortSignal.timeout(20_000) }) as [number | null];
    assert.equal(code, 0, what);
    assert.deepEqual(await left(), [], what);
  };
  const start = (...args: string[]) => {
    const session = spawn(process.execPath, [CLI, ...args, '--state', stateDirectory], { stdio: ['pipe', 'pipe', 'ignore'] });
    t.after(() => { session.kill('SIGKILL'); });
    return session;
  };
  // A client ends stdin, then sends signals a few milliseconds later.
  const stdio = start('mcp', '--agent', 'claude-code');
  stdio.stdin.write(`${OPEN}\n`);
  await once(stdio.stdout, 'data');
  assert.notDeepEqual(await left(), [], 'the session holds the store');
  stdio.stdin.end();
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGTERM'] as const) {
    await wait(3);
    stdio.kill(signal);
  }
  await ends(stdio, 'mcp');
  const server = start('serve', '--port', String(await freePort()));
  await once(server.stdout, 'data');
  server.kill('SIGINT');
  await wait(3);
  server.kill('SIGTERM');
  await ends(server, 'serve');
});
