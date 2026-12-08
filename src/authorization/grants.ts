import { CLASSIFICATION_RANK, type AuthorizationAction, type Classification, type Obligation } from './vocabulary.ts';

export type Grant = {
  readonly grantId: string;
  readonly principalId: string;
  readonly actingAgent: string | null;
  readonly delegationRoot: string;
  readonly allowedActions: readonly AuthorizationAction[];
  readonly scopes: readonly string[];
  readonly fieldClearance: Readonly<Record<string, { readonly maximumClassification: Classification; readonly breadth: number }>>;
  readonly obligations: readonly Obligation[];
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly policyEpoch: bigint;
  readonly revoked: boolean;
};

export function grantIsActive(grant: Grant, evaluatedAt: string, policyEpoch: bigint): boolean {
  const evaluation = Date.parse(evaluatedAt);
  const issue = Date.parse(grant.issuedAt);
  const expiry = Date.parse(grant.expiresAt);
  return !grant.revoked
    && grant.policyEpoch === policyEpoch
    && Number.isFinite(evaluation)
    && Number.isFinite(issue)
    && Number.isFinite(expiry)
    && issue <= evaluation
    && evaluation < expiry;
}

function scopesNarrow(parent: readonly string[], child: readonly string[]): boolean {
  return parent.includes('*') || child.every((scope) => parent.includes(scope));
}

export function validateGrantNarrowing(parent: Grant, child: Grant): readonly string[] {
  const violations: string[] = [];
  if (child.principalId !== parent.principalId) violations.push('principal_changed');
  if (child.delegationRoot !== parent.delegationRoot) violations.push('delegation_root_changed');
  if (!child.allowedActions.every((action) => parent.allowedActions.includes(action))) violations.push('actions_widened');
  if (!scopesNarrow(parent.scopes, child.scopes)) violations.push('scopes_widened');
  if (Date.parse(child.expiresAt) > Date.parse(parent.expiresAt)) violations.push('expiry_widened');
  if (child.policyEpoch !== parent.policyEpoch) violations.push('policy_epoch_changed');
  if (!parent.obligations.every((obligation) => child.obligations.includes(obligation))) violations.push('obligation_removed');
  for (const [field, position] of Object.entries(child.fieldClearance)) {
    const held = parent.fieldClearance[field];
    if (held === undefined
      || CLASSIFICATION_RANK[position.maximumClassification] > CLASSIFICATION_RANK[held.maximumClassification]
      || position.breadth > held.breadth) {
      violations.push(`clearance_widened:${field}`);
    }
  }
  return violations.sort();
}
