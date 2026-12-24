import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { main } from '../src/cli.ts';
import { tokenSha256 } from '../src/local/agents.ts';
import {
  installService, plistPath, serviceStatus, uninstallService, type LaunchctlResult, type ServiceHost,
} from '../src/local/service.ts';
import { startLocalHttpServer } from '../src/mcp/local-http.ts';

const HOME = '/fake/home';
const PLIST = plistPath(HOME);
const TARGET = 'gui/501/com.scalarmind.mana-memory';
const PRINTED = 'gui/501/com.scalarmind.mana-memory = {\n\tactive count = 1\n\tstate = running\n\tprogram = /opt/node\n\tpid = 4242\n\tendpoints = {\n\t\tpid = 7\n\t}\n}\n';

// A fake machine: files in a map, launchctl answers from a table, and every call recorded.
function fakeHost(files: Record<string, string> = {}, answers: Record<string, LaunchctlResult> = {}) {
  const store = new Map(Object.entries(files));
  const calls: string[][] = [];
  const missing = new Set<string>();
  const host: ServiceHost = {
    platform: 'darwin', home: HOME, uid: 501, node: '/opt/node', now: () => new Date('2026-12-20T10:00:00Z'),
    read: async (path) => store.get(path),
    exists: async (path) => !missing.has(path),
    write: async (path, text) => { store.set(path, text); },
    remove: async (path) => { store.delete(path); },
    launchctl: async (args) => {
      calls.push([...args]);
      return answers[args[0] as string] ?? { code: 0, stdout: '', stderr: '' };
    },
  };
  return { host, store, calls, missing };
}

// One command line on a store of its own and a fake machine.
async function machine(t: TestContext, environment: Record<string, string> = {}) {
  const stateDirectory = await mkdtemp(resolve(tmpdir(), 'mana-memory-service-'));
  t.after(() => rm(stateDirectory, { recursive: true, force: true }));
  const fake = fakeHost({}, { print: { code: 0, stdout: PRINTED, stderr: '' } });
  const run = async (...args: string[]) => {
    const lines: string[] = [];
    const out = { log: (line: string) => lines.push(line), error: (line: string) => lines.push(line) };
    const code = await main([...args, '--state', stateDirectory], environment, out, fake.host);
    return { code, text: lines.join('\n') };
  };
  assert.equal((await run('init')).code, 0);
  return { ...fake, stateDirectory, run };
}

const EDITS: readonly (readonly [string, string])[] = [
  ['<string>127.0.0.1</string>', '<string>0.0.0.0</string>'],
  ['<string>8765</string>', '<string>abc</string>'],
  ['<string>8765</string>', '<string>70000</string>'],
  ['    <string>--port</string>\n    <string>8765</string>\n', ''],
];

const PLAN = { cli: '/opt/mana/src/cli.ts', stateDirectory: '/fake/home/.mana & co', host: '127.0.0.1', port: 8765 };

test('Install writes a loopback launchd plist and starts it through launchctl.', async () => {
  const { host, store, calls } = fakeHost();
  const installed = await installService(host, PLAN);
  assert.equal(installed.url, 'http://127.0.0.1:8765/mcp');
  const text = store.get(PLIST) ?? '';
  assert.match(text, /<key>Label<\/key><string>com\.scalarmind\.mana-memory<\/string>/u);
  const args = [...text.matchAll(/^ {4}<string>(.*)<\/string>$/gmu)].map((match) => match[1]);
  assert.deepEqual(args, ['/opt/node', '/opt/mana/src/cli.ts', 'serve', '--state', '/fake/home/.mana &amp; co', '--host', '127.0.0.1', '--port', '8765']);
  for (const key of ['RunAtLoad', 'KeepAlive']) assert.match(text, new RegExp(`<key>${key}</key><true/>`, 'u'));
  assert.match(text, /<key>StandardErrorPath<\/key><string>\/fake\/home\/\.mana &amp; co\/serve\.log<\/string>/u);
  assert.match(text, /Written by mana service install at 2026-12-20T10:00:00\.000Z/u);
  assert.deepEqual(calls, [['bootout', TARGET], ['bootstrap', 'gui/501', PLIST], ['kickstart', TARGET]]);
  // A second install replaces its own file.
  await installService(host, { ...PLAN, port: 9000 });
  assert.match(store.get(PLIST) ?? '', /<string>9000<\/string>/u);
});

test('Install refuses a plist that it did not write, and a host that is not loopback.', async () => {
  const foreign = '<plist><dict><key>Label</key><string>com.scalarmind.mana-memory</string></dict></plist>';
  const taken = fakeHost({ [PLIST]: foreign });
  await assert.rejects(installService(taken.host, PLAN), /not written by mana service install/u);
  assert.equal(taken.store.get(PLIST), foreign);
  assert.deepEqual(taken.calls, []);
  for (const address of ['0.0.0.0', '192.168.1.10', '::']) {
    const empty = fakeHost();
    await assert.rejects(installService(empty.host, { ...PLAN, host: address }), /this machine only/u);
    assert.equal(empty.store.size, 0);
    assert.deepEqual(empty.calls, []);
  }
  const outside = fakeHost();
  await assert.rejects(installService({ ...outside.host, platform: 'linux' }, PLAN), /only macOS/u);
});

test('Uninstall stops and removes only its own plist.', async () => {
  const foreign = '<plist><dict><key>Label</key><string>com.scalarmind.mana-memory</string></dict></plist>';
  const taken = fakeHost({ [PLIST]: foreign });
  await assert.rejects(uninstallService(taken.host), /not written by mana service install/u);
  assert.equal(taken.store.get(PLIST), foreign);
  assert.deepEqual(taken.calls, []);

  const { host, store, calls } = fakeHost();
  assert.deepEqual(await uninstallService(host), { removed: false });
  await installService(host, PLAN);
  calls.length = 0;
  assert.deepEqual(await uninstallService(host), { removed: true });
  assert.equal(store.has(PLIST), false);
  assert.deepEqual(calls, [['bootout', TARGET]]);

  // A bootout that fails while the service stays loaded keeps the file.
  const stuck = fakeHost({}, { bootout: { code: 5, stdout: '', stderr: 'Input/output error' } });
  await installService({ ...stuck.host, launchctl: async () => ({ code: 0, stdout: '', stderr: '' }) }, PLAN);
  await assert.rejects(uninstallService(stuck.host), /bootout failed \(5\)/u);
  assert.ok(stuck.store.has(PLIST));
});

test('Status reads the state and pid of launchctl print and the port of the plist.', async () => {
  const { host } = fakeHost({}, { print: { code: 0, stdout: PRINTED, stderr: '' } });
  await installService(host, PLAN);
  const status = await serviceStatus(host);
  assert.deepEqual({ ...status, plan: status.plan?.port }, { installed: true, loaded: true, running: true, pid: 4242, plan: 8765 });
  const absent = fakeHost({}, { print: { code: 113, stdout: '', stderr: 'Could not find service' } });
  assert.deepEqual(await serviceStatus(absent.host), { installed: false, loaded: false, running: false });

  const lines: string[] = [];
  const code = await main(['service', 'status'], {}, { log: (line) => lines.push(line), error: (line) => lines.push(line) }, host);
  assert.equal(code, 0);
  assert.deepEqual(lines.slice(0, 5), ['installed: yes', 'loaded: yes', 'running: yes', 'pid: 4242', 'port: 8765']);
});

test('The command line refuses a service on a host that is not loopback.', async (t) => {
  const stateDirectory = await mkdtemp(resolve(tmpdir(), 'mana-memory-service-'));
  t.after(() => rm(stateDirectory, { recursive: true, force: true }));
  const { host, store, calls } = fakeHost();
  const lines: string[] = [];
  const out = { log: (line: string) => lines.push(line), error: (line: string) => lines.push(line) };
  assert.equal(await main(['init', '--state', stateDirectory], {}, out, host), 0);
  assert.equal(await main(['service', 'install', '--state', stateDirectory, '--host', '0.0.0.0'], {}, out, host), 1);
  assert.equal(await main(['service', 'install', '--state', stateDirectory], { MANA_HOST: '10.0.0.2' }, out, host), 1);
  assert.equal(store.size, 0);
  assert.deepEqual(calls, []);
});

test('With the service installed, agent add prints a working HTTP registration, shows the token once and stores only its hash.', async (t) => {
  const stateDirectory = await mkdtemp(resolve(tmpdir(), 'mana-memory-service-'));
  t.after(() => rm(stateDirectory, { recursive: true, force: true }));
  const { host } = fakeHost();
  const lines: string[] = [];
  const cli = async (...args: string[]) => {
    lines.length = 0;
    return main([...args, '--state', stateDirectory], {}, { log: (line) => lines.push(line), error: (line) => lines.push(line) }, host);
  };
  assert.equal(await cli('init'), 0);
  const server = await startLocalHttpServer({ stateDirectory, port: 0 });
  t.after(() => server.close());
  assert.equal(await cli('service', 'install', '--port', String(server.port)), 0, lines.join('\n'));

  // The server owns the store, so the agent is added over the admin socket.
  assert.equal(await cli('agent', 'add', 'claude-code'), 0, lines.join('\n'));
  const text = lines.join('\n');
  const token = /^ {2}export MANA_TOKEN_CLAUDE_CODE=(mana_memory_[A-Za-z0-9_-]+)$/mu.exec(text)?.[1];
  assert.ok(token, text);
  assert.equal(text.split(token).length, 2, 'the token appears once');
  assert.doesNotMatch(text, / mcp --agent /u, 'no stdio command');
  const command = /claude mcp add --scope user --transport http mana (\S+) --header "Authorization: Bearer \$\{MANA_TOKEN_CLAUDE_CODE\}"/u.exec(text);
  assert.ok(command, text);
  assert.match(text, new RegExp(`codex mcp add mana --url ${command[1]} --bearer-token-env-var MANA_TOKEN_CLAUDE_CODE`, 'u'));
  assert.match(text, /bearer_token_env_var = "MANA_TOKEN_CLAUDE_CODE"/u);

  // The command, with the variable set, reaches the server and lists the tools.
  const response = await fetch(command[1] as string, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  });
  assert.equal(response.status, 200);
  const agents = await readFile(resolve(stateDirectory, 'agents.json'), 'utf8');
  assert.ok(agents.includes(tokenSha256(token)));
  assert.equal(agents.includes(token), false);

  // Another store than the service's keeps the stdio form.
  const other = await mkdtemp(resolve(tmpdir(), 'mana-memory-service-'));
  t.after(() => rm(other, { recursive: true, force: true }));
  assert.equal(await main(['init', '--state', other], {}, { log: () => undefined, error: () => undefined }, host), 0);
  lines.length = 0;
  assert.equal(await main(['agent', 'add', 'codex', '--state', other], {}, { log: (line) => lines.push(line), error: (line) => lines.push(line) }, host), 0);
  assert.match(lines.join('\n'), /Token \(shown once\): mana_memory_/u);
  assert.match(lines.join('\n'), / mcp --agent codex /u);
});

test('Agent add refuses a name whose token variable another agent already uses.', async (t) => {
  const stateDirectory = await mkdtemp(resolve(tmpdir(), 'mana-memory-service-'));
  t.after(() => rm(stateDirectory, { recursive: true, force: true }));
  const { host } = fakeHost();
  const lines: string[] = [];
  const cli = (...args: string[]) => main([...args, '--state', stateDirectory], {}, { log: (line) => lines.push(line), error: (line) => lines.push(line) }, host);
  assert.equal(await cli('init'), 0);
  assert.equal(await cli('agent', 'add', 'claude-code'), 0);
  for (const name of ['claude_code', 'claude.code']) {
    lines.length = 0;
    assert.equal(await cli('agent', 'add', name), 1);
    assert.match(lines.join('\n'), /claude-code already uses the token variable MANA_TOKEN_CLAUDE_CODE/u);
  }
  const agents = JSON.parse(await readFile(resolve(stateDirectory, 'agents.json'), 'utf8')) as { agents: { name: string }[] };
  assert.deepEqual(agents.agents.map((agent) => agent.name), ['claude-code']);
});

test('A service plist whose host was changed to a non-loopback address prints no URL and adds no agent.', async (t) => {
  const stateDirectory = await mkdtemp(resolve(tmpdir(), 'mana-memory-service-'));
  t.after(() => rm(stateDirectory, { recursive: true, force: true }));
  const { host, store } = fakeHost();
  const lines: string[] = [];
  const cli = (...args: string[]) => main([...args, '--state', stateDirectory], {}, { log: (line) => lines.push(line), error: (line) => lines.push(line) }, host);
  assert.equal(await cli('init'), 0);
  assert.equal(await cli('service', 'install'), 0);
  store.set(PLIST, (store.get(PLIST) ?? '').replace('<string>127.0.0.1</string>', '<string>0.0.0.0</string>'));
  lines.length = 0;
  assert.equal(await cli('agent', 'add', 'codex'), 1);
  assert.match(lines.join('\n'), /this machine only/u);
  assert.doesNotMatch(lines.join('\n'), /0\.0\.0\.0:|mana_memory_/u);
  await assert.rejects(readFile(resolve(stateDirectory, 'agents.json'), 'utf8'), { code: 'ENOENT' });
});

test('A bad port fails before the store changes, so the corrected command adds the agent and shows its token.', async (t) => {
  for (const environment of [{}, { MANA_PORT: 'abc' }]) {
    const { run, stateDirectory } = await machine(t, environment);
    const bad = 'MANA_PORT' in environment ? [] : ['--port', 'invalid'];
    const refused = await run('agent', 'add', 'codex', '--transport', 'http', ...bad);
    assert.equal(refused.code, 1);
    assert.equal(refused.text, 'The port must be a number from 1 to 65535.');
    await assert.rejects(readFile(resolve(stateDirectory, 'agents.json'), 'utf8'), { code: 'ENOENT' });
    assert.equal((await run('agent', 'list')).text, '');
    const corrected = await run('agent', 'add', 'codex', '--transport', 'http', '--port', '9000');
    assert.equal(corrected.code, 0, corrected.text);
    assert.match(corrected.text, /export MANA_TOKEN_CODEX=mana_memory_/u);
    assert.match(corrected.text, /http:\/\/127\.0\.0\.1:9000\/mcp/u);
  }
});

test('Uninstall removes a plist that a person edited, and install writes it again.', async () => {
  for (const [from, to] of EDITS) {
    const { host, store, calls } = fakeHost();
    await installService(host, PLAN);
    const edited = (store.get(PLIST) ?? '').replace(from, to);
    assert.notEqual(edited, store.get(PLIST));
    store.set(PLIST, edited);
    calls.length = 0;
    assert.deepEqual(await uninstallService(host), { removed: true }, to);
    assert.deepEqual(calls, [['bootout', TARGET]]);
    assert.equal(store.has(PLIST), false);
    store.set(PLIST, edited);
    await installService(host, PLAN);
    assert.match(store.get(PLIST) ?? '', /<string>127\.0\.0\.1<\/string>\n    <string>--port<\/string>\n    <string>8765<\/string>/u);
  }
  // plutil drops the comment and indents with tabs.
  const { host, store } = fakeHost();
  await installService(host, PLAN);
  store.set(PLIST, (store.get(PLIST) ?? '').replace(/^<!--.*\n/mu, '').replaceAll(/^ +/gmu, '\t').replace('</key><string>', '</key>\n\t<string>').replace('127.0.0.1', '0.0.0.0'));
  assert.deepEqual(await uninstallService(host), { removed: true });
});

test('Status names an edited value and the command that repairs it, and never reads a bad port as NaN.', async (t) => {
  for (const [from, to] of EDITS) {
    const { run, store, stateDirectory } = await machine(t);
    assert.equal((await run('service', 'install')).code, 0);
    store.set(PLIST, (store.get(PLIST) ?? '').replace(from, to));
    const { code, text } = await run('service', 'status');
    assert.equal(code, 1);
    assert.match(text, /^running: yes$/mu);
    assert.match(text, /^problem: .* was edited\. /mu);
    assert.match(text, new RegExp(`^repair: node \\S+/src/cli\\.ts service install --state ${stateDirectory}`, 'mu'));
    assert.doesNotMatch(text, /NaN|^url:|--host 0\.0\.0\.0|--port (?:abc|70000)/mu);
    const added = await run('agent', 'add', 'codex');
    assert.equal(added.code, 1);
    assert.doesNotMatch(added.text, /NaN|mana_memory_/u);
    assert.equal((await run('agent', 'list')).text, '');
  }
});

test('Status says that the Node.js of the service is gone, and its repair command keeps the store and the port.', async (t) => {
  const { run, host, store, missing, stateDirectory } = await machine(t);
  assert.equal((await run('service', 'install', '--port', '9000')).code, 0);
  assert.doesNotMatch((await run('service', 'status')).text, /problem|repair/u);
  missing.add('/opt/node');
  const { code, text } = await run('service', 'status');
  assert.equal(code, 1);
  assert.match(text, /^problem: The service starts with Node\.js at \/opt\/node, which is no longer there\./mu);
  const repair = /^repair: node \S+ (.*)$/mu.exec(text)?.[1]?.split(' ') ?? [];
  assert.deepEqual(repair, ['service', 'install', '--state', stateDirectory, '--host', '127.0.0.1', '--port', '9000']);
  // The printed command, run by the new Node.js, repairs the service.
  const upgraded = { ...host, node: '/opt/node-next' };
  const quiet = { log: () => undefined, error: () => undefined };
  assert.equal(await main(repair, {}, quiet, upgraded), 0);
  assert.match(store.get(PLIST) ?? '', /<string>\/opt\/node-next<\/string>/u);
  assert.equal(await main(['service', 'status'], {}, quiet, upgraded), 0);
});
