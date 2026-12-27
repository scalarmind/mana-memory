import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { main } from '../src/cli.ts';
import { BLOCK_BEGIN, BLOCK_END, MEMORY_BLOCK, OPERATING_RULES, connectedPrompt } from '../src/mcp/connect-prompt.ts';
import { publishedPort, startLocalHttpServer } from '../src/mcp/local-http.ts';

async function folder(t: { after: (fn: () => Promise<void>) => void }): Promise<string> {
  const stateDirectory = await mkdtemp(resolve(tmpdir(), 'mana-memory-onboarding-'));
  t.after(() => rm(stateDirectory, { recursive: true, force: true }));
  return stateDirectory;
}

async function cli(args: readonly string[], environment: Record<string, string> = {}) {
  const lines: string[] = [];
  const status = await main(args, environment, { log: (line) => lines.push(line), error: (line) => lines.push(line) });
  return { status, text: lines.join('\n') };
}

test('The rules carry the Mana Memory block once, between its two markers, and ask before the install.', () => {
  assert.ok(MEMORY_BLOCK.startsWith(BLOCK_BEGIN));
  assert.ok(MEMORY_BLOCK.endsWith(BLOCK_END));
  assert.equal(OPERATING_RULES.split(BLOCK_BEGIN).length, 3, 'once in the install sentence, once in the block');
  assert.match(OPERATING_RULES, /Ask my permission first/u);
  assert.match(OPERATING_RULES, /Never rewrite the rest of the file/u);
  assert.match(MEMORY_BLOCK, /mana_standing_instructions/u);
  assert.match(MEMORY_BLOCK, /mana_search/u);
  assert.match(MEMORY_BLOCK, /mana_remember_interaction/u);
  assert.match(MEMORY_BLOCK, /Never store or echo a secret/u);
});

// Over HTTP, so the test reads the same server instructions as a client.
test('An agent with any name gets the rules and the block at initialize.', async (t) => {
  const stateDirectory = await folder(t);
  assert.equal((await cli(['init', '--state', stateDirectory])).status, 0);
  const added = await cli(['agent', 'add', 'my-notes', '--state', stateDirectory]);
  assert.equal(added.status, 0);
  const token = /Token \(shown once\): (\S+)/u.exec(added.text)?.[1];
  assert.ok(token);
  const server = await startLocalHttpServer({ stateDirectory, port: 0 });
  t.after(() => server.close());
  const response = await fetch(`http://127.0.0.1:${server.port}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1.0.0' },
    } }),
  });
  assert.equal(response.status, 200);
  const raw = await response.text();
  const data = raw.trimStart().startsWith('{') ? raw
    : raw.split('\n').filter((line) => line.startsWith('data: ')).map((line) => line.slice(6)).at(-1) ?? '{}';
  const instructions = (JSON.parse(data) as { result?: { instructions?: string } }).result?.instructions ?? '';
  assert.match(instructions, /How to work with this store \(revision [0-9a-f]{12}, /u);
  assert.ok(instructions.includes(MEMORY_BLOCK));
});

test('Adding an agent prints its stdio commands with the store folder, and the prompt to paste.', async (t) => {
  const stateDirectory = await folder(t);
  assert.equal((await cli(['init', '--state', stateDirectory])).status, 0);
  const added = await cli(['agent', 'add', 'codex', '--state', stateDirectory]);
  assert.equal(added.status, 0);
  assert.match(added.text, /claude mcp add --scope user mana -- node \S+cli\.ts mcp --agent codex --state /u);
  assert.match(added.text, /codex mcp add mana -- node \S+cli\.ts mcp --agent codex/u);
  assert.ok(added.text.includes(stateDirectory));
  assert.ok(added.text.includes(connectedPrompt()));
});

test('In the container, adding an agent prints the HTTP command and no path inside the image.', async (t) => {
  const stateDirectory = await folder(t);
  assert.equal((await cli(['init', '--state', stateDirectory])).status, 0);
  const added = await cli(['agent', 'add', 'claude-code', '--state', stateDirectory], { MANA_IN_CONTAINER: '1', MANA_PUBLISHED_PORT: '28765' });
  assert.equal(added.status, 0);
  assert.match(added.text, /^ {2}export MANA_TOKEN_CLAUDE_CODE=mana_memory_\S+$/mu);
  assert.match(added.text, /claude mcp add --scope user --transport http mana http:\/\/127\.0\.0\.1:28765\/mcp --header "Authorization: Bearer \$\{MANA_TOKEN_CLAUDE_CODE\}"/u);
  assert.match(added.text, /codex mcp add mana --url http:\/\/127\.0\.0\.1:28765\/mcp/u);
  assert.doesNotMatch(added.text, /mcp --agent/u);
});

test('The prompt command prints the paste for a connected agent.', async () => {
  const printed = await cli(['prompt']);
  assert.equal(printed.status, 0);
  assert.equal(printed.text, connectedPrompt());
});

test('A command on a store that is not there says how to make it, and a container makes its own at its first start.', async (t) => {
  const root = await folder(t);
  const stateDirectory = resolve(root, 'none');
  for (const args of [['memory', 'list'], ['serve', '--port', '0'], ['agent', 'add', 'codex']]) {
    const { status, text } = await cli([...args, '--state', stateDirectory]);
    assert.equal(status, 1);
    assert.equal(text, `There is no Mana Memory store at ${stateDirectory}. Run: mana init`);
  }
  // The port is taken, so the server stops after it made the store.
  const taken = createServer();
  await new Promise<void>((done) => { taken.listen(0, '127.0.0.1', done); });
  t.after(() => new Promise<void>((done) => { taken.close(() => done()); }));
  const port = String((taken.address() as { port: number }).port);
  const started = await cli(['serve', '--port', port, '--state', stateDirectory], { MANA_IN_CONTAINER: '1' });
  assert.match(started.text, /EADDRINUSE/u);
  assert.equal((await stat(resolve(stateDirectory, 'pglite'))).isDirectory(), true);
});

test('A record with no title takes the first line of its text, and the published port must be a port.', async (t) => {
  const stateDirectory = await folder(t);
  await cli(['init', '--state', stateDirectory]);
  await cli(['remember', '--key', 'note/one', '--text', 'The first line.\nMore words.', '--state', stateDirectory]);
  await cli(['remember', '--key', 'note/two', '--text', 'x'.repeat(200), '--state', stateDirectory]);
  // A note of Obsidian starts with a line of dashes: that is a text, not an option.
  assert.equal((await cli(['remember', '--key', 'note/dashes', '--text', '---\ntags: garden\n---\nThe kiln is old.', '--state', stateDirectory])).status, 0);
  assert.equal((await cli(['remember', '--key', 'note/none', '--text', '--title', 'x', '--state', stateDirectory])).status, 1);
  assert.equal((await cli(['remember', '--key', 'note/none', '--text', '', '--state', stateDirectory])).status, 1);
  const { text } = await cli(['memory', 'list', '--state', stateDirectory]);
  assert.match(text, /^note\/dashes\ttags: garden$/mu);
  assert.doesNotMatch(text, /note\/none/u);
  assert.match(text, /^note\/one\tThe first line\.$/mu);
  assert.match(text, /^note\/two\tx{79}…$/mu);
  for (const value of ['0', '70000', 'x', '']) assert.equal(publishedPort({ MANA_PUBLISHED_PORT: value }), 8765);
});
