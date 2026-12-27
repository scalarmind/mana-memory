// REV-03 C-1: fail-closed process configuration. Every MANA_* variable a
// process may read is declared here with its validator. An unknown MANA_*
// key or an invalid value refuses process start, because a process that
// starts with a weakened or misspelled binding is worse than a process that
// does not start. Variables of other tools (AWS_*, PATH) are not ours and
// pass untouched.

import { boundProblem, RETRIEVAL_BOUND_DEFINITIONS } from './bounds.ts';
import { parseWitnessLockPeriods } from '../audit/ledger-witness.ts';
import { allowedHostsProblem } from './allowed-hosts.ts';

export type EnvironmentIssue = {
  readonly key: string;
  readonly reason: 'unknown' | 'invalid';
  readonly detail: string;
};

type Validator = (value: string) => string | null;

const anyText: Validator = () => null;
const nonEmpty: Validator = (value) => (value.trim() === '' ? 'must not be empty' : null);
const httpUrl: Validator = (value) => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? null : 'must be an http or https URL';
  } catch {
    return 'must be a URL';
  }
};
const httpsUrl: Validator = (value) => {
  try {
    return new URL(value).protocol === 'https:' ? null : 'must be an https URL';
  } catch {
    return 'must be a URL';
  }
};
const postgresUrl: Validator = (value) => (/^postgres(?:ql)?:\/\//iu.test(value) ? null : 'must be a postgres:// URL');
const s3OrFileUrl: Validator = (value) => (/^(s3|file):\/\//iu.test(value) ? null : 'must be an s3:// or file:// URL');
const tenantId: Validator = (value) => (/^[a-z0-9][a-z0-9:._-]{0,127}$/u.test(value) ? null : 'must match ^[a-z0-9][a-z0-9:._-]{0,127}$');
const flag: Validator = (value) => (value === '1' || value === '0' ? null : 'must be 1 or 0');
const oneOf = (values: readonly string[]): Validator => (value) => (values.includes(value) ? null : `must be one of ${values.join(', ')}`);
const absolutePath: Validator = (value) => (value.startsWith('/') ? null : 'must be an absolute path');
const groupList: Validator = (value) => (value.split(',').some((entry) => entry.trim() === '') ? 'must list group names without an empty entry' : null);
const email: Validator = (value) => (/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(value) ? null : 'must be an email address');

// The closed catalog. A key that appears in the repository but not here is a
// defect in this file, not in the environment: add it with its validator.
export const ENVIRONMENT_CATALOG: Readonly<Record<string, Validator>> = Object.freeze({
  // Store binding
  MANA_STATE_DIRECTORY: absolutePath,
  MANA_DATABASE_URL: postgresUrl,
  // A company Postgres signed by its own CA (company edition): a PEM file the
  // server certificate is verified against. Unset keeps the bundled RDS roots.
  MANA_DATABASE_CA_FILE: absolutePath,
  MANA_TENANT_ID: tenantId,
  // The public demo tenant (issue #176). The demo lane checks the demo pattern at use.
  MANA_DEMO_TENANT_ID: tenantId,
  MANA_BLOB_URL: s3OrFileUrl,
  MANA_APPLY_MIGRATIONS: flag,
  // Issue #1471: 1 lets the hourly run erase an organization 30 days after its
  // closing. Unset or 0: the run prints what would go and changes nothing.
  MANA_ERASE_CLOSED_ORGANIZATIONS: flag,
  // Company edition (step 3): unset is cloud; company reads the licence file.
  MANA_EDITION: oneOf(['cloud', 'company']),
  MANA_LICENCE_FILE: absolutePath,
  // Hosted MCP surface
  MANA_MCP_RESOURCE_URL: httpsUrl,
  MANA_OAUTH_AUTHORIZATION_SERVER: httpsUrl,
  // Issue #319: 1 admits command-line tokens (no audience) on an OAuth host.
  MANA_MCP_COMMAND_LINE_TOKENS: flag,
  // Exact host[:port] values the mcp-http Host check accepts (#1127).
  MANA_ALLOWED_HOSTS: allowedHostsProblem,
  MANA_CLERK_ISSUER: httpsUrl,
  MANA_CLERK_CLIENT_ID: nonEmpty,
  MANA_ONBOARDING_ENABLED: flag,
  // A company's own OIDC provider in place of Clerk (company edition, #1102).
  MANA_OIDC_ISSUER: httpsUrl,
  MANA_OIDC_AUDIENCE: nonEmpty,
  MANA_OIDC_GROUPS_CLAIM: nonEmpty,
  // Exact group names, comma-separated: members are required, admins optional.
  MANA_OIDC_MEMBER_GROUPS: groupList,
  MANA_OIDC_ADMIN_GROUPS: groupList,
  // A file that holds the secret of a confidential client; a public client needs none.
  MANA_OIDC_CLIENT_SECRET_FILE: absolutePath,
  // More scopes than `openid`, when the provider needs one for the groups or the SCIM claim.
  MANA_OIDC_SCOPES: (value) => (value.split(/[\s,]+/u).every((entry) => /^[\x21\x23-\x5B\x5D-\x7E]*$/u.test(entry)) ? null : 'must list scope names'),
  // The SHA-256 digest of the SCIM deprovisioning token (#1162), never the token.
  // The token is random and at least 32 bytes long (docs/OPERATIONS.md).
  MANA_SCIM_TOKEN_SHA256: (value) => (/^[0-9a-f]{64}$/u.test(value) ? null : 'must be 64 lowercase hex characters'),
  // The immutable ID-token claim that the provider sends as the SCIM userName:
  // Entra `oid`, Okta `sub`. A claim that changes on a rename is refused.
  MANA_SCIM_USERNAME_CLAIM: (value) => (['preferred_username', 'email', 'upn', 'unique_name', 'name'].includes(value.trim().toLowerCase())
    ? 'must be an immutable claim, such as oid or sub' : nonEmpty(value)),
  // The Svix signing secret of the Clerk Billing webhook (Move 91).
  MANA_CLERK_WEBHOOK_SECRET: (value) => (/^whsec_[A-Za-z0-9+/=_-]{16,}$/u.test(value) ? null : 'must be a whsec_ signing secret'),
  MANA_CLERK_MEMBERSHIP_WEBHOOK_SECRET: (value) => (/^whsec_[A-Za-z0-9+/=_-]{16,}$/u.test(value) ? null : 'must be a whsec_ signing secret'),
  MANA_FIRST_PARTY_ORIGINS: (value) => {
    const problems = value.split(',').map((entry) => entry.trim()).filter((entry) => entry !== '').map((entry): string | null => {
      try {
        const url = new URL(entry);
        return url.protocol === 'https:' && url.pathname === '/' && url.search === '' ? null : 'must list https origins without a path';
      } catch {
        return 'must list https origins without a path';
      }
    }).filter((problem): problem is string => problem !== null);
    return problems[0] ?? null;
  },
  // Retrieval bounds (Move 76): one rule validates here and reads in bounds.ts
  ...Object.fromEntries(Object.values(RETRIEVAL_BOUND_DEFINITIONS).map((definition): [string, Validator] => [
    definition.key, (value) => boundProblem(definition, value),
  ])),
  // The ledger function (design LC, slice LC4): its witness bucket, its
  // environment, the lock periods of the dev bucket, and its own rule.
  MANA_LEDGER_WITNESS_BUCKET: (value) => (/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/u.test(value) ? null : 'must be a bucket name'),
  MANA_LEDGER_WITNESS_ENVIRONMENT: oneOf(['dev', 'prod']),
  MANA_LEDGER_WITNESS_LOCKS: (value) => {
    try {
      parseWitnessLockPeriods(value);
      return null;
    } catch {
      return 'must be a JSON list of lock periods';
    }
  },
  MANA_LEDGER_RULE_ARN: (value) => (/^arn:aws:events:[a-z0-9-]+:\d{12}:rule\/[A-Za-z0-9._-]{1,64}$/u.test(value) ? null : 'must be an EventBridge rule ARN'),
  // The check of each hosted write (design LC, slice LC5): the witness
  // bucket that the request-serving function reads, and its environment.
  MANA_LEDGER_CHECK_BUCKET: (value) => (/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/u.test(value) ? null : 'must be a bucket name'),
  MANA_LEDGER_CHECK_ENVIRONMENT: oneOf(['dev', 'prod']),
  // Model providers
  MANA_MODEL_PROVIDER: oneOf(['ollama', 'lmstudio', 'bedrock', 'remote']),
  MANA_OLLAMA_URL: httpUrl,
  MANA_OLLAMA_CHAT_MODEL: nonEmpty,
  MANA_OLLAMA_EMBED_MODEL: nonEmpty,
  MANA_OLLAMA_SMOKE: flag,
  MANA_LM_STUDIO_URL: httpUrl,
  MANA_LM_STUDIO_CHAT_MODEL: nonEmpty,
  MANA_LM_STUDIO_EMBED_MODEL: nonEmpty,
  MANA_BEDROCK_REGION: nonEmpty,
  MANA_BEDROCK_CHAT_MODEL: nonEmpty,
  MANA_BEDROCK_EMBED_MODEL: nonEmpty,
  // Company edition step 2: the operator's gateway behind an exact host list.
  MANA_MODEL_REMOTE_URL: httpsUrl,
  MANA_MODEL_REMOTE_ALLOWED_HOSTS: nonEmpty,
  MANA_MODEL_REMOTE_MODEL: nonEmpty,
  MANA_MODEL_REMOTE_EMBED_MODEL: nonEmpty,
  MANA_MODEL_REMOTE_TOKEN_FILE: absolutePath,
  // Judgment model (JEV-01, Move 161). Off when the provider is unset. The
  // cross-key rules below refuse a half-configured provider.
  MANA_JUDGMENT_PROVIDER: oneOf(['typesafe', 'structured']),
  MANA_JUDGMENT_API_KEY: (value) => (value.trim().length >= 16 ? null : 'must be at least 16 characters'),
  MANA_JUDGMENT_MODEL: nonEmpty,
  // X source
  MANA_X_CLIENT_ID: nonEmpty,
  MANA_X_CLIENT_SECRET: nonEmpty,
  MANA_X_REDIRECT_URI: httpUrl,
  MANA_X_USER_ID: nonEmpty,
  MANA_X_STATE_DIRECTORY: absolutePath,
  MANA_X_ARTICLE_POST_ID: nonEmpty,
  MANA_X_API_BASE_URL: httpsUrl,
  // Operator shell (read by scripts, present in the same process environment)
  MANA_DEV_BUCKET: nonEmpty,
  MANA_DEV_MASTER_PASSWORD: nonEmpty,
  MANA_DEV_APP_PASSWORD: nonEmpty,
  MANA_DEV_LEDGER_PASSWORD: nonEmpty,
  MANA_STATE_PASSPHRASE: nonEmpty,
  MANA_ALERT_EMAIL: email,
  MANA_DEV_ACCOUNT_ID: (value) => (/^\d{12}$/u.test(value) ? null : 'must be a 12-digit account id'),
  MANA_DEV_REGION: nonEmpty,
  MANA_DEV_FUNCTION_NAME: nonEmpty,
  MANA_DEV_DB_IDENTIFIER: nonEmpty,
  // The production keychain loads into the same shell (2026-10-13): without
  // these keys, a terminal that loaded it refused every CLI command.
  MANA_PROD_MASTER_PASSWORD: nonEmpty,
  MANA_PROD_APP_PASSWORD: nonEmpty,
  MANA_PROD_LEDGER_PASSWORD: nonEmpty,
  MANA_PROD_BUCKET: nonEmpty,
  MANA_PROD_DOMAIN: nonEmpty,
  MANA_PROD_ALERT_EMAIL: email,
  MANA_PROD_CLERK_CLIENT_ID: nonEmpty,
  MANA_PROD_CLERK_PUBLISHABLE_KEY: nonEmpty,
  MANA_PROD_CLERK_DKIM_ID: nonEmpty,
  MANA_PROD_CLERK_ISSUER: nonEmpty,
  MANA_PROD_CLERK_PORTAL_URL: nonEmpty,
  MANA_PROD_CLERK_WEBHOOK_SECRET: nonEmpty,
  MANA_PROD_CLERK_MEMBERSHIP_WEBHOOK_SECRET: nonEmpty,
  MANA_PROD_JUDGMENT_API_KEY: nonEmpty,
  MANA_PROD_JUDGMENT_MODEL: nonEmpty,
  MANA_DRILL_URL: postgresUrl,
  MANA_DASHBOARD_PROJECT: nonEmpty,
  MANA_DASHBOARD_API_URL: httpsUrl,
  MANA_DASHBOARD_HOSTNAME: nonEmpty,
  // Test harness
  MANA_TEST_DATABASE_URL: postgresUrl,
  MANA_TEST_S3_ENDPOINT: httpUrl,
  MANA_ALLOW_UNKNOWN_ENVIRONMENT: anyText,
});

export const ENVIRONMENT_PREFIX = 'MANA_';

// Pure: names every unknown MANA_* key and every invalid value. An empty
// value counts as unset, because shells export empty strings by accident.
export function environmentIssues(environment: Readonly<Record<string, string | undefined>>): readonly EnvironmentIssue[] {
  const issues: EnvironmentIssue[] = [];
  for (const [key, value] of Object.entries(environment)) {
    if (!key.startsWith(ENVIRONMENT_PREFIX)) continue;
    const validator = ENVIRONMENT_CATALOG[key];
    if (validator === undefined) {
      issues.push({ key, reason: 'unknown', detail: 'is not a configuration key this build knows' });
      continue;
    }
    if (value === undefined || value === '') continue;
    const problem = validator(value);
    if (problem !== null) issues.push({ key, reason: 'invalid', detail: problem });
  }
  // Cross-key rules: a judgment provider named without the key or the model
  // provider it needs is an unknown security value, not a default (JEV-01).
  const isSet = (key: string): boolean => (environment[key] ?? '').trim() !== '';
  const judgmentProvider = (environment.MANA_JUDGMENT_PROVIDER ?? '').trim();
  if (judgmentProvider === 'typesafe' && !isSet('MANA_JUDGMENT_API_KEY')) {
    issues.push({ key: 'MANA_JUDGMENT_API_KEY', reason: 'invalid', detail: 'must be set when MANA_JUDGMENT_PROVIDER is typesafe' });
  }
  if (judgmentProvider === 'structured' && !isSet('MANA_MODEL_PROVIDER')) {
    issues.push({ key: 'MANA_MODEL_PROVIDER', reason: 'invalid', detail: 'must be set when MANA_JUDGMENT_PROVIDER is structured' });
  }
  if ((environment.MANA_MODEL_PROVIDER ?? '').trim() === 'remote') {
    for (const key of ['MANA_MODEL_REMOTE_URL', 'MANA_MODEL_REMOTE_ALLOWED_HOSTS', 'MANA_MODEL_REMOTE_MODEL', 'MANA_MODEL_REMOTE_TOKEN_FILE']) {
      if (!isSet(key)) issues.push({ key, reason: 'invalid', detail: 'must be set when MANA_MODEL_PROVIDER is remote' });
    }
  }
  // A witness bucket with no environment cannot check a record's environment.
  if (isSet('MANA_LEDGER_CHECK_BUCKET') && !isSet('MANA_LEDGER_CHECK_ENVIRONMENT')) {
    issues.push({ key: 'MANA_LEDGER_CHECK_ENVIRONMENT', reason: 'invalid', detail: 'must be set when MANA_LEDGER_CHECK_BUCKET is set' });
  }
  // One sign-in provider for each process: all OIDC keys or none, never with Clerk.
  const oidcKeys = ['MANA_OIDC_ISSUER', 'MANA_OIDC_AUDIENCE', 'MANA_OIDC_GROUPS_CLAIM', 'MANA_OIDC_MEMBER_GROUPS'];
  if ([...oidcKeys, 'MANA_OIDC_ADMIN_GROUPS', 'MANA_OIDC_SCOPES', 'MANA_OIDC_CLIENT_SECRET_FILE'].some(isSet)) {
    for (const key of oidcKeys.filter((name) => !isSet(name))) {
      issues.push({ key, reason: 'invalid', detail: 'must be set with the other MANA_OIDC_* keys' });
    }
    for (const key of ['MANA_CLERK_ISSUER', 'MANA_CLERK_CLIENT_ID'].filter(isSet)) {
      issues.push({ key, reason: 'invalid', detail: 'must not be set with the MANA_OIDC_* keys' });
    }
  }
  // SCIM deprovisions an OIDC subject; Clerk removes a person through its webhook.
  if (isSet('MANA_SCIM_TOKEN_SHA256') && !oidcKeys.every(isSet)) {
    issues.push({ key: 'MANA_SCIM_TOKEN_SHA256', reason: 'invalid', detail: 'must be set only with the MANA_OIDC_* keys' });
  }
  // A SCIM id names a person only through the claim that the sign-in records.
  if (isSet('MANA_SCIM_TOKEN_SHA256') !== isSet('MANA_SCIM_USERNAME_CLAIM')) {
    const key = isSet('MANA_SCIM_TOKEN_SHA256') ? 'MANA_SCIM_USERNAME_CLAIM' : 'MANA_SCIM_TOKEN_SHA256';
    issues.push({ key, reason: 'invalid', detail: 'must be set with the other MANA_SCIM_* key' });
  }
  return issues.sort((a, b) => a.key.localeCompare(b.key));
}

// Refuses process start on any issue. The message names every key so one
// correction round fixes them all; values never appear in it.
export function assertEnvironment(environment: Readonly<Record<string, string | undefined>>): void {
  const issues = environmentIssues(environment);
  if (issues.length === 0) return;
  const lines = issues.map((issue) => `${issue.key} ${issue.detail}.`);
  throw new Error(`The process configuration is not valid; Mana refuses to start. ${lines.join(' ')}`);
}
