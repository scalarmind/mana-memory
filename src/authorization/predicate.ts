import type { AuthorizationAction, Classification } from './vocabulary.ts';
import { CLASSIFICATIONS } from './vocabulary.ts';
import type { PolicyEpoch, RequesterVector } from './types.ts';

export type PredicateParameter = string | number | boolean;

export type PredicateContext = {
  readonly action: AuthorizationAction;
  readonly evaluatedAt: string;
  readonly currentPolicyEpoch: PolicyEpoch;
  readonly generationId: string;
  readonly grantRevoked: boolean;
  readonly dedicatedApprovals: readonly string[];
  readonly combinationLimits: Readonly<Record<string, number>>;
  readonly parameterOffset?: number;
};

export type AuthorizationPredicate = {
  readonly sql: string;
  readonly parameters: readonly PredicateParameter[];
  readonly conditions: readonly { readonly code: string; readonly sql: string }[];
  readonly deniedConditions: readonly string[];
  readonly admitsNothing: boolean;
  readonly requiresRevalidation: boolean;
};

export const CLASSIFICATION_LADDER: readonly Classification[] = CLASSIFICATIONS;
export const WILDCARD_SCOPE = '*';
export const FALSE_PREDICATE = 'FALSE';

const utcTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

export function classificationsAtOrBelow(ceiling: string): readonly Classification[] {
  const index = CLASSIFICATION_LADDER.indexOf(ceiling as Classification);
  return index < 0 ? [] : CLASSIFICATION_LADDER.slice(0, index + 1);
}

function grantIsActive(expiresAt: string, evaluatedAt: string, revoked: boolean): boolean {
  if (revoked || !utcTimestamp.test(expiresAt) || !utcTimestamp.test(evaluatedAt)) {
    return false;
  }

  const expiry = Date.parse(expiresAt);
  const evaluation = Date.parse(evaluatedAt);
  return Number.isFinite(expiry) && Number.isFinite(evaluation) && evaluation < expiry;
}

function exposureIsWithinBudget(requester: RequesterVector): boolean {
  const exposure = requester.exposureState;
  if (!exposure.known) {
    return false;
  }

  for (const [dimension, cost] of Object.entries(exposure.projectedCost)) {
    const remaining = requester.remainingScopeBudget[dimension];
    if (remaining === undefined || !Number.isFinite(cost) || cost > remaining) {
      return false;
    }
  }

  return true;
}

function clearanceIsValid(requester: RequesterVector): boolean {
  const positions = Object.values(requester.fieldClearance);
  if (positions.length === 0) {
    return false;
  }

  return positions.every((position) => (
    classificationsAtOrBelow(position.maximumClassification).length > 0
    && Number.isInteger(position.breadth)
    && position.breadth >= 0
  ));
}

function combinationLimitsAreValid(limits: Readonly<Record<string, number>>): boolean {
  return Object.values(limits).every((limit) => Number.isFinite(limit) && limit >= 0);
}

function exhaustedGroups(
  requester: RequesterVector,
  limits: Readonly<Record<string, number>>,
): readonly string[] {
  const exposure = requester.exposureState;
  if (!exposure.known) {
    return [];
  }

  return Object.keys(limits)
    .filter((group) => {
      const limit = limits[group];
      return limit !== undefined && (exposure.combinationGroupsConsumed[group] ?? 0) >= limit;
    })
    .sort();
}

function deniedPredicate(
  deniedConditions: readonly string[],
  requiresRevalidation: boolean,
): AuthorizationPredicate {
  return {
    sql: FALSE_PREDICATE,
    parameters: [],
    conditions: [],
    deniedConditions,
    admitsNothing: true,
    requiresRevalidation,
  };
}

export function buildAuthorizationPredicate(
  requester: RequesterVector,
  context: PredicateContext,
): AuthorizationPredicate {
  const deniedConditions: string[] = [];

  if (!clearanceIsValid(requester)) {
    deniedConditions.push('field_clearance_sufficient');
  }
  if (!requester.allowedActions.includes(context.action)) {
    deniedConditions.push('action_permitted');
  }
  if (!exposureIsWithinBudget(requester)) {
    deniedConditions.push('exposure_within_budget');
  }
  if (!grantIsActive(requester.expiresAt, context.evaluatedAt, context.grantRevoked)) {
    deniedConditions.push('grant_active');
  }
  if (!combinationLimitsAreValid(context.combinationLimits)) {
    deniedConditions.push('combination_limits_valid');
  }
  if (typeof requester.tenantId !== 'string' || requester.tenantId.trim() === '') {
    deniedConditions.push('tenant_bound');
  }

  const requiresRevalidation = requester.policyEpoch !== context.currentPolicyEpoch;
  if (requiresRevalidation) {
    deniedConditions.push('policy_epoch_current');
  }

  if (deniedConditions.length > 0) {
    return deniedPredicate(deniedConditions, requiresRevalidation);
  }

  const offset = context.parameterOffset ?? 1;
  if (!Number.isInteger(offset) || offset < 1) {
    return deniedPredicate(['parameter_offset_valid'], false);
  }

  const parameters: PredicateParameter[] = [];
  const next = (value: PredicateParameter): string => {
    parameters.push(value);
    return `$${offset + parameters.length - 1}`;
  };

  const conditions: { code: string; sql: string }[] = [];
  const add = (code: string, sql: string): void => { conditions.push({ code, sql }); };
  // The predicate repeats the tenant fact on every alias because the local
  // PGlite session runs as a superuser, where row-level security is inert.
  const tenantParameter = next(requester.tenantId);
  add('tenant_scoped', `d.tenant_id = ${tenantParameter}`
    + ` AND a.tenant_id = ${tenantParameter}`
    + ` AND e.tenant_id = ${tenantParameter}`);
  add('projection_generation_current', `d.generation_id = ${next(context.generationId)}`);
  add('document_published', `d.lifecycle_state = ${next('PUBLISHED')}`);
  add('document_not_quarantined', `d.security_status <> ${next('QUARANTINED')}`);
  add('artifact_published', `a.lifecycle_state = ${next('PUBLISHED')}`);
  add('artifact_not_quarantined', `a.security_status <> ${next('QUARANTINED')}`);
  add('artifact_not_deleted', 'a.deleted_seq IS NULL');
  add('projection_current', 'd.policy_version = e.policy_version');

  const fieldClauses = Object.keys(requester.fieldClearance)
    .sort()
    .map((field) => {
      const position = requester.fieldClearance[field];
      if (position === undefined) {
        throw new Error('A sorted clearance key has no clearance position.');
      }
      const fieldParameter = next(field);
      const classificationParameters = classificationsAtOrBelow(position.maximumClassification)
        .map((value) => next(value))
        .join(', ');
      const breadthParameter = next(position.breadth);
      return `(d.knowledge_field = ${fieldParameter}`
        + ` AND d.required_clearance IN (${classificationParameters})`
        + ` AND jsonb_array_length(d.scope_identifiers) <= ${breadthParameter})`;
    });
  add('field_clearance_sufficient', `(${fieldClauses.join(' OR ')})`);

  add('action_permitted', `d.allowed_actions @> ${next(JSON.stringify([context.action]))}::jsonb`);

  if (!requester.authorizedScope.includes(WILDCARD_SCOPE)) {
    const scope = [...requester.authorizedScope].sort();
    add('scope_covered', `d.scope_identifiers <@ ${next(JSON.stringify(scope))}::jsonb`);
  }

  if (context.dedicatedApprovals.length === 0) {
    add('dedicated_access_satisfied', 'd.dedicated_access_required = false');
  } else {
    const approvals = context.dedicatedApprovals.map((id) => next(id)).join(', ');
    add('dedicated_access_satisfied', `(d.dedicated_access_required = false OR d.artifact_id IN (${approvals}))`);
  }

  const declaredGroups = Object.keys(context.combinationLimits).sort();
  add('combination_groups_declared', `d.combination_groups <@ ${next(JSON.stringify(declaredGroups))}::jsonb`);
  for (const group of exhaustedGroups(requester, context.combinationLimits)) {
    add('combination_budget_available', `NOT (d.combination_groups @> ${next(JSON.stringify([group]))}::jsonb)`);
  }

  return {
    sql: conditions.map((condition) => condition.sql).join('\n  AND '),
    parameters,
    conditions,
    deniedConditions: [],
    admitsNothing: false,
    requiresRevalidation: false,
  };
}
