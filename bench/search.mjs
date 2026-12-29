// How fast and how well the search answers, on this machine.
//
//   node bench/search.mjs [--facts 256] [--rounds 3] [--store <folder>] [--model google|granite]
//
// It writes invented facts into a store of its own, asks 24 questions in the
// words of the fact and 24 in other words, and each one four times in a round.
// "Search" is the search inside the process. "Whole call" is mana_search over
// HTTP, as an agent makes it, with its token and its access check. Without
// --store, the store is a temporary folder that is deleted at the end. A named
// store stays, and the next run measures its facts again.
// It opens no connection to another machine and never opens your own store.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { cpus, loadavg, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { facts, QUESTIONS } from './facts.mjs';

const option = (name, fallback) => {
  const at = process.argv.indexOf(`--${name}`);
  return at < 0 ? fallback : process.argv[at + 1];
};
const kept = option('store', undefined);
// The token and the number of facts of a kept store, written when all the facts are in it.
const HELD = 'bench.json';
const held = kept !== undefined && existsSync(join(kept, HELD)) ? JSON.parse(await readFile(join(kept, HELD), 'utf8')) : undefined;
const count = Number(option('facts', held?.facts ?? '256'));
const rounds = Number(option('rounds', '3'));
if (!Number.isInteger(count) || count < 24 || !Number.isInteger(rounds) || rounds < 1) throw new Error('--facts is 24 or more, and --rounds is 1 or more.');
if (held !== undefined && held.facts !== count) throw new Error(`The store in ${kept} holds ${held.facts} facts, not ${count}. Leave --facts out, or name another folder.`);
if (held === undefined && kept !== undefined && existsSync(join(kept, 'store'))) throw new Error(`The store in ${kept} is not one that a bench finished. Name another folder.`);
const folder = kept === undefined ? await mkdtemp(join(tmpdir(), 'mana-memory-bench-')) : resolve(kept);
const store = join(folder, 'store');
let token = held?.token;
const source = (path) => import(new URL(`../src/${path}`, import.meta.url));

const round1 = (value) => value >= 100 ? Math.round(value) : Math.round(value * 10) / 10;
const percentile = (times, part) => round1([...times].sort((a, b) => a - b)[Math.ceil(times.length * part) - 1]);
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) / 2)];
const say = (line) => process.stderr.write(`${line}\n`);
// A fixed piece of work: the same number on each run means a quiet machine.
const fixedWork = () => { const from = performance.now(); let x = 0; for (let i = 0; i < 4e7; i += 1) x = (x * 31 + i) | 0; return round1(performance.now() - from + (x === 0.5 ? 1 : 0)); };

// One round: each question four times, and where the right fact came.
async function ask(find) {
  const out = {};
  for (const [words, list] of Object.entries(QUESTIONS)) {
    for (const { question } of list) await find(question);
    const times = [];
    const places = [];
    for (let turn = 0; turn < 4; turn += 1) {
      for (const { question, key } of list) {
        const from = performance.now();
        const found = await find(question);
        times.push(performance.now() - from);
        if (turn === 0) places.push(found.findIndex((result) => result.memoryKey === key));
      }
    }
    const within = (top) => places.filter((place) => place >= 0 && place < top).length;
    out[words] = { p50: percentile(times, 0.5), p95: percentile(times, 0.95), first: within(1), firstThree: within(3) };
  }
  return out;
}

const app = await source('application.ts');
const { createDatabaseRuntime } = await source('storage/database.ts');
const { assertPrivateStateDirectory } = await source('storage/state-directory.ts');
const meaning = await source('local/meaning.ts').catch(() => undefined);

async function inProcess(action) {
  const runtime = await createDatabaseRuntime((await assertPrivateStateDirectory(store)).database);
  try {
    return await action((work) => runtime.run(work));
  } finally {
    await meaning?.settleMeaning();
    await runtime.close();
  }
}

if (token === undefined) {
  const { newAgentToken } = await source('local/agents.ts');
  const { runAdminCommand } = await source('local/admin-commands.ts');
  await app.initializeMana(store);
  token = newAgentToken();
  const from = performance.now();
  await inProcess(async (run) => {
    const all = facts(count);
    for (let at = 0; at < all.length; at += 100) {
      await run(() => app.rememberBatchMana({
        stateDirectory: store, bounds: { batchMemoryEntries: 100, batchMemoryBytes: 10_000_000, batchDeadlineMs: 600_000 },
        entries: all.slice(at, at + 100).map((fact) => ({ interactionId: fact.key.replace('/', ':'), memoryType: 'case', memoryKey: fact.key, title: fact.title, text: fact.text })),
      }));
    }
    await run(() => runAdminCommand(store, { verb: 'agent-add', name: 'bench', tokenSha256: createHash('sha256').update(token).digest('hex') }));
  });
  await writeFile(join(folder, HELD), JSON.stringify({ token, facts: count }), { mode: 0o600 });
  say(`${count} facts written in ${Math.round((performance.now() - from) / 1000)} s`);
}

let model = 'none: words only';
const inside = [];
await inProcess(async (run) => {
  if (meaning !== undefined) {
    const from = performance.now();
    await run(() => app.memoryChangedMana(store));
    const named = option('model', undefined);
    let view = await run(() => app.meaningMana({ stateDirectory: store, ...(named === undefined ? {} : { use: named }) }));
    while (view.state === 'on' && view.problem === undefined && (view.next !== undefined || view.ready + (view.unread ?? 0) < view.memories)) {
      await new Promise((done) => { setTimeout(done, 1_000); });
      view = await run(() => app.meaningMana({ stateDirectory: store }));
    }
    if (view.state === 'on' && view.problem === undefined) model = view.model;
    say(`search by meaning: ${view.state}, ${view.ready} of ${view.memories} ready after ${Math.round((performance.now() - from) / 1000)} s${view.problem === undefined ? '' : `, ${view.problem}`}`);
  }
  const { readAgents } = await source('local/agents.ts');
  const agent = (await readAgents(store)).find((held) => held.name === 'bench');
  const requester = await run(() => app.requesterForGrantMana({ stateDirectory: store, grantId: agent.grantId, principalId: app.LOCAL_PERSON, actingAgent: agent.actingAgent }));
  for (let turn = 0; turn < rounds; turn += 1) inside.push(await ask((query) => run(() => app.searchMana({ stateDirectory: store, query, requester }))));
});

const port = await new Promise((done) => {
  const probe = createServer().listen(0, '127.0.0.1', () => { const { port: free } = probe.address(); probe.close(() => done(free)); });
});
const environment = { ...process.env, MANA_HOST: '127.0.0.1', MANA_EXPORT_FOLDER: '' };
const server = spawn(process.execPath, [fileURLToPath(new URL('../src/cli.ts', import.meta.url)), 'serve', '--state', store, '--port', String(port)], { stdio: ['ignore', 'ignore', 'inherit'], env: environment });
const gone = new Promise((done) => { server.once('exit', done); });
let id = 0;
const call = async (method, params) => {
  id += 1;
  const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18', authorization: `Bearer ${token}` },
  });
  const text = await response.text();
  const body = JSON.parse(text.trimStart().startsWith('{') ? text : text.split('\n').filter((line) => line.startsWith('data: ')).at(-1).slice(6));
  if (!response.ok || body.error !== undefined || body.result?.isError === true) throw new Error(`The call failed: ${text.slice(0, 300)}`);
  return body.result;
};
const whole = [];
const pings = [];
let opened;
let firstSearch;
try {
  for (let tries = 0; ; tries += 1) {
    if (await fetch(`http://127.0.0.1:${port}/health`).then((response) => response.ok, () => false)) break;
    if (tries > 600) throw new Error('The server did not start.');
    await new Promise((done) => { setTimeout(done, 50); });
  }
  const search = async (query) => {
    const result = await call('tools/call', { name: 'mana_search', arguments: { query } });
    return (result.structuredContent ?? JSON.parse(result.content[0].text)).results;
  };
  let from = performance.now();
  await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'bench', version: '1' } });
  opened = round1(performance.now() - from);
  // An agent reads its instructions and thinks before it searches.
  await new Promise((done) => { setTimeout(done, 3_000); });
  from = performance.now();
  await search('Is anything known about invoices?');
  firstSearch = round1(performance.now() - from);
  for (let turn = 0; turn < rounds; turn += 1) whole.push(await ask(search));
  for (let turn = 0; turn < 96; turn += 1) { from = performance.now(); await call('ping', {}); pings.push(performance.now() - from); }
} finally {
  server.kill('SIGTERM');
  await gone;
  if (kept === undefined) await rm(folder, { recursive: true, force: true });
}

const middle = (list, words, part) => median(list.map((one) => one[words][part]));
const row = (name, words) => `| ${count} | ${name} | ${middle(inside, words, 'p50')} / ${middle(inside, words, 'p95')} ms | ${middle(whole, words, 'p50')} / ${middle(whole, words, 'p95')} ms | ${middle(whole, words, 'first')} of 24 | ${middle(whole, words, 'firstThree')} of 24 |`;
console.log(`Machine: ${process.platform} ${process.arch}, ${cpus()[0]?.model ?? 'unknown'}, ${cpus().length} cores, Node.js ${process.versions.node}, ${new Date().toISOString().slice(0, 10)}`);
console.log(`Load at the end: ${loadavg()[0].toFixed(1)}. Fixed work: ${fixedWork()} ms. Model: ${model}`);
console.log(`Open a session: ${opened} ms. First search, 3 seconds later: ${firstSearch} ms. Ping: ${percentile(pings, 0.5)} / ${percentile(pings, 0.95)} ms.`);
console.log(`Middle of ${rounds} rounds, half of the calls / 95 of 100 calls are faster:\n`);
console.log('| Facts | Question | Search | Whole call | Right one first | In the first three |\n| --- | --- | --- | --- | --- | --- |');
console.log(row('Same words', 'same'));
console.log(row('Other words', 'other'));
