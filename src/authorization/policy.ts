import {
  CLASSIFICATION_RANK,
  type AuthorizationAction,
  type Classification,
  type Obligation,
} from './vocabulary.ts';

export type ResourcePolicy = {
  readonly classification: Classification;
  readonly allowedActions: readonly AuthorizationAction[];
  readonly scopes: readonly string[];
  readonly obligations: readonly Obligation[];
  readonly dedicatedAccessRequired: boolean;
};

function restrictiveClassification(first: Classification, second: Classification): Classification {
  return CLASSIFICATION_RANK[first] >= CLASSIFICATION_RANK[second] ? first : second;
}

function intersectScopes(first: readonly string[], second: readonly string[]): readonly string[] {
  if (first.includes('*')) return [...new Set(second)].sort();
  if (second.includes('*')) return [...new Set(first)].sort();
  return [...new Set(first.filter((scope) => second.includes(scope)))].sort();
}

export function composeResourcePolicy(
  platform: ResourcePolicy,
  native: ResourcePolicy | null,
): ResourcePolicy | null {
  if (native === null) return null;
  return {
    classification: restrictiveClassification(platform.classification, native.classification),
    allowedActions: platform.allowedActions.filter((action) => native.allowedActions.includes(action)),
    scopes: intersectScopes(platform.scopes, native.scopes),
    obligations: [...new Set([...platform.obligations, ...native.obligations])].sort(),
    dedicatedAccessRequired: platform.dedicatedAccessRequired || native.dedicatedAccessRequired,
  };
}
