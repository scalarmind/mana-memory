// Why a version replaced the one before it (2026-12-28). The reason of a
// change often names the old value, and a version keeps its own readers. So a
// reason is told only to a requester who may read both versions of the change
// and holds the history action. To anybody else the version looks like a first
// one: no reason, no prior, and no word that something is closed.
import type { RequesterVector } from '../authorization/types.ts';
import { readableArtifactIds } from '../search/read.ts';
import type { DatabaseClient } from '../storage/database.ts';
import { MEMORY_STATES } from './explicit.ts';

export type VersionChange = { readonly version: string; readonly replaced: string };

// The rule. `readable` holds an earlier version to its own authorization and
// to that of its current head (#1425).
export function changeIsOpen(
  requester: Pick<RequesterVector, 'allowedActions'>, change: VersionChange, readable: (id: string) => boolean,
): boolean {
  return requester.allowedActions.includes('history') && readable(change.version) && readable(change.replaced);
}

// Of a list of memories, those whose reason and prior this requester may read.
// `collectionIds` is the bound of a connection: it holds for the version
// before as for the record.
export async function openChanges(input: {
  readonly database: DatabaseClient; readonly requester: RequesterVector; readonly now: string;
  readonly artifactIds: readonly string[]; readonly collectionIds?: readonly string[];
}): Promise<ReadonlySet<string>> {
  const { database, requester, artifactIds, collectionIds } = input;
  if (artifactIds.length === 0 || !requester.allowedActions.includes('history')) return new Set();
  const changes = (await database.query<VersionChange>(
    `SELECT artifact_id AS version, prior_artifact_id AS replaced FROM canon.memory_record
      WHERE artifact_id = ANY($1::text[]) AND prior_artifact_id IS NOT NULL`, [[...artifactIds]])).rows;
  if (changes.length === 0) return new Set();
  const sought = [...new Set(changes.flatMap((change) => [change.version, change.replaced]))];
  const readable = await readableArtifactIds({ database, artifactIds: sought, requester, evaluatedAt: input.now, memoryStates: MEMORY_STATES });
  const inBound = collectionIds === undefined ? readable : new Set((await database.query<{ artifact_id: string }>(
    `SELECT artifact_id FROM canon.collection_membership
      WHERE artifact_id = ANY($1::text[]) AND removed_seq IS NULL AND collection_id = ANY($2::text[])`,
    [[...readable], [...collectionIds]])).rows.map((row) => row.artifact_id));
  return new Set(changes.filter((change) => changeIsOpen(requester, change, (id) => inBound.has(id))).map((change) => change.version));
}

// One version with its reason, or with none.
export function withOpenReason<T extends { readonly artifactId: string; readonly changeReason: string | null }>(version: T, open: ReadonlySet<string>): T {
  return open.has(version.artifactId) ? version : { ...version, changeReason: null };
}
