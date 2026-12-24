import { policyEpochFromCount } from '../audit/event-ledger.ts';
import type { DatabaseClient } from '../storage/database.ts';
import { exceedsGrant } from './access-segments.ts';
import type { PolicyEpoch, RequesterVector } from './types.ts';

export type AuthorizationFacts = {
  readonly currentPolicyEpoch: PolicyEpoch;
  readonly grantRevoked: boolean;
};

export async function currentPolicyEpoch(database: DatabaseClient): Promise<PolicyEpoch> {
  const result = await database.query<{ count: number | bigint }>(
    `SELECT count(*) AS count FROM canon.event WHERE type = 'policy_epoch_advanced'`,
  );
  return policyEpochFromCount(result.rows[0]?.count ?? 0);
}

export async function authorizationFacts(
  database: DatabaseClient,
  requester: RequesterVector,
): Promise<AuthorizationFacts> {
  const epoch = await currentPolicyEpoch(database);
  const grantId = requester.identity.grantId;
  if (grantId === undefined) return { currentPolicyEpoch: epoch, grantRevoked: false };
  const result = await database.query<{ revoked_seq: number | bigint | null; scopes: unknown }>(
    'SELECT revoked_seq, scopes FROM canon.grant_record WHERE grant_id = $1', [grantId],
  );
  const row = result.rows[0];
  return {
    currentPolicyEpoch: epoch,
    grantRevoked: row === undefined || row.revoked_seq !== null || await exceedsGrant(database, requester, row.scopes),
  };
}
