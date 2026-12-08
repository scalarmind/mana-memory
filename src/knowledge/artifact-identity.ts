import { createHash } from 'node:crypto';

export const IDENTITY_FORMAT_VERSION = 1;

const dedupeDomain = `akh:dedupe:v${IDENTITY_FORMAT_VERSION}`;
const artifactIdDomain = `akh:artifact-id:v${IDENTITY_FORMAT_VERSION}`;
// Identity v2 (Move 59) scopes the artifact id and the dedupe hash to the
// tenant, so identical content in two tenants keeps two rows. The v1 form
// stays derivable so pre-move rows still deduplicate.
const dedupeDomainV2 = 'akh:dedupe:v2';
const artifactIdDomainV2 = 'akh:artifact-id:v2';
const artifactIdPrefix = 'art_';
const blobAddress = /^[0-9a-f]{64}$/;

export type DedupeMaterial = {
  readonly normalizedText: string;
  readonly authorId: string;
  readonly createdAt: string;
};

export type ArtifactIdentityInput = {
  readonly blobSha256: string;
  readonly bytes: number;
  readonly dedupe: DedupeMaterial;
  // Present derives identity v2; absent keeps the v1 form.
  readonly tenantId?: string;
};

export type ArtifactIdentity = {
  readonly artifactId: string;
  readonly blobSha256: string;
  readonly dedupeHash: string;
  readonly bytes: number;
};

export type StoredArtifactKey = {
  readonly artifactId: string;
  readonly dedupeHash: string;
  readonly blobSha256: string;
  readonly connectionId: string | null;
  readonly sourceNativeId: string | null;
};

export type ExistingArtifacts = {
  readonly byDedupeHash: StoredArtifactKey | null;
  readonly byNativeKey: StoredArtifactKey | null;
};

export type IncomingArtifact = {
  readonly identity: ArtifactIdentity;
  readonly connectionId: string | null;
  readonly sourceNativeId: string | null;
};

export type IncomingClassification =
  | { readonly outcome: 'new' }
  | {
      readonly outcome: 'duplicate';
      readonly artifactId: string;
      readonly matchedBy: 'dedupe_hash' | 'native_key';
    }
  | {
      readonly outcome: 'identity_conflict';
      readonly artifactId: string;
      readonly heldDedupeHash: string;
      readonly arrivingDedupeHash: string;
    };

export const ENTRY_LIFECYCLE_STATES = [
  'DISCOVERED',
  'QUARANTINED',
  'REVIEW_REQUIRED',
] as const;

export const PUBLISHED_LIFECYCLE_STATES = ['PUBLISHABLE', 'PUBLISHED'] as const;

export type EntryLifecycleState = typeof ENTRY_LIFECYCLE_STATES[number];
export type LifecycleState =
  | EntryLifecycleState
  | typeof PUBLISHED_LIFECYCLE_STATES[number];

export class ArtifactRuleViolation extends Error {
  override readonly name = 'ArtifactRuleViolation';
  readonly code = 'ARTIFACT_RULE_VIOLATION';
}

export function sha256Hex(input: string | Uint8Array): string {
  const hash = createHash('sha256');
  hash.update(input);
  return hash.digest('hex');
}

function frame(parts: readonly string[]): string {
  return parts.map((part) => `${part.length}:${part}`).join('|');
}

function isWellFormedUtf16(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = index + 1 < value.length ? value.charCodeAt(index + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) {
        return false;
      }
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return false;
    }
  }

  return true;
}

function assertWellFormed(field: string, value: string): void {
  if (!isWellFormedUtf16(value)) {
    throw new ArtifactRuleViolation(`${field} is not well-formed UTF-16.`);
  }
}

function assertPresent(field: string, value: string): void {
  assertWellFormed(field, value);
  if (value.length === 0) {
    throw new ArtifactRuleViolation(`${field} must not be empty.`);
  }
}

function assertDedupeMaterial(material: DedupeMaterial): void {
  assertWellFormed('normalizedText', material.normalizedText);
  assertPresent('authorId', material.authorId);
  assertPresent('createdAt', material.createdAt);
}

export function assertBlobAddress(address: string): void {
  if (!blobAddress.test(address)) {
    throw new ArtifactRuleViolation('A blob address must have 64 lowercase hexadecimal characters.');
  }
}

export function computeDedupeHash(material: DedupeMaterial, tenantId?: string): string {
  assertDedupeMaterial(material);
  return tenantId === undefined
    ? sha256Hex(frame([dedupeDomain, material.normalizedText, material.authorId, material.createdAt]))
    : sha256Hex(frame([dedupeDomainV2, tenantId, material.normalizedText, material.authorId, material.createdAt]));
}

export function deriveArtifactIdentity(input: ArtifactIdentityInput): ArtifactIdentity {
  assertBlobAddress(input.blobSha256);
  if (!Number.isSafeInteger(input.bytes) || input.bytes < 0) {
    throw new ArtifactRuleViolation('The byte count must be a nonnegative safe integer.');
  }

  const dedupeHash = computeDedupeHash(input.dedupe, input.tenantId);
  const idFrame = input.tenantId === undefined
    ? frame([artifactIdDomain, input.dedupe.normalizedText, input.dedupe.authorId, input.dedupe.createdAt])
    : frame([artifactIdDomainV2, input.tenantId, input.dedupe.normalizedText, input.dedupe.authorId, input.dedupe.createdAt]);
  return {
    artifactId: artifactIdPrefix + sha256Hex(idFrame),
    blobSha256: input.blobSha256,
    dedupeHash,
    bytes: input.bytes,
  };
}

function hasNativeKey(incoming: IncomingArtifact): boolean {
  return incoming.connectionId !== null
    && incoming.connectionId.length > 0
    && incoming.sourceNativeId !== null
    && incoming.sourceNativeId.length > 0;
}

export function classifyIncoming(
  existing: ExistingArtifacts,
  incoming: IncomingArtifact,
): IncomingClassification {
  const nativeMatch = existing.byNativeKey;

  if (nativeMatch !== null && !hasNativeKey(incoming)) {
    throw new ArtifactRuleViolation('A native-key match requires a complete native key.');
  }

  if (nativeMatch !== null && nativeMatch.dedupeHash !== incoming.identity.dedupeHash) {
    return {
      outcome: 'identity_conflict',
      artifactId: nativeMatch.artifactId,
      heldDedupeHash: nativeMatch.dedupeHash,
      arrivingDedupeHash: incoming.identity.dedupeHash,
    };
  }

  if (existing.byDedupeHash !== null) {
    return {
      outcome: 'duplicate',
      artifactId: existing.byDedupeHash.artifactId,
      matchedBy: 'dedupe_hash',
    };
  }

  if (nativeMatch !== null) {
    return {
      outcome: 'duplicate',
      artifactId: nativeMatch.artifactId,
      matchedBy: 'native_key',
    };
  }

  return { outcome: 'new' };
}

export function assertEntryState(state: LifecycleState): void {
  if ((PUBLISHED_LIFECYCLE_STATES as readonly string[]).includes(state)) {
    throw new ArtifactRuleViolation('A new artifact cannot enter in a published state.');
  }
  if (!(ENTRY_LIFECYCLE_STATES as readonly string[]).includes(state)) {
    throw new ArtifactRuleViolation(`${String(state)} is not an entry lifecycle state.`);
  }
}
