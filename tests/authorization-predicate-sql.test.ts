import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildAuthorizationPredicate,
  classificationsAtOrBelow,
} from '../src/authorization/predicate.ts';
import { context, requester } from './fixtures.ts';

test('The query contains each authorization operand.', () => {
  const result = buildAuthorizationPredicate(requester(), context());

  for (const column of [
    'd.knowledge_field',
    'd.required_clearance',
    'd.allowed_actions',
    'd.scope_identifiers',
    'd.combination_groups',
    'd.dedicated_access_required',
    'd.policy_version',
    'd.lifecycle_state',
    'd.security_status',
    'd.generation_id',
    'a.lifecycle_state',
    'a.security_status',
  ]) {
    assert.ok(result.sql.includes(column), `${column} is absent from the predicate.`);
  }

  assert.doesNotMatch(result.sql, /embed|similar|distance|rank|relevan|score/i);
  assert.equal(result.admitsNothing, false);
});

test('The query uses one clearance clause for each named field.', () => {
  const result = buildAuthorizationPredicate(
    requester({
      fieldClearance: {
        security: { maximumClassification: 'restricted', breadth: 2 },
        finance: { maximumClassification: 'public', breadth: 1 },
      },
    }),
    context(),
  );

  const clearanceClause = result.sql.split('\n  AND ')[8];
  assert.ok(clearanceClause?.includes(' OR '));
  assert.deepEqual(result.parameters.slice(6, 10), ['finance', 'public', 1, 'security']);
});

test('An unknown classification reaches no classification.', () => {
  assert.deepEqual(classificationsAtOrBelow('public'), ['public']);
  assert.deepEqual(
    classificationsAtOrBelow('restricted'),
    ['public', 'internal', 'confidential', 'restricted'],
  );
  assert.deepEqual(classificationsAtOrBelow('unknown'), []);
});

test('A bounded scope adds a query containment clause.', () => {
  const result = buildAuthorizationPredicate(
    requester({ authorizedScope: ['project-b', 'project-a'] }),
    context(),
  );
  assert.ok(result.sql.includes('d.scope_identifiers <@'));
  assert.ok(result.parameters.includes('["project-a","project-b"]'));
});

test('A dedicated resource requires a named approval.', () => {
  const withoutApproval = buildAuthorizationPredicate(requester(), context());
  assert.ok(withoutApproval.sql.includes('d.dedicated_access_required = false'));
  assert.ok(!withoutApproval.sql.includes(' OR d.artifact_id IN '));

  const withApproval = buildAuthorizationPredicate(
    requester(),
    context({ dedicatedApprovals: ['artifact-1', 'artifact-2'] }),
  );
  assert.ok(withApproval.sql.includes(' OR d.artifact_id IN '));
  assert.ok(withApproval.parameters.includes('artifact-1'));
  assert.ok(withApproval.parameters.includes('artifact-2'));
});

test('An exhausted combination group is excluded in the query.', () => {
  const result = buildAuthorizationPredicate(
    requester({
      exposureState: {
        known: true,
        projectedCost: { resources: 1 },
        combinationGroupsConsumed: { payroll: 2 },
      },
    }),
    context({ combinationLimits: { payroll: 2, ledger: 5 } }),
  );

  assert.ok(result.sql.includes('d.combination_groups <@'));
  assert.ok(result.sql.includes('NOT (d.combination_groups @>'));
  assert.ok(result.parameters.includes('["ledger","payroll"]'));
  assert.ok(result.parameters.includes('["payroll"]'));
});

test('The parameter offset changes the first parameter number.', () => {
  const result = buildAuthorizationPredicate(requester(), context({ parameterOffset: 5 }));
  assert.ok(result.sql.startsWith('d.tenant_id = $5'));
});

test('The tenant clause binds one tenant parameter on every alias.', () => {
  const result = buildAuthorizationPredicate(requester(), context());
  const tenantClause = result.conditions.find((condition) => condition.code === 'tenant_scoped');
  assert.match(
    tenantClause?.sql ?? '',
    /^d\.tenant_id = \$(\d+) AND a\.tenant_id = \$\1 AND e\.tenant_id = \$\1$/u,
  );
  assert.equal(result.parameters[0], 'tenant:local');
});
