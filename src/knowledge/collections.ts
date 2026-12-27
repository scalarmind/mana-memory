import { sha256Hex } from './artifact-identity.ts';
import { appendEvent, lockTenantLedger } from '../storage/repository.ts';
import type { DatabaseClient } from '../storage/database.ts';

export type KnowledgeCollection = {
  readonly collectionId: string;
  readonly name: string;
  readonly parentCollectionId: string | null;
};

const collectionIdPattern = /^col_[0-9a-f]{24}$/u;

export function collectionName(value: string): string {
  const name = value.trim().normalize('NFC');
  if (name === '' || name.length > 120 || /[\u0000-\u001f\u007f]/u.test(name)) {
    throw new Error('The collection name must contain from 1 through 120 safe characters.');
  }
  return name;
}

export function collectionId(name: string, parentCollectionId: string | null): string {
  const normalized = collectionName(name);
  if (parentCollectionId !== null && !collectionIdPattern.test(parentCollectionId)) {
    throw new Error('The parent collection identifier is not valid.');
  }
  return `col_${sha256Hex(`akh:collection:v1:${parentCollectionId ?? ''}\u0000${normalized}`).slice(0, 24)}`;
}

export async function createCollection(input: {
  readonly database: { transaction<T>(callback: (transaction: import('../storage/database.ts').DatabaseTransaction) => Promise<T>): Promise<T> };
  readonly name: string;
  readonly parentCollectionId?: string;
  readonly actorPrincipal: string;
  readonly now: string;
}): Promise<KnowledgeCollection & { readonly created: boolean }> {
  const name = collectionName(input.name);
  const parent = input.parentCollectionId ?? null;
  const id = collectionId(name, parent);
  return input.database.transaction(async (transaction) => {
    // The read and the insert run under the ledger lock, so a second creator
    // waits and then finds the row.
    await lockTenantLedger(transaction);
    if (parent !== null) {
      const held = await transaction.query<{ collection_id: string }>(
        `SELECT collection_id FROM canon.collection
         WHERE collection_id = $1 AND archived_seq IS NULL`, [parent],
      );
      if (held.rows.length === 0) throw new Error('The parent collection is not available.');
    }
    const existing = await transaction.query<{ collection_id: string }>(
      'SELECT collection_id FROM canon.collection WHERE collection_id = $1 AND archived_seq IS NULL', [id],
    );
    if (existing.rows.length > 0) {
      return { collectionId: id, name, parentCollectionId: parent, created: false };
    }
    const event = await appendEvent(transaction, {
      type: 'collection_created', payload: { collection_id: id, name, parent_collection_id: parent },
      recordedAt: input.now, validFrom: input.now, actorPrincipal: input.actorPrincipal,
      actorAgent: null, policyEpoch: 1n,
    });
    await transaction.query(
      `INSERT INTO canon.collection(collection_id, name, parent_collection_id, created_seq)
       VALUES ($1, $2, $3, $4)`, [id, name, parent, event.sequence],
    );
    return { collectionId: id, name, parentCollectionId: parent, created: true };
  });
}

export async function addCollectionMember(input: {
  readonly database: { transaction<T>(callback: (transaction: import('../storage/database.ts').DatabaseTransaction) => Promise<T>): Promise<T> };
  readonly collectionId: string;
  readonly artifactId: string;
  readonly actorPrincipal: string;
  readonly now: string;
}): Promise<{ readonly added: boolean }> {
  if (!collectionIdPattern.test(input.collectionId)) throw new Error('The collection identifier is not valid.');
  return input.database.transaction(async (transaction) => {
    await lockTenantLedger(transaction);
    const collection = await transaction.query<{ collection_id: string }>(
      'SELECT collection_id FROM canon.collection WHERE collection_id = $1 AND archived_seq IS NULL',
      [input.collectionId],
    );
    if (collection.rows.length === 0) throw new Error('The collection is not available.');
    const artifact = await transaction.query<{ artifact_id: string }>(
      `SELECT artifact_id FROM canon.artifact
       WHERE artifact_id = $1 AND deleted_seq IS NULL AND lifecycle_state = 'PUBLISHED'`, [input.artifactId],
    );
    if (artifact.rows.length === 0) throw new Error('The artifact is not available.');
    const existing = await transaction.query<{ added_seq: number | bigint }>(
      `SELECT added_seq FROM canon.collection_membership
       WHERE collection_id = $1 AND artifact_id = $2 AND removed_seq IS NULL`,
      [input.collectionId, input.artifactId],
    );
    if (existing.rows.length > 0) return { added: false };
    const event = await appendEvent(transaction, {
      type: 'collection_membership_added',
      payload: { collection_id: input.collectionId, artifact_id: input.artifactId },
      recordedAt: input.now, validFrom: input.now, actorPrincipal: input.actorPrincipal,
      actorAgent: null, policyEpoch: 1n,
    });
    await transaction.query(
      `INSERT INTO canon.collection_membership(collection_id, artifact_id, added_seq)
       VALUES ($1, $2, $3)`, [input.collectionId, input.artifactId, event.sequence],
    );
    return { added: true };
  });
}

export async function removeCollectionMember(input: {
  readonly database: { transaction<T>(callback: (transaction: import('../storage/database.ts').DatabaseTransaction) => Promise<T>): Promise<T> };
  readonly collectionId: string;
  readonly artifactId: string;
  readonly actorPrincipal: string;
  readonly now: string;
}): Promise<{ readonly removed: boolean }> {
  if (!collectionIdPattern.test(input.collectionId)) throw new Error('The collection identifier is not valid.');
  return input.database.transaction(async (transaction) => {
    const existing = await transaction.query<{ added_seq: number | bigint }>(
      `SELECT added_seq FROM canon.collection_membership
       WHERE collection_id = $1 AND artifact_id = $2 AND removed_seq IS NULL`,
      [input.collectionId, input.artifactId],
    );
    const held = existing.rows[0];
    if (held === undefined) return { removed: false };
    const event = await appendEvent(transaction, {
      type: 'collection_membership_removed',
      payload: { collection_id: input.collectionId, artifact_id: input.artifactId },
      recordedAt: input.now, validFrom: input.now, actorPrincipal: input.actorPrincipal,
      actorAgent: null, policyEpoch: 1n,
    });
    await transaction.query(
      `UPDATE canon.collection_membership SET removed_seq = $4
       WHERE collection_id = $1 AND artifact_id = $2 AND added_seq = $3 AND removed_seq IS NULL`,
      [input.collectionId, input.artifactId, held.added_seq, event.sequence],
    );
    return { removed: true };
  });
}

export async function listCollections(database: DatabaseClient): Promise<readonly KnowledgeCollection[]> {
  const rows = await database.query<{
    collection_id: string; name: string; parent_collection_id: string | null;
  }>(`SELECT collection_id, name, parent_collection_id FROM canon.collection
      WHERE archived_seq IS NULL ORDER BY parent_collection_id NULLS FIRST, name, collection_id`);
  return rows.rows.map((row) => ({
    collectionId: row.collection_id, name: row.name, parentCollectionId: row.parent_collection_id,
  }));
}

export async function listArtifactCollections(
  database: DatabaseClient,
  artifactId: string,
): Promise<readonly KnowledgeCollection[]> {
  if (!/^art_[0-9a-f]{64}$/u.test(artifactId)) throw new Error('The artifact identifier is not valid.');
  const rows = await database.query<{
    collection_id: string; name: string; parent_collection_id: string | null;
  }>(`SELECT collection.collection_id, collection.name, collection.parent_collection_id
      FROM canon.collection collection
      JOIN canon.collection_membership membership
        ON membership.collection_id = collection.collection_id
      WHERE membership.artifact_id = $1 AND membership.removed_seq IS NULL
        AND collection.archived_seq IS NULL
      ORDER BY collection.parent_collection_id NULLS FIRST, collection.name, collection.collection_id`,
  [artifactId]);
  return rows.rows.map((row) => ({ collectionId: row.collection_id,
    name: row.name, parentCollectionId: row.parent_collection_id }));
}

export async function resolveCollectionScope(
  database: DatabaseClient,
  requestedCollectionIds: readonly string[],
): Promise<readonly string[]> {
  const requested = [...new Set(requestedCollectionIds)];
  if (requested.length === 0) return [];
  if (requested.some((id) => !collectionIdPattern.test(id))) {
    throw new Error('A collection identifier is not valid.');
  }
  const held = await database.query<{ collection_id: string }>(
    `SELECT collection_id FROM canon.collection
     WHERE collection_id = ANY($1::text[]) AND archived_seq IS NULL`, [requested],
  );
  if (held.rows.length !== requested.length) throw new Error('A collection is not available.');
  const descendants = await database.query<{ collection_id: string }>(
    `WITH RECURSIVE selected(collection_id) AS (
       SELECT collection_id FROM canon.collection
       WHERE collection_id = ANY($1::text[]) AND archived_seq IS NULL
       UNION
       SELECT child.collection_id FROM canon.collection child
       JOIN selected parent ON child.parent_collection_id = parent.collection_id
       WHERE child.archived_seq IS NULL
     ) SELECT collection_id FROM selected ORDER BY collection_id`, [requested],
  );
  return descendants.rows.map((row) => row.collection_id);
}
