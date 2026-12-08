// Mana Memory: this module stands in for a module of the hosted service.
// It keeps the names the open modules import and gives the one-person behavior.
// Mana Memory holds two audiences: the person's private segment and the tenant
// segment, which reaches the same person. A named segment audience is refused
// (docs/LOCAL-EDITION.md, AudiencePolicy).
import {
  privateSegmentId, privateSegmentName, TENANT_SEGMENT_NAME, tenantSegmentId,
} from './access-segments.ts';
import type { RequesterVector } from './types.ts';

export type MemoryAudience = 'private' | 'tenant' | readonly string[];

// Key families that exist to be shared default to the tenant audience.
const TENANT_DEFAULT_KEY_PREFIXES = ['config/', 'highlight/', 'learning/'] as const;

export function defaultAudienceFor(memoryKey: string | undefined): 'private' | 'tenant' {
  if (memoryKey === undefined) return 'private';
  return TENANT_DEFAULT_KEY_PREFIXES.some((prefix) => memoryKey.startsWith(prefix)) ? 'tenant' : 'private';
}

export type ResolvedAudience = {
  readonly kind: 'private' | 'tenant' | 'segments';
  readonly segmentIds: readonly string[];
  readonly ensureSegments: readonly { readonly segmentId: string; readonly name: string }[];
};

export function resolveAudience(input: {
  readonly audience?: MemoryAudience;
  readonly memoryKey?: string;
  readonly requester: RequesterVector;
}): ResolvedAudience {
  const principalId = input.requester.identity.principalId;
  const audience = input.audience ?? defaultAudienceFor(input.memoryKey);
  if (audience === 'private') {
    return {
      kind: 'private', segmentIds: [privateSegmentId(principalId)],
      ensureSegments: [{ segmentId: privateSegmentId(principalId), name: privateSegmentName(principalId) }],
    };
  }
  if (audience === 'tenant') {
    return {
      kind: 'tenant', segmentIds: [tenantSegmentId()],
      ensureSegments: [{ segmentId: tenantSegmentId(), name: TENANT_SEGMENT_NAME }],
    };
  }
  throw new Error('The memory audience is not available.');
}
