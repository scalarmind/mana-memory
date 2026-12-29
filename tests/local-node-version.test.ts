import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { main } from '../src/cli.ts';
import { nodeFault } from '../src/local/node-version.ts';

test('A Node.js with the fault in JSON.parse is named, and each repaired or older line is not.', () => {
  for (const version of ['26.0.0', '26.9.4', '26.14.0', '26.15.0']) assert.match(nodeFault(version) ?? '', /CVE-2026-143945/u, version);
  for (const version of ['26.15.1', '26.15.2', '26.16.0', '27.0.0', '24.24.0', '22.23.4']) assert.equal(nodeFault(version), undefined, version);
  for (const version of ['27.0.0-alpha.0.3.0', '26.15.0-rc.1', '26.15.1-rc.1', '27.0.0-nightly20261201']) assert.match(nodeFault(version) ?? '', /test version/u, version);
  assert.match(nodeFault('new') ?? '', /unknown/u);
});

test('Mana Memory starts nothing and writes nothing on such a Node.js.', async () => {
  const state = await mkdtemp(join(tmpdir(), 'mana-node-'));
  for (const command of [['init'], ['serve'], ['memory', 'list']]) {
    const lines: string[] = [];
    const push = (line: string) => void lines.push(line);
    assert.equal(await main([...command, '--state', state], {}, { log: push, error: push }, undefined, '26.15.0'), 1);
    assert.deepEqual(lines, [nodeFault('26.15.0')]);
  }
  assert.deepEqual(await readdir(state), []);
});

test('The package and the guide ask for the version that the code asks for.', async () => {
  const read = (path: string) => readFile(resolve(import.meta.dirname, '..', path), 'utf8');
  assert.equal((JSON.parse(await read('package.json')) as { engines: { node: string } }).engines.node, '>=26.15.1');
  for (const path of ['README.md', 'docs/install.md']) assert.match(await read(path), /Node\.js 26\.15\.1/u, path);
});
