// The record format of the local edition (Mana Memory, phase P2): one
// JSON line for each keyed record, with its revision chain oldest first. An
// artifact id depends on the tenant, the writer and the time, so it does not
// travel; the SHA-256 of each statement does, and the import matches on it.
// This module is pure: the store reads and writes stay in the application.
import { higherLabel, isClassification, labelAllowsAudience } from '../authorization/labels.ts';
import type { Classification } from '../authorization/vocabulary.ts';
import { sha256Hex } from '../knowledge/artifact-identity.ts';
import { MEMORY_TYPES, type MemoryType } from './explicit.ts';

export const RECORD_FORMAT = 'mana-record-v1';

// Who reads one revision. Only the two audiences every store has travel: a
// team or another person's private revision is not exported. Each revision
// keeps its own audience, so a private first revision of a record that is
// shared later stays private, and the import names it, so a private revision
// never takes a wider key default.
export type PortableAudience = 'private' | 'tenant';

export type PortableRevision = {
  readonly contentSha256: string;
  readonly memoryType: MemoryType;
  readonly title: string;
  readonly text: string;
  readonly changeReason: string | null;
  readonly observedAt: string;
  readonly classification: Classification;
  readonly audience: PortableAudience;
  // False when the statement cites the blocks of a source artifact, which
  // another store does not hold.
  readonly interactionEvidence: boolean;
  readonly evidenceSha256: readonly string[];
};

export type PortableRecord = {
  readonly format: typeof RECORD_FORMAT;
  readonly memoryKey: string;
  readonly revisions: readonly PortableRevision[];
};

export function statementHash(text: string): string {
  return sha256Hex(text);
}

const hex64 = /^[0-9a-f]{64}$/u;

function refuse(line: number, what: string): never {
  throw new Error(`Record line ${line}: ${what}`);
}

// `floor` is the highest label of the earlier revisions: a correction keeps
// at least the label of the record it corrects, so the target stores that.
function parseRevision(value: unknown, index: number, line: number, floor: Classification | null): PortableRevision {
  if (typeof value !== 'object' || value === null) refuse(line, 'a revision is not an object.');
  const held = value as Record<string, unknown>;
  const { contentSha256, memoryType, title, text, changeReason, observedAt, classification, audience, interactionEvidence, evidenceSha256 } = held;
  if (typeof text !== 'string' || typeof title !== 'string') refuse(line, 'a revision has no text or title.');
  if (typeof contentSha256 !== 'string' || contentSha256 !== statementHash(text)) {
    refuse(line, 'a statement does not match its content hash.');
  }
  if (typeof memoryType !== 'string' || !MEMORY_TYPES.includes(memoryType as MemoryType)) refuse(line, 'the memory type is not valid.');
  // The first revision opens the record; each later one names its reason.
  if (index === 0 ? changeReason !== null : typeof changeReason !== 'string' || changeReason.trim() === '') {
    refuse(line, 'a change reason does not match its place in the chain.');
  }
  if (typeof observedAt !== 'string' || Number.isNaN(Date.parse(observedAt))) refuse(line, 'the observation time is not valid.');
  if (typeof classification !== 'string' || !isClassification(classification)) refuse(line, 'the classification is not valid.');
  if (audience !== 'private' && audience !== 'tenant') refuse(line, 'a revision audience is not valid.');
  // A restricted revision never reaches the tenant: the target refuses it,
  // so the file is refused before the first revision of the chain is written.
  if (!labelAllowsAudience(floor === null ? classification : higherLabel(floor, classification), audience, audience === 'tenant')) {
    refuse(line, 'a revision audience cannot hold its classification.');
  }
  if (typeof interactionEvidence !== 'boolean') refuse(line, 'the evidence kind is not valid.');
  if (!Array.isArray(evidenceSha256) || evidenceSha256.length === 0
    || evidenceSha256.some((hash) => typeof hash !== 'string' || !hex64.test(hash))) {
    refuse(line, 'the evidence hashes are not valid.');
  }
  return {
    contentSha256, memoryType: memoryType as MemoryType, title, text,
    changeReason: changeReason as string | null, observedAt, classification, audience,
    interactionEvidence, evidenceSha256: evidenceSha256 as string[],
  };
}

// The whole file or nothing: one line the store cannot trust refuses all.
export function parseRecordLines(content: string): readonly PortableRecord[] {
  const records: PortableRecord[] = [];
  const keys = new Set<string>();
  content.split('\n').forEach((raw, offset) => {
    const line = offset + 1;
    if (raw.trim() === '') return;
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      refuse(line, 'the line is not JSON.');
    }
    if (typeof value !== 'object' || value === null) refuse(line, 'the line is not an object.');
    const held = value as Record<string, unknown>;
    if (held.format !== RECORD_FORMAT) refuse(line, 'the record format is not known.');
    if (typeof held.memoryKey !== 'string' || held.memoryKey === '') refuse(line, 'the memory key is not valid.');
    if (keys.has(held.memoryKey)) refuse(line, 'the memory key repeats an earlier line.');
    if (!Array.isArray(held.revisions) || held.revisions.length === 0) refuse(line, 'the record has no revisions.');
    keys.add(held.memoryKey);
    const revisions: PortableRevision[] = [];
    let floor: Classification | null = null;
    for (const [index, revision] of held.revisions.entries()) {
      const parsed = parseRevision(revision, index, line, floor);
      floor = floor === null ? parsed.classification : higherLabel(floor, parsed.classification);
      revisions.push(parsed);
    }
    records.push({ format: RECORD_FORMAT, memoryKey: held.memoryKey, revisions });
  });
  return records;
}

export type ImportPlan =
  | { readonly kind: 'write'; readonly from: number }
  | { readonly kind: 'conflict' };

// What one record adds to a store that holds the chain `held` under the key:
// the statement hashes of its revisions, oldest first, and empty when the
// key is free. The store resumes only when its whole chain is the start of
// the exported chain, and then takes the revisions after it. Any other held
// chain is another history, and nothing is written. A statement can repeat
// in a chain, so a match on the current statement alone can skip revisions.
export function importPlan(revisions: readonly PortableRevision[], held: readonly string[]): ImportPlan {
  const start = held.length <= revisions.length
    && held.every((hash, index) => revisions[index]?.contentSha256 === hash);
  return start ? { kind: 'write', from: held.length } : { kind: 'conflict' };
}

// The statement slot of one imported revision. It names the key as well as
// the statement, so the same text under two keys never shares a slot.
export function importInteractionId(memoryKey: string, contentSha256: string): string {
  return `import:${sha256Hex(`${memoryKey}\n${contentSha256}`).slice(0, 48)}`;
}
