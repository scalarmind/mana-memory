export const LOGICAL_OPERATIONS = [
  'search',
  'get',
  'add',
  'update',
  'correct',
  'request_access',
  'review_access',
  'delete',
  'history',
  'explain',
] as const;

export type LogicalOperation = typeof LOGICAL_OPERATIONS[number];

export const RESPONSE_ACTIONS = ['export', 'persist', 'quote', 'delegate'] as const;

export type ResponseAction = typeof RESPONSE_ACTIONS[number];

export const AUTHORIZATION_ACTIONS = [
  ...LOGICAL_OPERATIONS,
  ...RESPONSE_ACTIONS,
] as const;

export type AuthorizationAction = typeof AUTHORIZATION_ACTIONS[number];

export const CLASSIFICATIONS = [
  'public',
  'internal',
  'confidential',
  'restricted',
] as const;

export type Classification = typeof CLASSIFICATIONS[number];

export const CLASSIFICATION_RANK: Readonly<Record<Classification, number>> = {
  public: 0,
  internal: 1,
  confidential: 2,
  restricted: 3,
};

export const OBLIGATIONS = [
  'no_export',
  'no_persistence',
  'no_quoting',
  'no_downstream_delegation',
] as const;

export type Obligation = typeof OBLIGATIONS[number];

export const OBLIGATION_ACTION: Readonly<Record<Obligation, ResponseAction>> = {
  no_export: 'export',
  no_persistence: 'persist',
  no_quoting: 'quote',
  no_downstream_delegation: 'delegate',
};

const authorizationActionSet: ReadonlySet<string> = new Set(AUTHORIZATION_ACTIONS);
const obligationSet: ReadonlySet<string> = new Set(OBLIGATIONS);

export function isAuthorizationAction(value: string): value is AuthorizationAction {
  return authorizationActionSet.has(value);
}

export function isObligation(value: string): value is Obligation {
  return obligationSet.has(value);
}
