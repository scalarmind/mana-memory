import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { main } from '../src/cli.ts';
import { SettingsSessions } from '../src/local/settings-sessions.ts';
import { startLocalHttpServer } from '../src/mcp/local-http.ts';

async function served(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mana-memory-settings-')));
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
  const token = /: (mana_memory_\S+)/u.exec((await cli('agent', 'add', 'codex')).text)?.[1] ?? '';
  const refused = await cli('settings');
  assert.equal(refused.status, 1);
  assert.match(refused.text, /needs the running server/u);
  const server = await startLocalHttpServer({ stateDirectory, port: 0 });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.port}`;
  const call = async (path: string, body?: object, headers: Record<string, string> = {}) => {
    const response = await fetch(`${base}/settings/api/${path}`, {
      method: body === undefined ? 'GET' : 'POST', headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  const open = async () => {
    const url = new URL((await cli('settings')).text.split('\n')[0] ?? '');
    assert.equal(url.origin, base);
    const ticket = url.hash.slice(1);
    const answer = await call('session', { ticket });
    return { ticket, headers: { authorization: `Bearer ${String(answer.body['session'])}` } };
  };
  return { root, stateDirectory, cli, call, open, base, token };
}

test('The settings page holds no data, loads nothing from elsewhere, and runs only its own script.', async (t) => {
  const { base } = await served(t);
  const page = await fetch(`${base}/settings`);
  const html = await page.text();
  const policy = page.headers.get('content-security-policy') ?? '';
  assert.match(policy, /default-src 'none'.*connect-src 'self'.*frame-ancestors 'none'/u);
  for (const tag of ['script', 'style']) {
    const text = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'u').exec(html)?.[1] ?? '';
    assert.ok(policy.includes(`sha256-${createHash('sha256').update(text).digest('base64')}`), tag);
  }
  assert.doesNotMatch(html, /https?:|innerHTML|document\.cookie/u);
  assert.equal(page.headers.get('set-cookie'), null);
  assert.equal(page.headers.get('cache-control'), 'no-store');
});

test('Only the link of the command line opens the settings, one time, and no agent token does.', async (t) => {
  const { call, open, base, token } = await served(t);
  const requests: [string, object | undefined][] = [['state', undefined], ['export/now', {}], ['export/off', {}], ['export/folder', { folder: '/x' }]];
  for (const headers of [{}, { authorization: `Bearer ${token}` }, { authorization: `Bearer ${'a'.repeat(43)}` }] as Record<string, string>[]) {
    for (const [path, body] of requests) assert.equal((await call(path, body, headers)).status, 401, path);
  }
  const { ticket, headers } = await open();
  assert.equal((await call('state', undefined, headers)).status, 200);
  assert.equal((await call('session', { ticket })).status, 401, 'a used link opens nothing');
  assert.equal((await call('session', { ticket: 'x' })).status, 401);
  assert.equal((await call('state', undefined, { authorization: `Bearer ${ticket}` })).status, 401, 'a ticket is no session');
  assert.equal((await call('nothing', undefined, headers)).status, 404);
  // A page of another site or of another local port is refused before the session.
  for (const origin of ['https://example.org', 'http://127.0.0.1:1', 'null']) {
    assert.equal((await call('state', undefined, { ...headers, origin })).status, 403, origin);
  }
  assert.equal((await call('state', undefined, { ...headers, origin: base })).status, 200);
});

test('The page sets the folder, exports, and turns the export off as the command line does.', async (t) => {
  const { root, cli, call, open } = await served(t);
  const { headers } = await open();
  await cli('remember', '--key', 'note/page', '--text', 'Seen on the page.');
  const held = (answer: Awaited<ReturnType<typeof call>>) => answer.body['export'] as { folder: string | null; inContainer: boolean; status: { memories: number } | null };
  assert.deepEqual(held(await call('state', undefined, headers)), { inContainer: false, folder: null, status: null });
  const bad = await call('export/folder', { folder: 'relative' }, headers);
  assert.equal(bad.status, 400);
  assert.match(String(bad.body['error']), /absolute path/u);
  assert.equal((await call('export/folder', { folder: 3 }, headers)).status, 400);
  const set = held(await call('export/folder', { folder: root }, headers));
  assert.equal(set.status?.memories, 1);
  assert.deepEqual(await readdir(join(root, 'Mana Memory/note')), ['page.md']);
  assert.equal(held(await call('export/now', {}, headers)).folder, join(root, 'Mana Memory'));
  assert.match((await cli('export', 'status')).text, /memories: 1/u);
  assert.equal(held(await call('export/off', {}, headers)).folder, null);
});

test('A ticket ends after 5 minutes and a session after 12 hours.', () => {
  let now = 0;
  const sessions = new SettingsSessions(() => now);
  const late = sessions.issueTicket();
  now = 5 * 60_000;
  assert.equal(sessions.redeem(late), null);
  const session = sessions.redeem(sessions.issueTicket()) ?? '';
  assert.equal(sessions.holds(session), true);
  now += 12 * 60 * 60_000;
  assert.equal(sessions.holds(session), false);
  assert.equal(sessions.holds(undefined), false);
});
