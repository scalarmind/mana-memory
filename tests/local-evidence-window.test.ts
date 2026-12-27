import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { LOCAL_PERSON, rememberInteractionMana, requesterForGrantMana, retrieveContextMana } from '../src/application.ts';
import { privateSegmentId } from '../src/authorization/access-segments.ts';
import { main } from '../src/cli.ts';
import { readAgents } from '../src/local/agents.ts';
import { createManaMcpToolService } from '../src/mcp/server.ts';

const HIDDEN = 'Osprey is the budget line for the harbour, and its schedule follows no crane, by the last inspection.';

test('An item past the third carries evidence, and leaves no trace for a requester that may not read it.', async (t) => {
  const stateDirectory = await mkdtemp(resolve(tmpdir(), 'mana-memory-window-'));
  t.after(() => rm(stateDirectory, { recursive: true, force: true }));
  const output = { log: () => undefined, error: () => undefined };
  assert.equal(await main(['init', '--state', stateDirectory], {}, output), 0);
  assert.equal(await main(['agent', 'add', 'codex', '--state', stateDirectory], {}, output), 0);
  const [agent] = await readAgents(stateDirectory);
  assert.ok(agent);
  const requester = await requesterForGrantMana({
    stateDirectory, grantId: agent.grantId, principalId: LOCAL_PERSON, actingAgent: agent.actingAgent,
  });
  assert.ok(requester);
  const store = (id: string, text: string, audience: 'tenant' | 'private') => rememberInteractionMana({
    stateDirectory, interactionId: id, memoryType: 'case', text, audience, requester,
  });
  for (const quay of ['north', 'south', 'east', 'west']) {
    await store(`quay-${quay}`, `Harbour crane inspection schedule: the harbour crane inspection schedule covers the ${quay} quay.`, 'tenant');
  }
  const hidden = await store('quay-hidden', HIDDEN, 'private');

  const query = 'harbour crane inspection schedule';
  const { pack } = await retrieveContextMana({ stateDirectory, query, requester });
  assert.deepEqual(pack.items.map((item) => item.evidence.length), [1, 1, 1, 1, 1]);
  assert.ok(pack.items.slice(3).some((item) => item.artifactId === hidden.artifactId && item.evidence[0]?.text === HIDDEN));

  // The same grant without the private segment.
  const narrow = { ...requester, authorizedScope: requester.authorizedScope.filter((scope) => scope !== privateSegmentId(LOCAL_PERSON)) };
  const refused = await retrieveContextMana({ stateDirectory, query, requester: narrow });
  assert.deepEqual(refused.pack.items.map((item) => item.evidence.length), [1, 1, 1, 1]);
  const text = JSON.stringify(refused, (_key, value: unknown) => typeof value === 'bigint' ? String(value) : value);
  assert.ok(!text.includes('Osprey') && !text.includes(hidden.artifactId));
});

test('The same text for other readers changes the readers, and says in which direction.', async (t) => {
  const stateDirectory = await mkdtemp(resolve(tmpdir(), 'mana-memory-audience-'));
  t.after(() => rm(stateDirectory, { recursive: true, force: true }));
  const output = { log: () => undefined, error: () => undefined };
  assert.equal(await main(['init', '--state', stateDirectory], {}, output), 0);
  const store = async (audience: 'tenant' | 'private') => {
    const { outcome, audienceChange, readers } = await rememberInteractionMana({
      stateDirectory, interactionId: 'quay', memoryType: 'case', memoryKey: 'note/quay', text: 'The north quay is closed.', audience,
    });
    return [outcome, audienceChange, readers];
  };
  assert.deepEqual(await store('private'), ['created', undefined, 'only you']);
  assert.deepEqual(await store('private'), ['existing', undefined, 'only you']);
  assert.deepEqual(await store('tenant'), ['corrected', 'widened', 'you, in each agent of this store']);
  assert.deepEqual(await store('private'), ['corrected', 'narrowed', 'only you']);
});

test('A list, a search and a read name no readers here, and changedSince holds the older records back.', async (t) => {
  const stateDirectory = await mkdtemp(resolve(tmpdir(), 'mana-memory-readers-'));
  t.after(() => rm(stateDirectory, { recursive: true, force: true }));
  const output = { log: () => undefined, error: () => undefined };
  assert.equal(await main(['init', '--state', stateDirectory], {}, output), 0);
  assert.equal(await main(['agent', 'add', 'codex', '--state', stateDirectory], {}, output), 0);
  const [agent] = await readAgents(stateDirectory);
  assert.ok(agent);
  const { artifactId } = await rememberInteractionMana({
    stateDirectory, interactionId: 'quay', memoryType: 'case', memoryKey: 'note/quay', text: 'The north quay is closed.', audience: 'tenant',
  });
  const service = createManaMcpToolService({ stateDirectory, grantId: agent.grantId, principalId: LOCAL_PERSON, actingAgent: agent.actingAgent });
  for (const answer of [await service.listMemories({ changedSince: '2026-01-01' }), await service.search({ query: 'north quay' }), await service.readMemory({ artifactId })]) {
    assert.match(JSON.stringify(answer), /note\/quay/u);
    assert.doesNotMatch(JSON.stringify(answer), /"readers"/u);
  }
  assert.deepEqual(await service.listMemories({ changedSince: '2999-01-01' }), { memories: [], limit: 20 });
});
