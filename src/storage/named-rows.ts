// One row of `table` for each value of the column `artifact`, by the index
// of artifact_id. A store right after a large import has no planner
// statistics, or old ones, and row-level security adds a tenant condition
// that the planner then takes for one row. It joined the tables from the
// wrong side, or searched the whole list of named artifacts again for each
// row of the store: at 10,000 notes the check of 5,000 took 44 s (issue
// #1368). OFFSET 0 keeps the read of one artifact apart, so the planner has
// no other order to choose.
export type ArtifactTable =
  | 'canon.artifact' | 'canon.document_version' | 'canon.policy_exposure' | 'canon.artifact_label'
  | 'derived.search_document' | 'derived.document_link_state';

export function rowOfArtifactSql(table: ArtifactTable, artifact: string, where?: string): string {
  return `LATERAL (SELECT * FROM ${table} one
        WHERE one.artifact_id = ${artifact}${where === undefined ? '' : ` AND ${where}`} OFFSET 0)`;
}

// The rows of `table` for the artifacts in the text[] parameter `ids`.
export function namedRowsSql(table: ArtifactTable, ids: string, where?: string): string {
  return `(SELECT held.* FROM unnest(${ids}::text[]) AS named(artifact_id)
        CROSS JOIN ${rowOfArtifactSql(table, 'named.artifact_id', where)} held)`;
}
