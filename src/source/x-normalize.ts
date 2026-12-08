// Mana Memory: this module stands in for a module of the hosted service.
// It keeps the names the open modules import and gives the one-person behavior.
// Mana Memory has no X connector; capture never receives an X item.
import type { CanonicalDocument } from '../knowledge/document.ts';
import type { DedupeMaterial } from '../knowledge/artifact-identity.ts';
import type { EdgeType } from '../knowledge/provenance.ts';

export type XArtifactRelation = {
  readonly type: Extract<EdgeType, 'reposts' | 'quotes' | 'replies_to' | 'attached_to'>;
  readonly targetNativeId: string;
};

export type NormalizedXArtifact = {
  readonly nativeId: string;
  readonly bytes: Uint8Array;
  readonly body: string;
  readonly dedupe: DedupeMaterial;
  readonly nativeMetadata: Readonly<Record<string, unknown>>;
  readonly documentInput: Omit<CanonicalDocument, 'documentId' | 'artifactId'>;
  readonly role: 'bookmarked' | 'expansion_target';
  readonly relations: readonly XArtifactRelation[];
  readonly nativeSensitive: boolean;
  readonly contentType: 'application/json';
};
