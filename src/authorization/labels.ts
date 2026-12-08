import { CLASSIFICATION_RANK, CLASSIFICATIONS, type Classification } from './vocabulary.ts';

// ACC-01 Move 69, the deterministic half of grade-at-write. A label is the
// sensitivity level of one artifact. Code computes the floor from the
// inputs; a writer may only raise it. No model output takes part here.

export const DEFAULT_LABEL: Classification = 'internal';

// Move 168: what may cross the account boundary. Mana sends content to two
// services outside its own account, Bedrock for embeddings, summaries and
// answers and TypeSafe for judgments, and until 2026-09-22 the sensitivity
// label governed who could read a record inside Mana and governed nothing
// about where its bytes went: both records the dev tenant marked confidential
// had already been embedded. The ceiling is code, not configuration, because
// a label that a deployment can lower is not a label.
//
// `internal` is the default every unlabelled artifact reads as, so the rule
// is that ordinary knowledge leaves and anything a writer or a detector
// raised above it does not. Raising the ceiling is a product decision and a
// change to this constant, which one test names.
export const EGRESS_CEILING: Classification = 'internal';

export function mayLeaveAccount(classification: Classification | null | undefined): boolean {
  // An unknown clearance never leaves. The absence of a label row is already
  // resolved to the default in SQL, where the projection computes
  // required_clearance, so a value that arrives here undefined means the code
  // path that built it never read one, not that the record is ordinary. That
  // was a real hole on 2026-09-23: the hybrid query did not select the
  // clearance, the hosted function serves that query, and every hit it
  // returned read as internal. Denying when policy data is absent is the
  // project's rule; this is where it applies to egress.
  if (classification === null || classification === undefined) return false;
  return CLASSIFICATION_RANK[classification] <= CLASSIFICATION_RANK[EGRESS_CEILING];
}

// Move 171: a label nobody in the tenant can read is a record written into a
// hole. Every hosted grant carries an acting agent and an agent grant is
// refused restricted clearance, so a restricted memory could be stored on the
// hosted store and then read by nobody, with nothing said at write time. The
// write now fails closed and names the clearance it would need, which is the
// project's rule: deny when the policy data cannot support the operation.
export function readableAtWrite(
  fieldClearance: Readonly<Record<string, { readonly maximumClassification: Classification }>>,
  label: Classification,
): boolean {
  const positions = Object.values(fieldClearance);
  if (positions.length === 0) return false;
  return positions.some((position) => CLASSIFICATION_RANK[position.maximumClassification] >= CLASSIFICATION_RANK[label]);
}

export type FloorLabelInput = {
  // Labels of the artifacts this one derives from (evidence, parents).
  readonly sourceLabels: readonly Classification[];
  // A label the writer asks for; it can only raise the floor.
  readonly requested?: Classification;
  // Deterministic detector counts over the content.
  readonly credentialCandidates?: number;
};

export type FloorLabel = {
  readonly classification: Classification;
  // Which input set the floor; recorded with the label for the audit trail.
  readonly source: 'default' | 'inherited' | 'requested' | 'detector';
};

export function isClassification(value: string): value is Classification {
  return (CLASSIFICATIONS as readonly string[]).includes(value);
}

function higher(first: Classification, second: Classification): Classification {
  return CLASSIFICATION_RANK[first] >= CLASSIFICATION_RANK[second] ? first : second;
}

// The floor is the highest of the default, every source label, the
// writer's request, and the detector verdict. Ties resolve toward the
// earliest cause in that order, so an inherited label is reported as
// inherited even when the writer asked for the same level.
export function floorLabel(input: FloorLabelInput): FloorLabel {
  let held: FloorLabel = { classification: DEFAULT_LABEL, source: 'default' };
  for (const label of input.sourceLabels) {
    if (CLASSIFICATION_RANK[label] > CLASSIFICATION_RANK[held.classification]) {
      held = { classification: label, source: 'inherited' };
    }
  }
  if (input.requested !== undefined
    && CLASSIFICATION_RANK[input.requested] > CLASSIFICATION_RANK[held.classification]) {
    held = { classification: input.requested, source: 'requested' };
  }
  // A credential candidate never belongs in the store at all; the content
  // checks reject it earlier. If one reaches this point, the floor is the
  // top level so that no agent, group, or link can read it.
  if ((input.credentialCandidates ?? 0) > 0 && held.classification !== 'restricted') {
    held = { classification: 'restricted', source: 'detector' };
  }
  return held;
}

export function labelRank(label: Classification): number {
  return CLASSIFICATION_RANK[label];
}

export function higherLabel(first: Classification, second: Classification): Classification {
  return higher(first, second);
}

// Restricted stays human-only: an audience wider than named principals is
// refused at the top level. Private and explicit segment lists name their
// readers; the tenant and organization nodes do not. The caller decides
// `reachesTenantOrOrgNode` from the resolved segment ids, not the request.
export function labelAllowsAudience(label: Classification, audienceKind: 'private' | 'tenant' | 'segments', reachesTenantOrOrgNode: boolean): boolean {
  if (label !== 'restricted') return true;
  return audienceKind === 'private' || (audienceKind === 'segments' && !reachesTenantOrOrgNode);
}
