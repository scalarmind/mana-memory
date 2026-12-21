import assert from 'node:assert/strict';
import { test } from 'node:test';
import { grantIsActive, validateGrantNarrowing, type Grant } from '../src/authorization/grants.ts';

function grant(overrides: Partial<Grant> = {}): Grant {
  return {
    grantId: 'grant-1',
    principalId: 'principal-1',
    actingAgent: null,
    delegationRoot: 'principal-1',
    allowedActions: ['search', 'get'],
    scopes: ['team-a', 'team-b'],
    fieldClearance: { finance: { maximumClassification: 'confidential', breadth: 4 } },
    obligations: ['no_export'],
    issuedAt: '2026-08-17T09:00:00.000Z',
    expiresAt: '2026-08-17T11:00:00.000Z',
    policyEpoch: 1n,
    revoked: false,
    ...overrides,
  };
}

test('A child grant can only narrow held authority.', () => {
  const child = grant({
    grantId: 'grant-2',
    allowedActions: ['search'],
    scopes: ['team-a'],
    fieldClearance: { finance: { maximumClassification: 'internal', breadth: 2 } },
    obligations: ['no_export', 'no_quoting'],
    expiresAt: '2026-08-17T10:30:00.000Z',
  });
  assert.deepEqual(validateGrantNarrowing(grant(), child), []);
  assert.deepEqual(validateGrantNarrowing(child, grant()), [
    'actions_widened', 'clearance_widened:finance', 'expiry_widened',
    'obligation_removed', 'scopes_widened',
  ]);
});

test('A revoked, expired, or stale grant is not active.', () => {
  assert.equal(grantIsActive(grant(), '2026-08-17T10:00:00.000Z', 1n), true);
  assert.equal(grantIsActive(grant({ revoked: true }), '2026-08-17T10:00:00.000Z', 1n), false);
  assert.equal(grantIsActive(grant(), '2026-08-17T11:00:00.000Z', 1n), false);
  assert.equal(grantIsActive(grant(), '2026-08-17T10:00:00.000Z', 2n), false);
});
