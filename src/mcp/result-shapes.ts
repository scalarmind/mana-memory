import { z } from 'zod/v4';
import { ANSWER_STATUSES } from '../answer/generate.ts';

// Move 213: the result shapes of the six read tools, which tools/list
// declares. ChatGPT shows "Output schema recommended" on a tool with none.
//
// Every object level is loose. A closed object advertises
// additionalProperties false. The SDK's own check accepts an extra field, but
// a validating client refuses it, and a hosted search row carries ranking and
// interest fields that SearchResult does not name. A field is required only
// when every path of the tool returns it and a caller acts on it. An optional
// field names what a caller may read. sourceUrl of a search row is empty for a
// memory (short-results.ts) and stays required: a client can hold this list for
// days, and one that checks refuses a row that misses a field of its list.
// Every other field passes unchanged, and
// the structured content and its JSON text stay as the tool built them.

const evidenceBlock = z.looseObject({ blockId: z.string(), text: z.string() });

export const READ_TOOL_RESULTS = {
  mana_search: z.looseObject({
    results: z.array(z.looseObject({
      artifactId: z.string(), title: z.string(), excerpt: z.string(), sourceUrl: z.string(),
      memoryKey: z.string().optional(), capturedAt: z.string().optional(),
    })),
    judgment: z.looseObject({ status: z.string() }).optional(),
  }),
  mana_answer: z.looseObject({
    status: z.enum(ANSWER_STATUSES),
    answer: z.string(),
    citations: z.array(z.looseObject({
      blockId: z.string(), artifactId: z.string(), sourceUrl: z.string(), claim: z.string(),
    })),
    traceId: z.string(),
    // The authorized blocks, when the model could not be reached or every
    // block was withheld from it; null otherwise.
    evidence: z.array(z.looseObject({ blockId: z.string(), artifactId: z.string(), text: z.string() })).nullable().optional(),
    // How many authorized blocks were labelled above the egress ceiling and
    // not sent to the answer model (issue #144). Absent when none were.
    evidenceWithheld: z.number().int().positive().optional(),
  }),
  // A memory state is a string, not the MEMORY_STATES enum: the database
  // still admits two retired states (Move 175), and an old row must read.
  mana_memory_list: z.looseObject({
    memories: z.array(z.looseObject({
      artifactId: z.string(), memoryKey: z.string().nullable(), title: z.string(),
      preview: z.string(), state: z.string(),
    })),
    next: z.string().optional(),
  }),
  mana_memory_read: z.looseObject({
    artifactId: z.string(), memoryKey: z.string().nullable(), title: z.string(),
    text: z.string(), state: z.string(),
    // Either the text of the block, or inMemoryText: it stands in `text` above.
    evidence: z.array(z.looseObject({ blockId: z.string(), text: z.string().optional(), inMemoryText: z.boolean().optional() })),
  }),
  mana_standing_instructions: z.looseObject({
    text: z.string(),
    included: z.array(z.looseObject({ memoryKey: z.string(), artifactId: z.string() })),
    omitted: z.array(z.string()),
  }),
  mana_provenance: z.looseObject({
    artifactId: z.string(), documentId: z.string(), blocks: z.array(evidenceBlock),
    provenance: z.array(z.looseObject({ fromId: z.string(), toId: z.string(), edgeType: z.string() })),
  }),
} as const;

export type ReadToolName = keyof typeof READ_TOOL_RESULTS;

const RECORD_ID = /^art_[0-9a-f]{64}$/u;

// The records that an answer hands over, for the read log: each object with
// its own artifactId. An id under another name (a source, a prior version) is
// a name and no text.
export function handedRecords(value: unknown, held: Set<string> = new Set()): ReadonlySet<string> {
  if (Array.isArray(value)) for (const one of value) handedRecords(one, held);
  else if (typeof value === 'object' && value !== null) {
    for (const [name, one] of Object.entries(value)) {
      if (name === 'artifactId' && typeof one === 'string') { if (RECORD_ID.test(one)) held.add(one); } else if (typeof one === 'object') handedRecords(one, held);
    }
  }
  return held;
}
