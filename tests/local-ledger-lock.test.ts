import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { rememberInteractionMana } from '../src/application.ts';
import { main } from '../src/cli.ts';
import { toolFailureMessage } from '../src/mcp/server.ts';
import { createDatabaseRuntime, openDatabase } from '../src/storage/database.ts';
import { verifyLedgerAfterWrite } from '../src/storage/ledger-check.ts';
import { appendEvent } from '../src/storage/repository.ts';
import { assertPrivateStateDirectory } from '../src/storage/state-directory.ts';

async function folder(t: { after: (fn: () => Promise<void>) => void }): Promise<string> {
  const stateDirectory = await mkdtemp(resolve(tmpdir(), 'mana-memory-ledger-'));
  t.after(() => rm(stateDirectory, { recursive: true, force: true }));
  return stateDirectory;
}

async function cli(args: readonly string[]) {
  const lines: string[] = [];
  const status = await main(args, {}, { log: (line) => lines.push(line), error: (line) => lines.push(line) });
  return { status, text: lines.join('\n') };
}

async function withStore<T>(state: string, action: (database: Awaited<ReturnType<typeof openDatabase>>) => Promise<T>): Promise<T> {
  const paths = await assertPrivateStateDirectory(state);
  const database = await openDatabase(paths.database, paths.tenant);
  try {
    return await action(database);
  } finally {
    await database.close();
  }
}

// Ledger events in one transaction, much faster than one memory each.
async function appendEvents(state: string, count: number): Promise<string> {
  return withStore(state, (database) => database.transaction(async (transaction) => {
    let seq = '';
    for (let index = 0; index < count; index += 1) {
      const now = new Date().toISOString();
      seq = (await appendEvent(transaction, {
        type: 'source_connected', payload: { connection_id: `c-${seq}-${index}`, source_type: 'x', native_user_id: String(index) },
        recordedAt: now, validFrom: now, actorPrincipal: 'person:local', actorAgent: null, policyEpoch: 1n,
      })).sequence.toString();
    }
    return seq;
  }));
}

// A change that a party with the store's files can make, past the append-only triggers.
async function tamper(state: string, seq: string): Promise<void> {
  await withStore(state, async (database) => {
    await database.exec('ALTER TABLE canon.event DISABLE TRIGGER USER');
    await database.query(`UPDATE canon.event SET payload = payload || '{"tampered": true}'::jsonb WHERE seq = $1`, [seq]);
  });
}

let written = 0;
async function remember(state: string): Promise<number> {
  written += 1;
  const started = performance.now();
  await rememberInteractionMana({
    stateDirectory: state, memoryType: 'case', memoryKey: `learning/n${written}`, text: `Statement ${written}.`,
    interactionId: `test-${written}`,
  });
  return performance.now() - started;
}

async function medianWrite(state: string): Promise<number> {
  const times = [await remember(state), await remember(state), await remember(state)];
  return times.sort((a, b) => a - b)[1]!;
}

// One process that holds the store, as the MCP server does: it walks the
// whole ledger once, and each later write walks the events after its
// in-memory checkpoint.
test('A running process walks the ledger after its checkpoint; a new one and verify walk every event.', async (t) => {
  const state = await folder(t);
  assert.equal((await cli(['init', '--state', state])).status, 0);
  const paths = await assertPrivateStateDirectory(state);
  const runtime = await createDatabaseRuntime(paths.database, paths.tenant);
  let early = '';
  try {
    await runtime.run(async () => {
      early = await appendEvents(state, 1_000);
      await remember(state);
      const at1k = await medianWrite(state);
      await appendEvents(state, 4_000);
      await remember(state);
      const at5k = await medianWrite(state);
      t.diagnostic(`write p50 at 1k events ${at1k.toFixed(0)} ms, at 5k events ${at5k.toFixed(0)} ms`);
      assert.ok(at5k < at1k * 1.5 + 25, `a write at 5k events (${at5k} ms) stays near one at 1k (${at1k} ms)`);

      await tamper(state, early);
      assert.equal(await withStore(state, verifyLedgerAfterWrite), true, 'an event before the checkpoint is not walked again');
      const late = await appendEvents(state, 1);
      await tamper(state, late);
      assert.equal(await withStore(state, verifyLedgerAfterWrite), false, 'an event after the checkpoint is walked on write');
    });
  } finally {
    await runtime.close();
  }
  assert.equal(await withStore(state, verifyLedgerAfterWrite), false, 'a new process walks the whole ledger first');
  const verified = await cli(['verify', '--state', state]);
  assert.equal(verified.status, 1);
  assert.match(verified.text, new RegExp(`broken at event ${early} `, 'u'));
});

test('A store that another session holds open names that session at the CLI and over MCP.', async (t) => {
  const state = await folder(t);
  assert.equal((await cli(['init', '--state', state])).status, 0);
  const paths = await assertPrivateStateDirectory(state);
  const runtime = await createDatabaseRuntime(paths.database, paths.tenant);
  try {
    const expected = `The Mana Memory store is open in another session (pid ${process.pid}). Close it or use the running session. If it makes a backup, wait until it ends.`;
    const searched = await cli(['search', 'anything', '--state', state]);
    assert.equal(searched.status, 1);
    assert.equal(searched.text, expected);
    const refusal = await openDatabase(paths.database, paths.tenant).then(() => null, (error: unknown) => error);
    assert.equal(toolFailureMessage('mana_search', refusal), `mana_search failed: ${expected}`);
  } finally {
    await runtime.close();
  }
  assert.equal((await cli(['search', 'anything', '--state', state])).status, 0, 'the store opens once the session closes');
});
