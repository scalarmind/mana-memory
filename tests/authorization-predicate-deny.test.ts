import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildAuthorizationPredicate, FALSE_PREDICATE } from '../src/authorization/predicate.ts';
import { context, requester } from './fixtures.ts';

test('A failed request condition returns the false predicate.', () => {
  const cases = [
    {
      name: 'The action is not permitted.',
      result: buildAuthorizationPredicate(
        requester({ allowedActions: ['get'] }),
        context(),
      ),
      denied: ['action_permitted'],
    },
    {
      name: 'A blank tenant denies.',
      result: buildAuthorizationPredicate(
        requester({ tenantId: '' }),
        context(),
      ),
      denied: ['tenant_bound'],
    },
    {
      name: 'A missing tenant denies.',
      result: buildAuthorizationPredicate(
        requester({ tenantId: undefined as unknown as string }),
        context(),
      ),
      denied: ['tenant_bound'],
    },
    {
      name: 'The exposure state is not known.',
      result: buildAuthorizationPredicate(
        requester({ exposureState: { known: false, reason: 'No exposure record exists.' } }),
        context(),
      ),
      denied: ['exposure_within_budget'],
    },
    {
      name: 'The exposure cost exceeds the budget.',
      result: buildAuthorizationPredicate(
        requester({ remainingScopeBudget: { resources: 0 } }),
        context(),
      ),
      denied: ['exposure_within_budget'],
    },
    {
      name: 'The grant is expired.',
      result: buildAuthorizationPredicate(
        requester(),
        context({ evaluatedAt: '2026-08-05T10:00:00.000Z' }),
      ),
      denied: ['grant_active'],
    },
    {
      name: 'The grant is revoked.',
      result: buildAuthorizationPredicate(requester(), context({ grantRevoked: true })),
      denied: ['grant_active'],
    },
    {
      name: 'The grant expiry is not valid.',
      result: buildAuthorizationPredicate(requester({ expiresAt: 'tomorrow' }), context()),
      denied: ['grant_active'],
    },
    {
      name: 'The policy epoch is not current.',
      result: buildAuthorizationPredicate(requester(), context({ currentPolicyEpoch: 2n })),
      denied: ['policy_epoch_current'],
    },
    {
      name: 'The requester has no field clearance.',
      result: buildAuthorizationPredicate(requester({ fieldClearance: {} }), context()),
      denied: ['field_clearance_sufficient'],
    },
    {
      name: 'The combination limit is not valid.',
      result: buildAuthorizationPredicate(requester(), context({ combinationLimits: { a: -1 } })),
      denied: ['combination_limits_valid'],
    },
    {
      name: 'The parameter offset is not valid.',
      result: buildAuthorizationPredicate(requester(), context({ parameterOffset: 0 })),
      denied: ['parameter_offset_valid'],
    },
  ] as const;

  for (const item of cases) {
    assert.equal(item.result.sql, FALSE_PREDICATE, item.name);
    assert.equal(item.result.admitsNothing, true, item.name);
    assert.deepEqual(item.result.parameters, [], item.name);
    assert.deepEqual(item.result.deniedConditions, item.denied, item.name);
  }
});

test('A policy epoch change requires revalidation.', () => {
  const result = buildAuthorizationPredicate(requester(), context({ currentPolicyEpoch: 9n }));
  assert.equal(result.requiresRevalidation, true);
  assert.equal(result.sql, FALSE_PREDICATE);
});

test('An invalid calendar timestamp denies access.', () => {
  const result = buildAuthorizationPredicate(
    requester({ expiresAt: '2026-02-30T10:00:00.000Z' }),
    context(),
  );
  assert.equal(result.sql, FALSE_PREDICATE);
  assert.deepEqual(result.deniedConditions, ['grant_active']);
});
