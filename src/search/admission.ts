// Mana Memory: this module stands in for a module of the hosted service.
// It keeps the names the open modules import and gives the one-person behavior.
// Mana Memory admits each authorized candidate, in order, up to the token budget.
export const ADMISSION_REASONS = [
  'accepted', 'authorization_denied', 'representation_not_ready', 'context_type_denied',
  'provenance_missing', 'rank_below_minimum', 'contradicted', 'superseded', 'duplicate',
  'source_diversity_limit', 'exposure_limit', 'token_budget',
] as const;

export type AdmissionMode = 'off' | 'shadow' | 'enforce';
export type AdmissionReason = typeof ADMISSION_REASONS[number];

export type AdmissionCandidate = {
  readonly artifactId: string;
  readonly authorized: boolean;
  readonly representationReady: boolean;
  readonly contextType: 'artifact' | 'source_family' | 'collection';
  readonly provenanceTrusted: boolean;
  readonly rankSignal: number;
  readonly state: 'current' | 'contradicted' | 'superseded';
  readonly dedupeKey: string;
  readonly sourceId: string;
  readonly exposureCost: number;
  readonly tokenEstimate: number;
};

export type AdmissionDecision = {
  readonly artifactId: string;
  readonly included: boolean;
  readonly wouldInclude: boolean;
  readonly reason: AdmissionReason;
};

export function admitContext(input: {
  readonly candidates: readonly AdmissionCandidate[];
  readonly mode: AdmissionMode;
  readonly allowedContextTypes: readonly AdmissionCandidate['contextType'][];
  readonly minimumRankSignal: number;
  readonly sourceDiversityLimit: number;
  readonly exposureLimit: number;
  readonly tokenBudget: number;
}): readonly AdmissionDecision[] {
  if (!Number.isInteger(input.tokenBudget) || input.tokenBudget < 0) throw new Error('The context admission policy is not valid.');
  let tokens = 0;
  return input.candidates.map((candidate) => {
    let reason: AdmissionReason = 'accepted';
    if (!candidate.authorized) reason = 'authorization_denied';
    else if (!Number.isInteger(candidate.tokenEstimate) || candidate.tokenEstimate < 0
      || tokens + candidate.tokenEstimate > input.tokenBudget) reason = 'token_budget';
    const wouldInclude = reason === 'accepted';
    if (wouldInclude) tokens += candidate.tokenEstimate;
    return { artifactId: candidate.artifactId, included: wouldInclude, wouldInclude, reason };
  });
}
