import type { ArtifactReadResult, ProvenanceView } from './read.ts';
import type { SearchResult } from './search.ts';
import type { EvidenceBlock } from '../knowledge/document.ts';
import { admitContext, type AdmissionDecision, type AdmissionMode } from './admission.ts';
import type { RetrievalPlan } from './plan.ts';
import { evidenceUsefulness, type EvidenceUsefulness } from './evidence-usefulness.ts';
import { kindOfKey, type KnowledgeKind } from '../knowledge/library.ts';

export type ContextPackEvidence = {
  readonly blockId: string; readonly text: string; readonly contentSha256: string;
  readonly startOffset: number; readonly endOffset: number;
  readonly usefulness: EvidenceUsefulness;
};

export type ContextPackItem = {
  readonly artifactId: string;
  readonly documentId: string;
  readonly title: string;
  readonly contentKind: string;
  readonly knowledgeRole: SearchResult['knowledgeRole'];
  // Move 168: the sensitivity of the record, carried so a consumer knows
  // whether this item's text may cross the account boundary.
  readonly classification?: SearchResult['classification'];
  readonly purpose: readonly string[];
  readonly source: { readonly type: string; readonly connectionId: string; readonly url: string };
  readonly provenance: readonly ProvenanceView[];
  readonly representationLevel: 'R0' | 'R1' | 'R2';
  readonly r0: { readonly text: string; readonly source: 'summary' | 'fallback' };
  readonly r1: null | {
    readonly brief: string;
    readonly keyElements: readonly {
      readonly text: string; readonly evidenceBlockIds: readonly string[];
      readonly originalArtifactSha256: string | null;
    }[];
    readonly strongestIdea: SearchResult['summary'] extends infer _T
      ? null | { readonly text: string; readonly value: number; readonly interest: number; readonly confidence: string }
      : never;
  };
  readonly family?: NonNullable<SearchResult['family']>;
  readonly scoreComponents: {
    readonly reciprocalRank: number; readonly queryCoverage: number; readonly contentDepth: number;
    readonly interestShadow: number | null;
  };
  readonly memory?: NonNullable<SearchResult['memory']>;
  readonly evidence: readonly ContextPackEvidence[];
  readonly tokenEstimate: number;
};

export type ContextPack = {
  readonly requestId: string;
  readonly traceId: string;
  readonly items: readonly ContextPackItem[];
  readonly families: readonly {
    readonly rootArtifactId: string; readonly leadArtifactId: string;
    readonly members: readonly {
      readonly artifactId: string; readonly label: string; readonly relation: string;
    }[];
  }[];
  readonly coverage: { readonly matchedSubqueryIds: readonly string[]; readonly unresolvedSubqueryIds: readonly string[] };
  readonly tokenEstimate: number;
  readonly stopReason: 'complete' | 'no_query' | 'no_candidate' | 'result_budget' | 'node_budget' | 'latency_budget' | 'token_budget' | 'error';
  readonly admission: readonly AdmissionDecision[];
};

type Candidate = { hit: SearchResult; score: number; ranks: Map<string, number> };
type SelectedEvidence = { readonly block: EvidenceBlock; readonly usefulness: EvidenceUsefulness };

const UNKNOWN_USEFULNESS = evidenceUsefulness({ usefulCount: 0, noValueCount: 0 });
const MAXIMUM_DEEP_ITEMS = 3;

function tokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

function depth(kind: string): number {
  return kind === 'x_article' || kind === 'web_page' ? 0.08 : kind === 'x_post' ? 0.04 : 0;
}

function queryTerms(text: string): readonly string[] {
  return [...new Set(text.toLocaleLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [])];
}

function normalizedEvidenceText(text: string): string {
  return text.replace(/\s+/gu, ' ').trim().toLocaleLowerCase();
}

function evidenceRelevance(block: EvidenceBlock, queries: readonly string[]): number {
  const text = block.text.toLocaleLowerCase();
  return queries.reduce((score, query) => {
    const terms = queryTerms(query);
    const matches = terms.filter((term) => text.includes(term)).length;
    const phrase = query.length >= 3 && text.includes(query.toLocaleLowerCase()) ? 3 : 0;
    return score + matches + phrase;
  }, 0);
}

export function deterministicEvidenceQuality(text: string): number {
  const normalized = text.replace(/\s+/gu, ' ').trim();
  if (normalized === '') return -20;
  let score = Math.min(2, normalized.length / 240);
  if (/^#{1,6}\s+/u.test(normalized)) score -= 5;
  if (/^(?:https?:\/\/\S+|\[[^\]]+\]\([^\)]+\))$/u.test(normalized)) score -= 6;
  if (normalized.length < 60 && !/[.!?;:]$/u.test(normalized)) score -= 3;
  if (/^(?:table of contents|contents|references|see also|read more)\b/iu.test(normalized)) score -= 4;
  return score;
}

export function selectEvidence(input: {
  readonly blocks: readonly EvidenceBlock[];
  readonly queries: readonly string[];
  readonly remainingTokens: number;
  readonly usefulness?: ReadonlyMap<string, EvidenceUsefulness>;
  readonly seenText?: Set<string>;
}): readonly SelectedEvidence[] {
  const usefulness = input.usefulness ?? new Map();
  const seenText = input.seenText ?? new Set<string>();
  const prepared = input.blocks.map((block) => {
    const utility = usefulness.get(block.blockId) ?? UNKNOWN_USEFULNESS;
    const relevance = evidenceRelevance(block, input.queries);
    const quality = deterministicEvidenceQuality(block.text);
    const exact = input.queries.some((query) => query.length >= 3
      && block.text.toLocaleLowerCase().includes(query.toLocaleLowerCase()));
    return {
      block, utility, relevance, quality, exact,
      score: relevance * 4 + quality
        + utility.score * utility.confidence * 2,
    };
  });
  const availableAlternatives = prepared.filter((item) => !item.utility.suppressFromAutomaticPack).length;
  const substantiveAlternatives = prepared.filter((item) => item.quality >= -1
    && !item.utility.suppressFromAutomaticPack).length;
  const ranked = prepared.filter((item) => (
    (!item.utility.suppressFromAutomaticPack || item.exact || availableAlternatives === 0)
    && (item.quality >= -1 || item.exact || substantiveAlternatives === 0)
  )).sort((left, right) => right.score - left.score || left.block.ordinal - right.block.ordinal);
  const selected: SelectedEvidence[] = [];
  let used = 0;
  for (const item of ranked) {
    if (selected.length >= 6) break;
    const normalized = normalizedEvidenceText(item.block.text);
    if (seenText.has(normalized)) continue;
    const estimate = tokens(item.block.text);
    if (estimate > input.remainingTokens - used) continue;
    selected.push({ block: item.block, usefulness: item.utility });
    seenText.add(normalized);
    used += estimate;
  }
  return selected.sort((left, right) => left.block.ordinal - right.block.ordinal);
}

function candidateScore(candidate: Candidate): number {
  return candidate.score + depth(candidate.hit.contentKind);
}

function candidateCoverageTerms(candidate: Candidate): ReadonlySet<string> {
  const summary = candidate.hit.summary;
  return new Set(queryTerms([
    candidate.hit.title, candidate.hit.excerpt,
    summary?.oneLine ?? '', summary?.brief ?? '', summary?.strongestIdea?.text ?? '',
    ...(summary?.keyElements.map((item) => item.text) ?? []),
  ].join(' ')));
}

function diversifyKnowledgeRoles(
  ranked: readonly Candidate[],
  queries: readonly string[],
): readonly Candidate[] {
  const firstByRole = new Map<SearchResult['knowledgeRole'], Candidate>();
  for (const candidate of ranked) {
    if (!firstByRole.has(candidate.hit.knowledgeRole)) firstByRole.set(candidate.hit.knowledgeRole, candidate);
  }
  const leading = [...firstByRole.values()].sort((left, right) => candidateScore(right) - candidateScore(left)
    || left.hit.artifactId.localeCompare(right.hit.artifactId));
  const selected = new Set(leading.map((item) => item.hit.artifactId));
  const relevantTerms = new Set(queries.flatMap((query) => queryTerms(query)));
  const covered = new Set<string>();
  const cover = (candidate: Candidate): void => {
    for (const term of candidateCoverageTerms(candidate)) if (relevantTerms.has(term)) covered.add(term);
  };
  leading.forEach(cover);
  const remaining = ranked.filter((item) => !selected.has(item.hit.artifactId));
  const diverse = [...leading];
  while (remaining.length > 0) {
    remaining.sort((left, right) => {
      const gain = (candidate: Candidate): number => [...candidateCoverageTerms(candidate)]
        .filter((term) => relevantTerms.has(term) && !covered.has(term)).length;
      return gain(right) - gain(left)
        || candidateScore(right) - candidateScore(left)
        || left.hit.artifactId.localeCompare(right.hit.artifactId);
    });
    const next = remaining.shift();
    if (next === undefined) break;
    diverse.push(next);
    cover(next);
  }
  return diverse;
}

// The memory families whose record is the current statement of a fact.
const KEYED_MEMORY_KINDS: readonly KnowledgeKind[] = ['learning', 'config', 'highlight'];

function keyedMemory(hit: SearchResult): boolean {
  return hit.knowledgeRole === 'memory' && KEYED_MEMORY_KINDS.includes(kindOfKey(hit.memoryKey));
}

// Issue #478: an answer cited a dev address from an older project record that
// ranked first, and missed the active learning that ranked second. When a
// keyed memory and a project record both sit in the evidence window (the
// first `window` candidates, the ones read with evidence), the memories take
// the first of the places that the two kinds hold there, so a memory reaches
// the answer model first. Nothing moves across the window edge: a memory
// past it stays there, and a project record in it keeps its evidence and its
// place in the pack. Only the order changes: each candidate here came from an
// authorized search, and this order never decides access.
function keyedMemoriesBeforeProjectRecords(window: readonly Candidate[]): readonly Candidate[] {
  const evidenceWindow = [...window];
  const places = evidenceWindow.flatMap((candidate, index) => (
    keyedMemory(candidate.hit) || candidate.hit.knowledgeRole === 'project' ? [index] : []));
  const held = places.map((index) => evidenceWindow[index] as Candidate);
  const moved = [...held.filter((candidate) => keyedMemory(candidate.hit)),
    ...held.filter((candidate) => !keyedMemory(candidate.hit))];
  places.forEach((place, index) => { evidenceWindow[place] = moved[index] as Candidate; });
  return evidenceWindow;
}

function compactR0(hit: SearchResult): ContextPackItem['r0'] {
  return hit.summary === null
    ? { text: hit.excerpt, source: 'fallback' }
    : { text: hit.summary.oneLine, source: 'summary' };
}

function compactR1(hit: SearchResult): ContextPackItem['r1'] {
  return hit.summary === null ? null : {
    brief: hit.summary.brief,
    keyElements: hit.summary.keyElements,
    strongestIdea: hit.summary.strongestIdea,
  };
}

function familyComposition(items: readonly ContextPackItem[]): ContextPack['families'] {
  const groups = new Map<string, ContextPackItem[]>();
  for (const item of items) {
    if (item.family === undefined) continue;
    const group = groups.get(item.family.rootArtifactId) ?? [];
    group.push(item);
    groups.set(item.family.rootArtifactId, group);
  }
  return [...groups].map(([rootArtifactId, members]) => ({
    rootArtifactId,
    leadArtifactId: [...members].sort((left, right) => (
      right.scoreComponents.contentDepth - left.scoreComponents.contentDepth
      || left.artifactId.localeCompare(right.artifactId)
    ))[0]?.artifactId ?? rootArtifactId,
    members: members.map((item) => ({
      artifactId: item.artifactId,
      label: item.family?.label ?? 'member', relation: item.family?.relation ?? 'related',
    })),
  })).sort((left, right) => left.rootArtifactId.localeCompare(right.rootArtifactId));
}

export async function assembleContextPack(input: {
  readonly plan: RetrievalPlan;
  readonly fallbackReason: string | null;
  readonly admissionMode: AdmissionMode;
  readonly search: (query: string) => Promise<readonly SearchResult[]>;
  readonly expand?: (seed: SearchResult) => Promise<readonly SearchResult[]>;
  readonly read: (artifactId: string) => Promise<ArtifactReadResult | null>;
  readonly usefulness?: (blockIds: readonly string[]) => Promise<ReadonlyMap<string, EvidenceUsefulness>>;
  readonly storeTrace: (facts: {
    readonly visitedNodes: readonly {
      readonly artifactId: string; readonly rankSignal: number; readonly interestShadow: number | null;
    }[];
    readonly decisions: readonly AdmissionDecision[];
    readonly selectedEvidence: readonly {
      readonly artifactId: string; readonly evidenceBlockIds: readonly string[];
      readonly usefulness: readonly ({ readonly blockId: string } & EvidenceUsefulness)[];
    }[];
    readonly contextTokenCount: number;
    readonly stageLatencyMs: Readonly<Record<string, number>>;
    readonly stopReason: ContextPack['stopReason'];
    readonly errors: readonly string[];
  }) => Promise<string>;
  readonly now?: () => number;
}): Promise<ContextPack> {
  const clock = input.now ?? (() => performance.now());
  const startedAt = clock();
  const stage: Record<string, number> = {};
  const byArtifact = new Map<string, Candidate>();
  const errors: string[] = [];
  if (input.plan.subqueries.length === 0) {
    const traceId = await input.storeTrace({
      visitedNodes: [], decisions: [], selectedEvidence: [], contextTokenCount: 0,
      stageLatencyMs: { total: Math.max(0, clock() - startedAt) }, stopReason: 'no_query', errors: [],
    });
    return {
      requestId: input.plan.requestId, traceId, items: [], families: [],
      coverage: { matchedSubqueryIds: [], unresolvedSubqueryIds: [] }, tokenEstimate: 0,
      stopReason: 'no_query', admission: [],
    };
  }
  const searchStarted = clock();
  for (const subquery of input.plan.subqueries) {
    try {
      const hits = await input.search(subquery.text);
      hits.slice(0, input.plan.budgets.nodes).forEach((hit, index) => {
        if (input.plan.constraints.sourceTypes.length > 0 && !input.plan.constraints.sourceTypes.includes(hit.source.type)) return;
        const existing = byArtifact.get(hit.artifactId) ?? { hit, score: 0, ranks: new Map<string, number>() };
        existing.ranks.set(subquery.id, index + 1);
        existing.score += 1 / (60 + index + 1);
        byArtifact.set(hit.artifactId, existing);
      });
    } catch {
      errors.push('search_failed');
    }
    if (clock() - startedAt > input.plan.budgets.latencyMs) break;
  }
  stage.search = Math.max(0, clock() - searchStarted);
  if (input.expand !== undefined) {
    const seeds = [...byArtifact.values()].sort((left, right) => right.score - left.score)
      .slice(0, Math.min(10, input.plan.budgets.nodes));
    for (const seed of seeds) {
      if (byArtifact.size >= input.plan.budgets.nodes || clock() - startedAt > input.plan.budgets.latencyMs) break;
      try {
        for (const related of await input.expand(seed.hit)) {
          const existing = byArtifact.get(related.artifactId);
          if (existing !== undefined) {
            if (related.family !== undefined) existing.hit = { ...existing.hit, family: related.family };
            continue;
          }
          if (byArtifact.size >= input.plan.budgets.nodes) break;
          byArtifact.set(related.artifactId, {
            hit: related, score: seed.score * 0.5, ranks: new Map(seed.ranks),
          });
        }
      } catch {
        errors.push('family_expansion_failed');
      }
    }
  }
  const ranked = diversifyKnowledgeRoles([...byArtifact.values()].sort((left, right) => {
    return candidateScore(right) - candidateScore(left) || left.hit.artifactId.localeCompare(right.hit.artifactId);
  }), input.plan.subqueries.map((item) => item.text)).slice(0, input.plan.budgets.nodes);
  const decisions = admitContext({
    mode: input.admissionMode,
    allowedContextTypes: input.plan.allowedContextTypes.includes('artifact') ? ['artifact'] : [],
    minimumRankSignal: 0,
    sourceDiversityLimit: Math.max(1, input.plan.budgets.results),
    exposureLimit: input.plan.budgets.nodes,
    tokenBudget: input.plan.budgets.tokens,
    candidates: ranked.map((candidate) => ({
      artifactId: candidate.hit.artifactId, authorized: true, representationReady: true,
      contextType: 'artifact', provenanceTrusted: candidate.hit.provenance.length > 0,
      rankSignal: candidateScore(candidate), state: 'current', dedupeKey: candidate.hit.documentId,
      sourceId: candidate.hit.source.connectionId, exposureCost: 1,
      tokenEstimate: tokens(compactR0(candidate.hit).text) + tokens(candidate.hit.summary?.brief ?? ''),
    })),
  });
  const decisionById = new Map(decisions.map((item) => [item.artifactId, item]));
  // The evidence window holds the first admitted candidates in rank order; a
  // keyed memory moves ahead of a project record only inside it.
  const evidenceWindow = keyedMemoriesBeforeProjectRecords(
    ranked.filter((candidate) => decisionById.get(candidate.hit.artifactId)?.included === true)
      .slice(0, Math.min(MAXIMUM_DEEP_ITEMS, input.plan.budgets.results)));
  const windowIds = new Set(evidenceWindow.map((candidate) => candidate.hit.artifactId));
  const ordered = [...evidenceWindow, ...ranked.filter((candidate) => !windowIds.has(candidate.hit.artifactId))];
  const readStarted = clock();
  const items: ContextPackItem[] = [];
  let tokenEstimate = 0;
  let tokenBudgetBlocked = false;
  let stopReason: ContextPack['stopReason'] = ranked.length === 0 ? 'no_candidate' : 'complete';
  const queryById = new Map(input.plan.subqueries.map((subquery) => [subquery.id, subquery.text]));
  const seenEvidenceText = new Map<string, Set<string>>();
  for (const candidate of ordered) {
    if (items.length >= input.plan.budgets.results) { stopReason = 'result_budget'; break; }
    if (!decisionById.get(candidate.hit.artifactId)?.included) continue;
    if (clock() - startedAt > input.plan.budgets.latencyMs) { stopReason = 'latency_budget'; break; }
    const r0 = compactR0(candidate.hit);
    const r1 = compactR1(candidate.hit);
    const compactTokens = tokens(r0.text)
      + (r1 === null ? 0 : tokens(r1.brief) + r1.keyElements.reduce((sum, item) => sum + tokens(item.text), 0));
    if (compactTokens > input.plan.budgets.tokens - tokenEstimate) {
      tokenBudgetBlocked = true;
      continue;
    }
    let artifact: ArtifactReadResult | null = null;
    let evidence: readonly SelectedEvidence[] = [];
    if (windowIds.has(candidate.hit.artifactId)) {
      artifact = await input.read(candidate.hit.artifactId);
      if (artifact?.evidence !== null && artifact?.evidence !== undefined) {
        const utilities = input.usefulness === undefined
          ? new Map<string, EvidenceUsefulness>()
          : await input.usefulness(artifact.evidence.blocks.map((block) => block.blockId));
        const evidenceGroup = candidate.hit.family?.rootArtifactId ?? candidate.hit.artifactId;
        const groupText = seenEvidenceText.get(evidenceGroup) ?? new Set<string>();
        seenEvidenceText.set(evidenceGroup, groupText);
        evidence = selectEvidence({
          blocks: artifact.evidence.blocks,
          queries: [...candidate.ranks.keys()].map((id) => queryById.get(id) ?? '').filter((query) => query !== ''),
          remainingTokens: input.plan.budgets.tokens - tokenEstimate - compactTokens,
          usefulness: utilities, seenText: groupText,
        });
      }
    }
    const evidenceTokens = evidence.reduce((sum, item) => sum + tokens(item.block.text), 0);
    const itemTokens = compactTokens + evidenceTokens;
    tokenEstimate += itemTokens;
    items.push({
      artifactId: candidate.hit.artifactId, documentId: candidate.hit.documentId, title: candidate.hit.title,
      contentKind: candidate.hit.contentKind, knowledgeRole: candidate.hit.knowledgeRole,
      ...(candidate.hit.classification === undefined ? {} : { classification: candidate.hit.classification }),
      purpose: [...candidate.ranks.keys()].sort(),
      source: { type: candidate.hit.source.type, connectionId: candidate.hit.source.connectionId, url: candidate.hit.sourceUrl },
      provenance: artifact?.evidence?.provenance ?? candidate.hit.provenance,
      representationLevel: evidence.length > 0 ? 'R2' : r1 === null ? 'R0' : 'R1',
      r0, r1,
      ...(candidate.hit.family === undefined ? {} : { family: candidate.hit.family }),
      scoreComponents: {
        reciprocalRank: [...candidate.ranks.values()].reduce((sum, rank) => sum + 1 / rank, 0),
        queryCoverage: candidate.ranks.size / input.plan.subqueries.length,
        contentDepth: depth(candidate.hit.contentKind),
        interestShadow: candidate.hit.interest?.normalizedScore ?? null,
      },
      ...(candidate.hit.memory === undefined ? {} : { memory: candidate.hit.memory }),
      evidence: evidence.map(({ block, usefulness }) => ({
        blockId: block.blockId, text: block.text, contentSha256: block.contentSha256,
        startOffset: block.startOffset, endOffset: block.endOffset, usefulness,
      })),
      tokenEstimate: itemTokens,
    });
  }
  if (items.length === 0 && tokenBudgetBlocked && stopReason === 'complete') stopReason = 'token_budget';
  stage.read = Math.max(0, clock() - readStarted);
  stage.total = Math.max(0, clock() - startedAt);
  const matched = new Set(items.flatMap((item) => item.purpose));
  const selectedEvidence = items.filter((item) => item.evidence.length > 0).map((item) => ({
    artifactId: item.artifactId,
    evidenceBlockIds: item.evidence.map((block) => block.blockId),
    usefulness: item.evidence.map((block) => ({ blockId: block.blockId, ...block.usefulness })),
  }));
  const traceId = await input.storeTrace({
    visitedNodes: ranked.map((item) => ({
      artifactId: item.hit.artifactId, rankSignal: candidateScore(item),
      interestShadow: item.hit.interest?.normalizedScore ?? null,
    })),
    decisions, selectedEvidence, contextTokenCount: tokenEstimate, stageLatencyMs: stage, stopReason, errors,
  });
  return {
    requestId: input.plan.requestId, traceId, items, families: familyComposition(items),
    coverage: {
      matchedSubqueryIds: [...matched].sort(),
      unresolvedSubqueryIds: input.plan.subqueries.map((item) => item.id).filter((id) => !matched.has(id)),
    },
    tokenEstimate, stopReason, admission: decisions,
  };
}
