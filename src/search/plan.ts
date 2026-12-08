import type { RequesterVector } from '../authorization/types.ts';
import { sha256Hex } from '../knowledge/artifact-identity.ts';

export const RETRIEVAL_QUERY_TYPES = ['lexical', 'semantic', 'exact'] as const;
export const RETRIEVAL_CONTEXT_TYPES = ['artifact', 'source_family', 'collection'] as const;

export type RetrievalSubquery = {
  readonly id: string;
  readonly type: typeof RETRIEVAL_QUERY_TYPES[number];
  readonly text: string;
};

// The pack's own deadline. It bounds gathering and reading, not one call.
export const DEFAULT_RETRIEVAL_LATENCY_MS = 12_000;

export type RetrievalPlan = {
  readonly version: 1;
  readonly requestId: string;
  readonly mode: 'basic' | 'planned';
  readonly actorPrincipal: string;
  readonly policyEpoch: string;
  readonly policyFingerprint: string;
  readonly subqueries: readonly RetrievalSubquery[];
  readonly allowedRoots: readonly string[];
  readonly allowedContextTypes: readonly typeof RETRIEVAL_CONTEXT_TYPES[number][];
  readonly constraints: {
    readonly sourceTypes: readonly string[];
    readonly createdFrom: string | null;
    readonly createdThrough: string | null;
  };
  readonly budgets: {
    readonly results: number;
    readonly nodes: number;
    readonly depth: number;
    readonly latencyMs: number;
    readonly tokens: number;
  };
};

export type RetrievalPlanEnvelope = {
  readonly requestId: string;
  readonly requester: RequesterVector;
  readonly permittedRoots: readonly string[];
  readonly permittedContextTypes?: readonly typeof RETRIEVAL_CONTEXT_TYPES[number][];
};

const requestIdPattern = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,119}$/u;
const sourceTypePattern = /^[a-z][a-z0-9_]{0,63}$/u;
const utcTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u;

function unique<T>(values: readonly T[]): boolean {
  return new Set(values).size === values.length;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).sort().join(',') === [...keys].sort().join(',');
}

function safeTimestamp(value: unknown): value is string | null {
  return value === null || (typeof value === 'string' && utcTimestamp.test(value) && Number.isFinite(Date.parse(value)));
}

export function requesterPolicyFingerprint(requester: RequesterVector): string {
  return sha256Hex(JSON.stringify({
    fieldClearance: requester.fieldClearance,
    allowedActions: [...requester.allowedActions].sort(),
    authorizedScope: [...requester.authorizedScope].sort(),
    remainingScopeBudget: requester.remainingScopeBudget,
    exposureState: requester.exposureState,
    expiresAt: requester.expiresAt,
    policyEpoch: requester.policyEpoch.toString(),
  }));
}

export function akhProjectMoveReferences(query: string): readonly number[] {
  if (!/\bAKH\s+project\b/iu.test(query)) return [];
  const match = /\bmoves?\s+((?:\d{1,3}(?:\s*(?:,|&|and)\s*|\s+)){0,4}\d{1,3})\b/iu.exec(query);
  if (match?.[1] === undefined) return [];
  const values = [...match[1].matchAll(/\d{1,3}/gu)].map((item) => Number(item[0]));
  if (values.some((value) => value < 1) || new Set(values).size !== values.length || values.length > 5) return [];
  return values;
}

export function basicRetrievalPlan(input: RetrievalPlanEnvelope & {
  readonly query: string;
  readonly tokenBudget?: number;
  // How long the pack may spend gathering and reading evidence. Two seconds
  // was the local default and is less than one search on a hosted store of
  // this size, so the pack ran out before it read anything and answered from
  // nothing (measured 2026-09-22: 36 of 40 questions, zero items, stop reason
  // latency_budget).
  readonly latencyBudgetMs?: number;
}): RetrievalPlan {
  const query = input.query.trim();
  if (!requestIdPattern.test(input.requestId)) throw new Error('The retrieval request identifier is not valid.');
  if (query.length < 2 || query.length > 500) throw new Error('The retrieval query must contain from 2 through 500 characters.');
  const latencyBudgetMs = input.latencyBudgetMs ?? DEFAULT_RETRIEVAL_LATENCY_MS;
  if (!Number.isInteger(latencyBudgetMs) || latencyBudgetMs < 10 || latencyBudgetMs > 30_000) {
    throw new Error('The retrieval latency budget must be an integer from 10 through 30000 milliseconds.');
  }
  const tokenBudget = input.tokenBudget ?? 8_000;
  if (!Number.isInteger(tokenBudget) || tokenBudget < 1_000 || tokenBudget > 8_000) {
    throw new Error('The retrieval token budget must be an integer from 1000 through 8000.');
  }
  const moves = akhProjectMoveReferences(query);
  return {
    version: 1,
    requestId: input.requestId,
    mode: 'basic',
    actorPrincipal: input.requester.identity.principalId,
    policyEpoch: input.requester.policyEpoch.toString(),
    policyFingerprint: requesterPolicyFingerprint(input.requester),
    subqueries: moves.length === 0
      ? [{ id: 'q1', type: 'lexical', text: query }]
      : moves.map((move, index) => ({
        id: `q${index + 1}`, type: 'lexical' as const, text: `AKH project Move ${move}`,
      })),
    allowedRoots: [...input.permittedRoots],
    allowedContextTypes: [...(input.permittedContextTypes ?? ['artifact', 'source_family'])],
    constraints: { sourceTypes: [], createdFrom: null, createdThrough: null },
    budgets: { results: 10, nodes: 50, depth: 3, latencyMs: latencyBudgetMs, tokens: tokenBudget },
  };
}

export function validateRetrievalPlan(value: unknown, envelope: RetrievalPlanEnvelope): RetrievalPlan | null {
  if (!isRecord(value) || !exactKeys(value, [
    'version', 'requestId', 'mode', 'actorPrincipal', 'policyEpoch', 'subqueries',
    'policyFingerprint', 'allowedRoots', 'allowedContextTypes', 'constraints', 'budgets',
  ])) return null;
  if (value.version !== 1 || (value.mode !== 'basic' && value.mode !== 'planned')
    || value.requestId !== envelope.requestId || !requestIdPattern.test(envelope.requestId)
    || value.actorPrincipal !== envelope.requester.identity.principalId
    || value.policyEpoch !== envelope.requester.policyEpoch.toString()
    || value.policyFingerprint !== requesterPolicyFingerprint(envelope.requester)) return null;
  if (!Array.isArray(value.subqueries) || value.subqueries.length > 5) return null;
  const subqueries: RetrievalSubquery[] = [];
  for (const raw of value.subqueries) {
    if (!isRecord(raw) || !exactKeys(raw, ['id', 'type', 'text'])
      || typeof raw.id !== 'string' || !/^q[1-5]$/u.test(raw.id)
      || typeof raw.type !== 'string' || !(RETRIEVAL_QUERY_TYPES as readonly string[]).includes(raw.type)
      || typeof raw.text !== 'string' || raw.text.trim().length < 2 || raw.text.trim().length > 500) return null;
    subqueries.push({ id: raw.id, type: raw.type as RetrievalSubquery['type'], text: raw.text.trim() });
  }
  if (!unique(subqueries.map((item) => item.id))) return null;
  if (!Array.isArray(value.allowedRoots) || !unique(value.allowedRoots)
    || value.allowedRoots.some((root) => typeof root !== 'string' || !envelope.permittedRoots.includes(root))) return null;
  const permittedTypes = envelope.permittedContextTypes ?? RETRIEVAL_CONTEXT_TYPES;
  if (!Array.isArray(value.allowedContextTypes) || !unique(value.allowedContextTypes)
    || value.allowedContextTypes.some((type) => typeof type !== 'string'
      || !(RETRIEVAL_CONTEXT_TYPES as readonly string[]).includes(type) || !permittedTypes.includes(type as never))) return null;
  if (!isRecord(value.constraints) || !exactKeys(value.constraints, ['sourceTypes', 'createdFrom', 'createdThrough'])
    || !Array.isArray(value.constraints.sourceTypes) || !unique(value.constraints.sourceTypes)
    || value.constraints.sourceTypes.some((type) => typeof type !== 'string' || !sourceTypePattern.test(type))
    || !safeTimestamp(value.constraints.createdFrom) || !safeTimestamp(value.constraints.createdThrough)) return null;
  if (value.constraints.createdFrom !== null && value.constraints.createdThrough !== null
    && Date.parse(value.constraints.createdFrom) > Date.parse(value.constraints.createdThrough)) return null;
  if (!isRecord(value.budgets) || !exactKeys(value.budgets, ['results', 'nodes', 'depth', 'latencyMs', 'tokens'])) return null;
  const budgetRanges = { results: [0, 50], nodes: [0, 500], depth: [0, 5], latencyMs: [10, 30_000], tokens: [0, 100_000] } as const;
  for (const [name, [minimum, maximum]] of Object.entries(budgetRanges)) {
    const amount = value.budgets[name];
    if (!Number.isInteger(amount) || (amount as number) < minimum || (amount as number) > maximum) return null;
  }
  return value as unknown as RetrievalPlan;
}

export function retrievalPlan(input: RetrievalPlanEnvelope & {
  readonly query: string;
  readonly mode: 'basic' | 'planned';
  readonly proposedPlan?: unknown;
  readonly tokenBudget?: number;
}): { readonly plan: RetrievalPlan; readonly fallbackReason: string | null } {
  const basic = basicRetrievalPlan(input);
  if (input.mode === 'basic' || input.proposedPlan === undefined) {
    return { plan: basic, fallbackReason: input.mode === 'planned' ? 'planner_absent' : null };
  }
  const planned = validateRetrievalPlan(input.proposedPlan, input);
  return planned === null
    ? { plan: basic, fallbackReason: 'planner_output_invalid' }
    : { plan: planned, fallbackReason: null };
}
