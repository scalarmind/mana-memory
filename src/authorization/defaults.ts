import type { RequesterVector } from './types.ts';
import type { Classification } from './vocabulary.ts';

export const DEFAULT_LOCAL_FIELD_CLEARANCE: RequesterVector['fieldClearance'] = Object.freeze({
  web_pages: Object.freeze({ maximumClassification: 'internal', breadth: 100 }),
  x_bookmarks: Object.freeze({ maximumClassification: 'internal', breadth: 100 }),
  local_files: Object.freeze({ maximumClassification: 'internal', breadth: 10_000 }),
  agent_memory: Object.freeze({ maximumClassification: 'internal', breadth: 100 }),
  project_records: Object.freeze({ maximumClassification: 'internal', breadth: 10_000 }),
  skills: Object.freeze({ maximumClassification: 'internal', breadth: 1_000 }),
});

// The default field clearance raised to one classification in every field.
// A grant issued for a role reads that level; an agent grant still cannot
// hold restricted (grantPrincipalAccess refuses it).
export function fieldClearanceAt(maximumClassification: Classification): RequesterVector['fieldClearance'] {
  return Object.freeze(Object.fromEntries(
    Object.entries(DEFAULT_LOCAL_FIELD_CLEARANCE).map(([field, position]) => [
      field, Object.freeze({ ...position, maximumClassification }),
    ]),
  ));
}
