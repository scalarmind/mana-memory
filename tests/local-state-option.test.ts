import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { main, stateDirectoryOf } from '../src/cli.ts';

const DEFAULT_STORE = resolve(homedir(), '.mana-memory');

test('An empty MANA_STATE counts as unset and never selects the current folder (#1125).', () => {
  for (const value of ['', '   ']) {
    const chosen = stateDirectoryOf([], { MANA_STATE: value });
    assert.equal(chosen, DEFAULT_STORE);
    assert.notEqual(chosen, process.cwd());
  }
});

test('An empty --state is refused, and init creates nothing in the current folder.', async () => {
  const before = await readdir(process.cwd());
  const lines: string[] = [];
  const status = await main(['init', '--state', ''], {}, { log: (line) => lines.push(line), error: (line) => lines.push(line) });
  assert.notEqual(status, 0);
  assert.match(lines.join('\n'), /The --state option needs a folder\./u);
  assert.deepEqual(await readdir(process.cwd()), before);
});

test('A named --state or MANA_STATE still selects that folder, and --state wins.', () => {
  assert.equal(stateDirectoryOf(['--state', '/tmp/a'], {}), '/tmp/a');
  assert.equal(stateDirectoryOf([], { MANA_STATE: '/tmp/b' }), '/tmp/b');
  assert.equal(stateDirectoryOf(['--state', '/tmp/a'], { MANA_STATE: '/tmp/b' }), '/tmp/a');
  assert.equal(stateDirectoryOf([], {}), DEFAULT_STORE);
});
