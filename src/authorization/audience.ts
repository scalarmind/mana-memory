// Mana Memory: this module stands in for a module of the hosted service.
// It keeps the names the open modules import and gives the one-person behavior.
// Mana Memory holds two audiences: the person's private segment and the tenant
// segment, which reaches the same person. A named segment audience is refused
// (docs/LOCAL-EDITION.md, AudiencePolicy).
import {
  privateSegmentId, privateSegmentName, TENANT_SEGMENT_NAME, tenantSegmentId,
} from './access-segments.ts';
import type { RequesterVector } from './types.ts';

export type MemoryAudience = 'private' | 'tenant' | `team:${string}` | readonly string[];

// One person has no team, so resolveAudience refuses a team name and nothing throws this.
export class TeamNameRefusal extends Error {}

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

export type AudienceChange = 'widened' | 'narrowed' | 'changed';

// What a new audience does to the readers of a record; null when it is the same.
export function audienceChange(
  prior: readonly string[], next: readonly string[], writerPrincipal: string,
): AudienceChange | null {
  if (prior.length === next.length && prior.every((id) => next.includes(id))) return null;
  if (prior.length !== 1 || next.length !== 1) return 'changed';
  if (next[0] === tenantSegmentId()) return 'widened';
  return next[0] === privateSegmentId(writerPrincipal) ? 'narrowed' : 'changed';
}

// Who reads a record, in the words that an agent tells the person.
// One person reads every label here.
export function readersInWords(segmentIds: readonly string[], writerPrincipal: string, _label: unknown, _names?: unknown, _alone?: boolean): string {
  if (segmentIds.includes(privateSegmentId(writerPrincipal))) return 'only you';
  return segmentIds.includes(tenantSegmentId()) ? 'you, in each agent of this store' : 'not known';
}

// One person reads this store, so no write takes a record away from another.
export function takesReadersAway(_prior: readonly string[], _next: readonly string[], _writerPrincipal: string): boolean {
  return false;
}
