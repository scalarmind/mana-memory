export type RetentionFacts = {
  readonly evaluatedAt: string;
  readonly retainUntil: string;
  readonly legalHold: boolean;
  readonly sourceDeletionRequested: boolean;
};

export function deletionDecision(facts: RetentionFacts): { readonly allowed: boolean; readonly reason: string } {
  if (facts.legalHold) return { allowed: false, reason: 'A legal hold prevents deletion.' };
  const evaluated = Date.parse(facts.evaluatedAt);
  const retained = Date.parse(facts.retainUntil);
  if (!Number.isFinite(evaluated) || !Number.isFinite(retained)) {
    return { allowed: false, reason: 'Retention time data is not valid.' };
  }
  if (!facts.sourceDeletionRequested && evaluated < retained) {
    return { allowed: false, reason: 'The retention period did not end.' };
  }
  return { allowed: true, reason: facts.sourceDeletionRequested ? 'The source requested deletion.' : 'The retention period ended.' };
}
