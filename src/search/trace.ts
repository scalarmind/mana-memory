// Mana Memory: this module stands in for a module of the hosted service.
// It keeps the names the open modules import and gives the one-person behavior.
// Mana Memory keeps no retrieval traces: a trace is built for the request that
// asks for it and is not stored. Evidence feedback, which reads a stored trace,
// is a typed gap in Mana Memory.
import { sha256Hex } from '../knowledge/artifact-identity.ts';
import type { AdmissionDecision, AdmissionMode } from './admission.ts';
import type { RetrievalPlan } from './plan.ts';
import type { EvidenceUsefulness } from './evidence-usefulness.ts';

export type RetrievalStopReason = 'complete' | 'no_query' | 'no_candidate' | 'result_budget'
  | 'node_budget' | 'latency_budget' | 'token_budget' | 'error';

export type RetrievalTrace = {
  readonly traceId: string;
  readonly requestId: string;
  readonly actorPrincipal: string;
  readonly policyEpoch: string;
  readonly plan: RetrievalPlan;
  readonly fallbackReason: string | null;
  readonly admissionMode: AdmissionMode;
  readonly visitedNodes: readonly {
    readonly artifactId: string; readonly rankSignal: number; readonly interestShadow?: number | null;
  }[];
  readonly decisions: readonly AdmissionDecision[];
  readonly selectedEvidence: readonly {
    readonly artifactId: string; readonly evidenceBlockIds: readonly string[];
    readonly usefulness?: readonly ({ readonly blockId: string } & EvidenceUsefulness)[];
  }[];
  readonly contextTokenCount: number;
  readonly stageLatencyMs: Readonly<Record<string, number>>;
  readonly stopReason: RetrievalStopReason;
  readonly errors: readonly string[];
  readonly createdAt: string;
};

export function retrievalTraceId(actorPrincipal: string, requestId: string): string {
  return `rtr_${sha256Hex(`akh:retrieval-trace:v1:${actorPrincipal}:${requestId}`).slice(0, 40)}`;
}

export function retrievalTrace(input: Omit<RetrievalTrace, 'traceId'>): RetrievalTrace {
  return { traceId: retrievalTraceId(input.actorPrincipal, input.requestId), ...input };
}
