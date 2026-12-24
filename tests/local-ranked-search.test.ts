import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  dismissMemoryMana, grantLocalAgentMana, initializeMana, LOCAL_PERSON, rememberInteractionMana, requesterForGrantMana, revokeLocalAgentMana, searchMana,
} from '../src/application.ts';
import { questionWords, termQueries } from '../src/local/ranked-search.ts';

async function store(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mana-memory-ranked-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDirectory = join(root, 'store');
  await initializeMana(stateDirectory);
  const remember = async (memoryKey: string, title: string, text: string, extra: object = {}) => rememberInteractionMana({
    stateDirectory, interactionId: memoryKey.replaceAll('/', '-'), memoryType: 'case', memoryKey, title, text, audience: 'private', ...extra,
  });
  const keys = async (query: string, extra: object = {}) => (await searchMana({ stateDirectory, query, ...extra })).map((result) => result.memoryKey);
  return { stateDirectory, remember, keys };
}

test('A word finds its other forms, its translation and the key, and a rare word weighs more than common ones.', async (t) => {
  const { remember, keys } = await store(t);
  await remember('learning/friday-rule', 'Release rule', 'We never deployed on Friday again.');
  await remember('config/api/names', 'Naming', 'Field names use snake_case.');
  for (let index = 0; index < 6; index += 1) await remember(`note/meeting-${index}`, `Team meeting ${index}`, 'The team meeting is about the team report.');
  await remember('note/zanzibar', 'Travel', 'A long note about the trip of the group, its hotel, its budget and its many days, with one word: Zanzibar.');
  assert.deepEqual(await keys('deployment'), ['learning/friday-rule'], 'deployment finds deployed');
  assert.deepEqual(await keys('déploiement'), ['learning/friday-rule'], 'a French word finds an English memory');
  assert.deepEqual(await keys('friday-rule'), ['learning/friday-rule']);
  assert.equal((await keys('what is in config api names?'))[0], 'config/api/names', 'the words of the key count');
  assert.equal((await keys('team meeting report Zanzibar'))[0], 'note/zanzibar', 'the rare word decides');
  assert.deepEqual(await keys('unknownword'), []);
});

test('A search never matches, counts or returns a memory that the requester may not read.', async (t) => {
  const { stateDirectory, remember, keys } = await store(t);
  await remember('note/open', 'Payroll date', 'Payroll runs on the last day.');
  await remember('note/closed', 'Payroll keys', 'Payroll keys Marker-restricted.', { classification: 'restricted' });
  const dismissed = await remember('note/old', 'Payroll old', 'Payroll ran on day three.');
  await dismissMemoryMana({ stateDirectory, artifactId: dismissed.artifactId, reason: 'It is not true.' });
  assert.deepEqual((await keys('payroll')).sort(), ['note/closed', 'note/open'], 'a dismissed memory is not found');
  const { grantId } = await grantLocalAgentMana({ stateDirectory, actingAgent: 'agent:codex' });
  const requester = await requesterForGrantMana({ stateDirectory, grantId, principalId: LOCAL_PERSON, actingAgent: 'agent:codex' });
  assert.ok(requester);
  assert.deepEqual(await keys('payroll', { requester }), ['note/open'], 'an agent reads no restricted memory');
  assert.deepEqual(await keys('Marker-restricted', { requester }), []);
  await revokeLocalAgentMana({ stateDirectory, grantId });
  assert.deepEqual(await keys('payroll', { requester }), [], 'a revoked grant finds nothing');
});

test('No text of a question is an operator.', async (t) => {
  const { remember, keys } = await store(t);
  await remember('note/a', 'Water', 'Water boils.');
  for (const query of ["water & !boils", "water:* | 'x", "'; DROP TABLE canon.artifact; --", '((((', '\\', 'the of and', 'le la les', '🙂']) await keys(query);
  assert.deepEqual(await keys('water & !boils'), ['note/a']);
  await assert.rejects(keys('   '), /must not be empty/u);
  assert.deepEqual(questionWords('What is the name of the API?'), ['name', 'api']);
  assert.deepEqual(questionWords('who are you'), ['who', 'are', 'you'], 'a question of common words keeps them');
  assert.deepEqual(termQueries(['deployed'], new Map([['deployed', ['deploy', 'x:*|y']]])), ['deployed | deploy:*']);
});
