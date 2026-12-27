import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const BENCH = fileURLToPath(new URL('../bench/search.mjs', import.meta.url));

test('The bench names the number of facts that its kept store holds.', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'mana-memory-bench-test-'));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const bench = (...args: string[]) => spawnSync(process.execPath, [BENCH, '--rounds', '1', ...args], { encoding: 'utf8', timeout: 120_000 });
  const kept = join(root, 'kept');
  await mkdir(kept);
  const first = bench('--store', kept, '--facts', '24');
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /^\| 24 \| Same words \|/mu);
  const other = bench('--store', kept, '--facts', '100');
  assert.equal(other.status, 1);
  assert.match(other.stderr, /holds 24 facts, not 100/u);
  assert.equal(other.stdout, '');
  const again = bench('--store', kept);
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /^\| 24 \| Same words \|/mu);
  assert.doesNotMatch(again.stderr, /facts written/u);
  // A run that stopped before its end left a store with an unknown number of facts.
  const cut = join(root, 'cut');
  await mkdir(join(cut, 'store'), { recursive: true });
  const refused = bench('--store', cut);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /not one that a bench finished/u);
});
