import type { AuthorizationAction, Classification } from './vocabulary.ts';

export type PolicyEpoch = bigint;

export type VectorIdentity = {
  readonly principalId: string;
  readonly actingAgent: string | null;
  readonly delegationRoot: string;
  readonly grantId?: string;
};

export type ClearancePosition = {
  readonly maximumClassification: Classification;
  readonly breadth: number;
};

export type ExposureState =
  | {
      readonly known: true;
      readonly projectedCost: Readonly<Record<string, number>>;
      readonly combinationGroupsConsumed: Readonly<Record<string, number>>;
    }
  | {
      readonly known: false;
      readonly reason: string;
    };

export type RequesterVector = {
  readonly identity: VectorIdentity;
  readonly tenantId: string;
  readonly fieldClearance: Readonly<Record<string, ClearancePosition>>;
  readonly allowedActions: readonly AuthorizationAction[];
  readonly authorizedScope: readonly string[];
  readonly remainingScopeBudget: Readonly<Record<string, number>>;
  readonly exposureState: ExposureState;
  readonly expiresAt: string;
  readonly policyEpoch: PolicyEpoch;
};
