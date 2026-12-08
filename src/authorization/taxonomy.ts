// Mana Memory: this module stands in for a module of the hosted service.
// It keeps the names the open modules import and gives the one-person behavior.
// Mana Memory has no organization tree: the tenant segment is the only wide
// audience, and it reaches the one person.
import type { DatabaseClient, DatabaseTransaction } from '../storage/database.ts';
import { lockTenantLedger } from '../storage/repository.ts';
import { tenantSegmentId } from './access-segments.ts';

export const ORG_TAXONOMY_MEMORY_KEY = 'config/org/taxonomy';

export class RestrictedWideningError extends Error {
  constructor() {
    super('The memory audience is not available.');
  }
}

export async function audienceReachesTenantOrOrgNode(
  _database: DatabaseClient,
  segmentIds: readonly string[],
): Promise<boolean> {
  return segmentIds.includes(tenantSegmentId());
}

// A memory may not carry restricted source text to a wider audience.
export async function refuseRestrictedSourceAudience(database: DatabaseClient, sourceArtifactId: string): Promise<void> {
  const segmentIds = (await database.query<{ segment_id: string }>(
    `SELECT segment_id FROM canon.artifact_access_segment
      WHERE artifact_id = $1 AND replaced_seq IS NULL`,
    [sourceArtifactId],
  )).rows.map((row) => row.segment_id);
  if (segmentIds.length === 0 || await audienceReachesTenantOrOrgNode(database, segmentIds)) {
    throw new RestrictedWideningError();
  }
}

export async function refuseRestrictedWidening(
  transaction: DatabaseTransaction,
  input: {
    readonly segmentIds: readonly string[];
    readonly moved: { readonly artifactId: string } | { readonly connectionId: string };
  },
): Promise<void> {
  if (!await audienceReachesTenantOrOrgNode(transaction, input.segmentIds)) return;
  await lockTenantLedger(transaction);
  const moved = 'artifactId' in input.moved
    ? { sql: 'SELECT $1::text AS artifact_id', value: input.moved.artifactId }
    : {
      sql: `SELECT artifact.artifact_id FROM canon.artifact artifact
             WHERE artifact.connection_id = $1
               AND NOT EXISTS (SELECT 1 FROM canon.artifact_access_segment binding
                                WHERE binding.artifact_id = artifact.artifact_id AND binding.replaced_seq IS NULL)`,
      value: input.moved.connectionId,
    };
  const restricted = await transaction.query<{ artifact_id: string }>(
    `WITH moved AS (${moved.sql})
     SELECT label.artifact_id FROM canon.artifact_label label
      WHERE label.classification = 'restricted'
        AND (label.artifact_id IN (SELECT artifact_id FROM moved)
          OR EXISTS (SELECT 1 FROM canon.memory_record memory
                      WHERE memory.artifact_id = label.artifact_id
                        AND memory.source_artifact_id IN (SELECT artifact_id FROM moved)))
      LIMIT 1`,
    [moved.value],
  );
  if (restricted.rows.length > 0) throw new RestrictedWideningError();
}
