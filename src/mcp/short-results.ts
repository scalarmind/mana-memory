// What an agent needs to act, to cite and to correct, and no more. Measured on
// 27 December 2026: 83 percent of a search answer was ids, provenance and
// ranking numbers, and with 1,000 records in the store an agent paid 3.2 times
// what a plain vector store cost for the same work.
//
// A reading tool gives this short form unless the call says detail "full".
// The service builds the whole answer first, and the read log takes its
// records from that one, so nothing here changes what is logged or allowed.
// Every record stays: a form drops fields, never a row.
//
// What stays in the short form for a rule: who can read a record, a label
// other than internal, a state other than active, the end of its validity, a
// check that is not whole, the writer of a record, and the counts of a
// judged evidence block.

import { otherPerson } from './writer-note.ts';

type Row = Readonly<Record<string, unknown>>;

const object = (value: unknown): Row => (typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Row : {});
const rows = (value: unknown): readonly Row[] => (Array.isArray(value) ? value.map(object) : []);

// The named fields that hold something: null, an absent field and an empty
// list say nothing.
function held(row: Row, names: readonly string[]): Row {
  return Object.fromEntries(names.flatMap((name) => {
    const value = row[name];
    return value === undefined || value === null || (Array.isArray(value) && value.length === 0) ? [] : [[name, value]];
  }));
}

const day = (value: unknown): unknown => (typeof value === 'string' ? value.replace(/T.*$/su, '') : value);
const dayOf = (row: Row, name: string): Row => (typeof row[name] === 'string' ? { [name]: day(row[name]) } : {});

// A label says something only when it is not the default.
const label = (row: Row): Row => (row['classification'] === 'internal' ? {} : held(row, ['classification']));

// The address inside Mana of a record that is its own source. The id and the
// key name it already. The field stays, empty: until the lists of 27 December
// 2026 are gone from every client, one that checks the older shape refuses a
// row without it.
const address = (url: unknown): unknown => (typeof url === 'string' && url.startsWith('akh://memories/') ? '' : url);

// The person who wrote a memory, when it is not the person who asks: a name
// inside the text is no proof of its writer (writer-note.ts).
function otherWriter(hit: Row, principalId: string): Row {
  const writer = otherPerson(object(hit['source'])['nativeUserId'] ?? hit['creatorPrincipal'], principalId);
  return writer === null ? {} : { creatorPrincipal: writer };
}

function shortHit(hit: Row, principalId: string): Row {
  const memory = object(hit['memory']);
  return {
    ...held(hit, ['readers', 'title', 'excerpt', 'memoryKey', 'artifactId', 'kind']),
    ...otherWriter(hit, principalId),
    ...dayOf(hit, 'capturedAt'),
    // A record can be true from another day than the day it was stored.
    ...(day(memory['validFrom']) === day(hit['capturedAt']) ? {} : dayOf(memory, 'validFrom')),
    ...dayOf(memory, 'validUntil'),
    ...label(hit),
    ...held(hit, ['family']),
    sourceUrl: address(hit['sourceUrl']),
  };
}

export function shortSearch(answer: unknown, principalId: string): Row {
  const all = object(answer);
  const judgment = object(all['judgment']);
  return {
    ...held(all, ['readers', 'notice']),
    results: rows(all['results']).map((hit) => shortHit(hit, principalId)),
    // Whether a judge read these texts and ordered them, or why it did not.
    ...(judgment['status'] === undefined ? {} : { judgment: held(judgment, ['status', 'reason']) }),
  };
}

export function shortList(answer: unknown): Row {
  const all = object(answer);
  return {
    ...held(all, ['readers']),
    memories: rows(all['memories']).map((row) => ({
      ...held(row, ['readers', 'artifactId']),
      memoryKey: row['memoryKey'] ?? null,
      // An agent acts on a setting only when it knows who wrote it.
      ...held(row, ['memoryType', 'title', 'preview', 'state', 'creatorPrincipal']),
      ...dayOf(row, 'observedAt'),
      ...(day(row['validFrom']) === day(row['observedAt']) ? {} : dayOf(row, 'validFrom')),
      ...dayOf(row, 'validUntil'),
    })),
    ...held(all, ['next']),
  };
}

// One record is read whole, with its evidence, its origin and its history. What
// leaves is said twice: the preview is the start of the text, and each cited
// block names its own id.
export function shortMemory(answer: unknown): Row {
  const { preview: _preview, evidenceBlockIds: _ids, ...rest } = object(answer);
  return Object.fromEntries(Object.entries(rest).filter(([name, value]) => value !== null || name === 'memoryKey'));
}

function shortBlock(block: Row): Row {
  const usefulness = object(block['usefulness']);
  return {
    ...held(block, ['blockId', 'text']),
    // The counts and the reasons show from the first judgment on.
    ...(Number(usefulness['observationCount'] ?? 0) > 0
      ? { usefulness: held(usefulness, ['usefulCount', 'noValueCount', 'reasons', 'suppressFromAutomaticPack']) } : {}),
  };
}

function shortItem(item: Row, principalId: string): Row {
  const memory = object(item['memory']);
  const evidence = rows(item['evidence']).map(shortBlock);
  const read = evidence.map((block) => String(block['text'])).join('\n');
  const start = String(object(item['r0'])['text'] ?? '');
  const brief = object(item['r1'])['brief'];
  return {
    ...held(item, ['artifactId', 'title', 'knowledgeRole']),
    ...otherWriter(item, principalId),
    ...dayOf(memory, 'validFrom'), ...dayOf(memory, 'validUntil'),
    ...label(item),
    ...held(item, ['family']),
    ...(address(object(item['source'])['url']) === '' ? {} : { sourceUrl: object(item['source'])['url'] }),
    // The start of the record, when its evidence does not hold it already.
    ...(start === '' || read.includes(start.replace(/(?:…|\.\.\.)$/u, '')) ? {} : { summary: start }),
    ...(typeof brief === 'string' && brief !== start ? { brief } : {}),
    ...(evidence.length === 0 ? {} : { evidence }),
  };
}

export function shortPack(answer: unknown, principalId: string): Row {
  const all = object(answer);
  const pack = object(all['pack']);
  const open = object(pack['coverage'])['unresolvedSubqueryIds'];
  return {
    ...held(all, ['consolidatedProjectRecords']),
    pack: {
      // The trace holds the plan, the provenance and the scores of the pack.
      ...held(pack, ['traceId']),
      items: rows(pack['items']).map((item) => shortItem(item, principalId)),
      ...held(pack, ['stopReason']),
      ...(Array.isArray(open) && open.length > 0 ? { coverage: { unresolvedSubqueryIds: open } } : {}),
    },
  };
}

function shortCitation(citation: Row, principalId: string): Row {
  return {
    ...held(citation, ['blockId', 'artifactId', 'sourceUrl', 'title', 'claim', 'text']),
    ...otherWriter(citation, principalId),
    ...dayOf(citation, 'capturedAt'),
    // A source that moved on since is a reason to look again.
    ...(citation['sourceStatus'] === 'changed' || citation['sourceStatus'] === 'gone' ? held(citation, ['sourceStatus']) : {}),
    ...label(citation),
  };
}

// The check of the citations never reads better than it is: its state stays,
// also when nothing answered, with what was not sent and each citation that the
// check did not carry.
function shortCheck(verification: Row): Row {
  const open = rows(verification['citations']).filter((one) => one['verdict'] !== 'supported');
  return {
    ...held(verification, ['status', 'reason', 'withheld']),
    ...(open.length === 0 ? {} : { citations: open.map((one) => held(one, ['blockId', 'verdict'])) }),
  };
}

// An investigation keeps its events, its timeline, its relations and all that
// it says of what is missing. The plan, the stages and the budgets are in the
// trace.
function shortBriefing(briefing: Row): Row {
  const { requestId: _request, planEcho: _plan, stages: _stages, traceId: _trace, tokenBudget: _budget, tokenEstimate: _estimate, ...rest } = briefing;
  return rest;
}

// An answer names what leaves, not what stays: a new part must not vanish.
export function shortAnswer(answer: unknown, principalId: string): Row {
  const { provider: _provider, model: _model, promptVersion: _version, usage: _usage, citations, evidence, verification, briefing, ...rest } = object(answer);
  return {
    ...rest,
    citations: rows(citations).map((one) => shortCitation(one, principalId)),
    ...(Array.isArray(evidence) ? { evidence: rows(evidence).map((one) => shortCitation(one, principalId)) } : {}),
    ...(briefing === undefined ? {} : { briefing: shortBriefing(object(briefing)) }),
    ...(verification === undefined ? {} : { verification: shortCheck(object(verification)) }),
  };
}
