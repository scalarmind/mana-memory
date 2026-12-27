import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  dismissMemoryMana, getArtifactMana, grantLocalAgentMana, initializeMana, LOCAL_PERSON, rememberEvidenceMana, rememberInteractionMana, requesterForGrantMana,
} from '../src/application.ts';
import { NO_READER_MESSAGE } from '../src/memory/explicit.ts';

// The one person of the edition is its admin, and each agent that they add
// holds the admin action. So both store a setting. Only the person cites another
// memory: such a record has no readers, and the person reads everything.
test('The person and an added agent store a setting, and the person also one that is bound to a memory.', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mana-memory-standing-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDirectory = join(root, 'store');
  await initializeMana(stateDirectory);
  const { grantId } = await grantLocalAgentMana({ stateDirectory, actingAgent: 'agent:codex' });
  const requester = await requesterForGrantMana({ stateDirectory, grantId, principalId: LOCAL_PERSON, actingAgent: 'agent:codex' });
  assert.ok(requester);
  const note = await rememberInteractionMana({
    stateDirectory, requester, interactionId: 'note-1', memoryType: 'case', memoryKey: 'note/names', text: 'Field names use snake_case.',
  });
  const source = await getArtifactMana({ stateDirectory, requester, artifactId: note.artifactId, level: 4 });
  const evidenceBlockIds = (source?.evidence?.blocks ?? []).map((block) => block.blockId);
  assert.ok(evidenceBlockIds.length > 0);
  const bound = {
    stateDirectory, memoryType: 'preference' as const, text: 'Field names use snake_case.', memoryKey: 'config/api/names',
    sourceArtifactId: note.artifactId, evidenceBlockIds,
  };
  await assert.rejects(rememberEvidenceMana({ ...bound, requester }), { message: NO_READER_MESSAGE });
  assert.equal((await rememberEvidenceMana(bound)).state, 'active');
  const setting = (text: string, extra: object = {}) => rememberInteractionMana({
    stateDirectory, requester, interactionId: 'setting-1', memoryType: 'preference', memoryKey: 'config/api/dates', text, ...extra,
  });
  await setting('Dates use UTC.');
  const corrected = await setting('Dates use UTC and ISO 8601.', { changeReason: 'New rule.' });
  assert.equal(corrected.outcome, 'corrected');
  assert.deepEqual(await dismissMemoryMana({ stateDirectory, requester, artifactId: corrected.artifactId, reason: 'Done.' }), { dismissed: true });
});
