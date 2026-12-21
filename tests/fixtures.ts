import type { PredicateContext } from '../src/authorization/predicate.ts';
import type { RequesterVector } from '../src/authorization/types.ts';

export const evaluationTime = '2026-08-03T10:00:00.000Z';
export const expiryTime = '2026-08-04T10:00:00.000Z';

export function requester(overrides: Partial<RequesterVector> = {}): RequesterVector {
  return {
    identity: {
      principalId: 'principal-1',
      actingAgent: null,
      delegationRoot: 'principal-1',
    },
    tenantId: 'tenant:local',
    fieldClearance: {
      finance: { maximumClassification: 'confidential', breadth: 4 },
    },
    allowedActions: ['search', 'get', 'explain'],
    authorizedScope: ['*'],
    remainingScopeBudget: { resources: 10 },
    exposureState: {
      known: true,
      projectedCost: { resources: 1 },
      combinationGroupsConsumed: {},
    },
    expiresAt: expiryTime,
    policyEpoch: 1n,
    ...overrides,
  };
}

export function context(overrides: Partial<PredicateContext> = {}): PredicateContext {
  return {
    action: 'search',
    evaluatedAt: evaluationTime,
    currentPolicyEpoch: 1n,
    generationId: 'search-generation-1',
    grantRevoked: false,
    dedicatedApprovals: [],
    combinationLimits: {},
    parameterOffset: 2,
    ...overrides,
  };
}
