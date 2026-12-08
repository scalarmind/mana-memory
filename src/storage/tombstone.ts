// Move 138. `buildAuthorizationPredicate` carries `a.deleted_seq IS NULL`, so
// search, the library tree, reads, block search, standing context and families
// all honour a tombstone the moment one is written. A handful of queries read
// `canon.memory_record` without joining the artifact at all — the counts on the
// account page, the billed count, the contribution roster, the organization
// taxonomy, and the head a memory key currently points at. Each needs the same
// clause, and a clause spelled five ways is a clause that drifts.
//
// The argument is a column expression written in this repository, never input.
export function notDeleted(artifactIdColumn: string): string {
  return `EXISTS (
    SELECT 1 FROM canon.artifact tombstone
     WHERE tombstone.artifact_id = ${artifactIdColumn} AND tombstone.deleted_seq IS NULL)`;
}
