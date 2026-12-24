import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { rememberInteractionMana, searchMana } from '../src/application.ts';
import { main } from '../src/cli.ts';
import { judgeView, localJudge, SENT, storeJudgeToken } from '../src/local/judge.ts';
import { startLocalHttpServer } from '../src/mcp/local-http.ts';
import type { SearchJudgment } from '../src/search/judged.ts';

type Sent = { readonly url: string; readonly authorization: string; readonly body: string };
type Hit = { readonly title: string; readonly excerpt: string; readonly key: string | null };

// A stub in the place of TypeSafe: it scores a hit by whether its title holds "gold".
function stub(sent: Sent[], answer: (hits: readonly Hit[]) => Promise<Response> | Response = scores) {
  return (async (url: unknown, init?: RequestInit) => {
    const body = String(init?.body);
    sent.push({ url: String(url), authorization: new Headers(init?.headers).get('authorization') ?? '', body });
    return answer((JSON.parse(body) as { state: { results: readonly Hit[] } }).state.results);
  }) as typeof fetch;
}

function scores(hits: readonly Hit[]): Response {
  return Response.json({
    model: 'jev-1.13.0',
    answers: Object.fromEntries(hits.map((hit, index) => [`result_${index}`, { type: 'noul', noul: hit.title.includes('gold') ? 0.9 : 0.1 }])),
  });
}

// A new token for each test: the count of failures belongs to a token.
let made = 0;
const newToken = (): string => `test-token-marker-${String(made += 1).padStart(8, '0')}`;

async function store(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mana-memory-judge-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDirectory = join(root, 'store');
  const lines: string[] = [];
  const output = { log: (line: string) => lines.push(line), error: (line: string) => lines.push(line) };
  const cli = async (...args: string[]) => {
    lines.length = 0;
    const status = await main([...args, '--state', stateDirectory], {}, output);
    return { status, text: lines.join('\n') };
  };
  await cli('init');
  const remember = async (memoryKey: string, title: string, text: string, classification?: 'confidential' | 'restricted') => rememberInteractionMana({
    stateDirectory, interactionId: memoryKey.replace('/', '-'), memoryType: 'case', memoryKey, title, text, audience: 'private',
    ...(classification === undefined ? {} : { classification }),
  });
  await remember('note/a', 'Deploy deploy deploy', 'deploy deploy deploy window');
  await remember('note/b', 'The gold one', `We deploy on Tuesday. ${'More words of the note. '.repeat(80)}`);
  await remember('note/c', 'Marker-confidential', 'deploy pay list Marker-confidential', 'confidential');
  await remember('note/r', 'Marker-restricted', 'deploy keys Marker-restricted', 'restricted');
  const search = async (fetchImpl: typeof fetch, environment: Record<string, string> = {}) => {
    let judgment: SearchJudgment | undefined;
    const judge = await localJudge(stateDirectory, environment, fetchImpl);
    const results = await searchMana({ stateDirectory, query: 'deploy', judge, onJudgment: (held) => { judgment = held; } });
    return { keys: results.map((result) => result.memoryKey ?? null), judgment };
  };
  return { root, stateDirectory, cli, search, tokenFile: join(stateDirectory, 'secrets/typesafe-token') };
}

test('Judged search is off until the person gives a token, and the notice comes first.', async (t) => {
  const { stateDirectory, cli, search } = await store(t);
  const sent: Sent[] = [];
  assert.equal((await search(stub(sent))).judgment, undefined);
  assert.match((await cli('judge', 'on', '--yes')).text, /Set the token first/u);
  // A token that another program of the machine left in the environment turns nothing on.
  assert.equal((await search(stub(sent), { MANA_JUDGMENT_API_KEY: newToken() })).judgment, undefined);
  await storeJudgeToken(stateDirectory, newToken());
  assert.equal((await judgeView(stateDirectory)).on, true, 'the token turns it on');
  await cli('judge', 'off');
  assert.equal((await search(stub(sent))).judgment, undefined);
  // The person sees what is sent, and an answer that is not yes changes nothing.
  const asked = await cli('judge', 'on');
  assert.equal(asked.status, 1);
  assert.ok(asked.text.startsWith(SENT), asked.text);
  assert.match(SENT, /query.*title, key and an excerpt.*600 characters.*TypeSafe \(api\.typesafe\.ai\)\. Confidential and restricted memories are never sent/u);
  assert.equal((await judgeView(stateDirectory)).on, false);
  assert.deepEqual(sent, []);
});

test('A judged search sends only what the notice says, never a confidential or restricted memory, and reorders the results.', async (t) => {
  const { stateDirectory, search } = await store(t);
  const token = newToken();
  await storeJudgeToken(stateDirectory, token);
  const sent: Sent[] = [];
  const plain = await searchMana({ stateDirectory, query: 'deploy' });
  const { keys, judgment } = await search(stub(sent));
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.url, 'https://api.typesafe.ai/v1/systemone');
  assert.equal(sent[0]?.authorization, `Bearer ${token}`);
  const { state } = JSON.parse(sent[0]?.body ?? '{}') as { state: { query: string; results: Hit[] } };
  assert.deepEqual(Object.keys(state).sort(), ['query', 'results']);
  assert.deepEqual(state.results.map((hit) => hit.key).sort(), ['note/a', 'note/b']);
  for (const hit of state.results) {
    assert.deepEqual(Object.keys(hit).sort(), ['excerpt', 'key', 'title']);
    assert.ok(hit.excerpt.length <= 600);
  }
  assert.doesNotMatch(sent[0]?.body ?? '', /Marker-|person:local/u);
  assert.ok(keys.indexOf('note/b') < keys.indexOf('note/a'), 'the relevant one is before the other one');
  const places = (list: readonly (string | null)[]) => ['note/c', 'note/r'].map((key) => list.indexOf(key));
  assert.deepEqual(places(keys), places(plain.map((result) => result.memoryKey ?? null)), 'a memory that was not sent keeps its place');
  assert.deepEqual([...keys].sort(), plain.map((result) => result.memoryKey ?? null).sort(), 'no result is added or lost');
  assert.deepEqual(judgment?.status === 'judged' && [judgment.judged, judgment.withheld, judgment.providerId], [2, 2, 'typesafe']);
});

test('When TypeSafe fails or is slow, the search keeps its order, says why, and after three failures does not wait again.', async (t) => {
  const { stateDirectory, search } = await store(t);
  const plain = (await searchMana({ stateDirectory, query: 'deploy' })).map((result) => result.memoryKey ?? null);
  const failures: [string, () => Promise<Response>][] = [
    ['token_refused', async () => new Response('no', { status: 401 })],
    ['malformed', async () => new Response('not json')],
    ['malformed', async () => Response.json({ model: 'jev-1.13.0', answers: {} })],
    ['malformed', async () => Response.json({ answers: { result_0: { type: 'noul', noul: 7 }, result_1: { type: 'noul', noul: 'x' } } })],
    ['unreachable', async () => new Response('busy', { status: 429 })],
    ['unreachable', async () => { throw new TypeError('network'); }],
    ['timeout', () => new Promise<Response>(() => undefined)],
  ];
  for (const [reason, answer] of failures) {
    await storeJudgeToken(stateDirectory, newToken());
    const { keys, judgment } = await search(stub([], answer), { MANA_JUDGMENT_TIMEOUT_MS: '200' });
    assert.deepEqual([keys, judgment?.status === 'unavailable' && judgment.reason], [plain, reason]);
  }
  await storeJudgeToken(stateDirectory, newToken());
  const sent: Sent[] = [];
  const broken = stub(sent, () => new Response('down', { status: 503 }));
  for (let index = 0; index < 3; index += 1) await search(broken);
  const { judgment } = await search(broken);
  assert.equal(judgment?.status === 'unavailable' && judgment.reason, 'paused');
  assert.equal(sent.length, 3);
});

test('The token is a file that only the person can read, and no output shows it.', async (t) => {
  const { root, stateDirectory, cli, tokenFile } = await store(t);
  const token = newToken();
  // Typed in the terminal or piped, never an argument. A stub loads first, so nothing leaves the machine.
  const offline = join(root, 'offline.mjs');
  await writeFile(offline, 'globalThis.fetch = async () => new Response("no", { status: 503 });');
  const piped = spawnSync(process.execPath, ['--import', offline, resolve(import.meta.dirname, '../src/cli.ts'), 'judge', 'token', '--state', stateDirectory], { input: `${token}\n`, encoding: 'utf8' });
  assert.equal(piped.status, 0, piped.stderr);
  assert.ok(piped.stdout.startsWith(SENT), 'the notice comes before the token');
  assert.match(piped.stdout, /TypeSafe did not answer \(unreachable\)/u);
  assert.equal((await stat(tokenFile)).mode & 0o777, 0o600);
  assert.equal(await readFile(tokenFile, 'utf8'), `${token}\n`);
  const shown = [piped.stdout, piped.stderr, (await cli('judge', 'status')).text, JSON.stringify(await judgeView(stateDirectory))].join('\n');
  assert.equal(shown.includes(token), false);
  assert.match(shown, /token: set/u);
  await assert.rejects(storeJudgeToken(stateDirectory, 'two words'), (error: Error) => !error.message.includes('two words'));

  await chmod(tokenFile, 0o644);
  assert.match((await judgeView(stateDirectory)).problem ?? '', /only you can read/u);
  assert.match((await cli('judge', 'on', '--yes')).text, /only you can read/u);
  let judgment: SearchJudgment | undefined;
  const sent: Sent[] = [];
  await searchMana({ stateDirectory, query: 'deploy', judge: await localJudge(stateDirectory, {}, stub(sent)), onJudgment: (held) => { judgment = held; } });
  assert.deepEqual([judgment?.status === 'unavailable' && judgment.reason, sent.length], ['no_token', 0]);
  await rm(tokenFile);
  await writeFile(join(root, 'elsewhere'), `${token}\n`, { mode: 0o600 });
  await symlink(join(root, 'elsewhere'), tokenFile);
  assert.equal((await judgeView(stateDirectory)).token, 'not set', 'a link is not followed');
  await cli('judge', 'forget');
  assert.deepEqual(await judgeView(stateDirectory), { on: false, token: 'not set', source: null });
  assert.equal((await readFile(join(root, 'elsewhere'), 'utf8')).trim(), token, 'only the link goes');
  assert.deepEqual(await judgeView(stateDirectory, { MANA_JUDGMENT_API_KEY: token }), { on: false, token: 'set', source: 'environment' });
});

test('An agent sees in each search whether it was judged, and the page switches it without the token.', async (t) => {
  const { stateDirectory, cli } = await store(t);
  const agent = /: (mana_memory_\S+)/u.exec((await cli('agent', 'add', 'codex')).text)?.[1] ?? '';
  const token = newToken();
  const real = globalThis.fetch;
  const sent: Sent[] = [];
  const judged = stub(sent);
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => (String(url).startsWith('http://127.0.0.1') ? real(url as string, init) : judged(url as string, init))) as typeof fetch;
  t.after(() => { globalThis.fetch = real; });
  const server = await startLocalHttpServer({ stateDirectory, port: 0 });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.port}`;
  let id = 0;
  const search = async () => {
    const response = await fetch(`${base}/mcp`, {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${agent}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: id += 1, method: 'tools/call', params: { name: 'mana_search', arguments: { query: 'deploy' } } }),
    });
    const raw = await response.text();
    const data = raw.trimStart().startsWith('{') ? raw : raw.split('\n').filter((line) => line.startsWith('data: ')).map((line) => line.slice(6)).at(-1) ?? '{}';
    return (JSON.parse(data) as { result: { content: { text: string }[] } }).result.content[0]?.text ?? '';
  };
  assert.doesNotMatch(await search(), /"judgment"/u);
  const ticket = new URL((await cli('settings')).text.split('\n')[0] ?? '').hash.slice(1);
  const page = async (path: string, session?: string, body?: object) => (await fetch(`${base}/settings/api/${path}`, {
    method: body === undefined ? 'GET' : 'POST', headers: session === undefined ? {} : { authorization: `Bearer ${session}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })).text();
  const { session } = JSON.parse(await page('session', undefined, { ticket })) as { session: string };
  assert.match(await page('judge/token', session, { token: 'too short' }), /not a valid token/u);
  assert.match(await page('judge/token', session, { token: 3 }), /Give a token/u);
  assert.match(await page('judge/token', 'a'.repeat(43), { token }), /Open a new link/u, 'no session, no change');
  assert.equal((await judgeView(stateDirectory)).token, 'not set');
  const on = await page('judge/token', session, { token });
  assert.deepEqual((JSON.parse(on) as { judge: object }).judge, { on: true, token: 'set', source: 'file' });
  assert.match(await search(), /"judgment":\s*\{\s*"status":\s*"judged"/u);
  assert.match((await cli('search', 'deploy')).text, /judged by TypeSafe jev-1\.13\.0 in \d+ ms: 2 results/u);
  const tested = await page('judge/test', session, {});
  assert.match(tested, /TypeSafe answers in/u);
  assert.doesNotMatch(sent.at(-1)?.body ?? '', /note\//u, 'the test holds no text of the store');
  const off = [await page('judge/off', session, {}), await page('judge/on', session, {}), await page('judge/forget', session, {})].join('');
  assert.deepEqual(await judgeView(stateDirectory), { on: false, token: 'not set', source: null });
  assert.equal([on, tested, off, await page('state', session)].join('').includes(token), false);
  const before = sent.length;
  assert.doesNotMatch(await search(), /"judgment"/u);
  assert.equal(sent.length, before);
});
