// Move 76 (REV-03 C-1 remainder): retrieval bounds as named configuration.
// Every budget, limit, timeout, and cap that shapes what a retrieval returns
// is one MANA_* key with a documented default and a closed range. A value
// outside its range refuses process start through the environment catalog;
// a missing value takes the default. Bounds are operational limits, never
// authorization: they shape how much authorized evidence a call returns.

export type RetrievalBounds = {
  // Evidence tokens one `mana_retrieve` pack may spend when the caller names no budget.
  readonly retrieveTokenBudget: number;
  // Bytes of standing instructions handed to a client at connect.
  readonly standingInstructionsMaximumBytes: number;
  // Bytes one MCP tool result may serialize to.
  readonly mcpMaximumResponseBytes: number;
  // Web capture and verification: connection wait, body read wait, body size.
  readonly webRequestTimeoutMs: number;
  readonly webReadTimeoutMs: number;
  readonly webMaximumBytes: number;
  // Rate limits (Move 116): calls one token, and one tenant, may make in one minute.
  readonly rateLimitPerTokenMinute: number;
  readonly rateLimitPerTenantMinute: number;
  // The public demo lane (issue #176): calls one source address, and the demo
  // tenant, may make in one minute. No plan share scales them.
  readonly demoRateLimitPerAddressMinute: number;
  readonly demoRateLimitPerTenantMinute: number;
  // One batch write (Move 133): how many memories it may carry, how many bytes
  // of text across them, and when it stops and reports the rest unprocessed
  // rather than being killed by the function timeout.
  readonly batchMemoryEntries: number;
  readonly batchMemoryBytes: number;
  readonly batchDeadlineMs: number;
  // One export (Move 139): how often a tenant may take a copy, how many
  // project records one archive carries, and when it stops and says what it
  // left out rather than being killed by the function timeout.
  readonly exportCooldownMs: number;
  readonly exportRecords: number;
  readonly exportDeadlineMs: number;
  // One judgment call (JEV-01, Move 161): how long a consumer waits for one
  // provider before the failsafe moves on, and how long a provider that
  // failed three times in a row is skipped.
  readonly judgmentTimeoutMs: number;
  readonly judgmentBreakerCooldownMs: number;
  // How long the hourly purge keeps a search trace, which holds the text of
  // each subquery, and a cached query vector.
  readonly searchTraceRetentionDays: number;
};

export type RetrievalBoundDefinition = {
  readonly key: string;
  readonly defaultValue: number;
  readonly minimum: number;
  readonly maximum: number;
  readonly unit: 'tokens' | 'bytes' | 'ms' | 'calls' | 'days';
  readonly purpose: string;
};

export const RETRIEVAL_BOUND_DEFINITIONS: Readonly<Record<keyof RetrievalBounds, RetrievalBoundDefinition>> = Object.freeze({
  retrieveTokenBudget: {
    key: 'MANA_RETRIEVE_TOKEN_BUDGET', defaultValue: 4_000, minimum: 1_000, maximum: 8_000, unit: 'tokens',
    purpose: 'default evidence token budget of one mana_retrieve pack',
  },
  // 16 KB since 2026-09-23 (owner): the settings, simplified and merged,
  // still did not fit 12 KB beside the rules and the learning titles.
  standingInstructionsMaximumBytes: {
    key: 'MANA_STANDING_INSTRUCTIONS_MAXIMUM_BYTES', defaultValue: 16_000, minimum: 1_000, maximum: 64_000, unit: 'bytes',
    purpose: 'standing instructions handed to a client at connect',
  },
  mcpMaximumResponseBytes: {
    key: 'MANA_MCP_MAXIMUM_RESPONSE_BYTES', defaultValue: 256 * 1_024, minimum: 16 * 1_024, maximum: 1_024 * 1_024, unit: 'bytes',
    purpose: 'one serialized MCP tool result',
  },
  webRequestTimeoutMs: {
    key: 'MANA_WEB_REQUEST_TIMEOUT_MS', defaultValue: 10_000, minimum: 1_000, maximum: 60_000, unit: 'ms',
    purpose: 'wait for a web source to answer a capture or verification request',
  },
  webReadTimeoutMs: {
    key: 'MANA_WEB_READ_TIMEOUT_MS', defaultValue: 10_000, minimum: 1_000, maximum: 60_000, unit: 'ms',
    purpose: 'wait for each read of a web response body',
  },
  webMaximumBytes: {
    key: 'MANA_WEB_MAXIMUM_BYTES', defaultValue: 2_000_000, minimum: 64 * 1_024, maximum: 20_000_000, unit: 'bytes',
    purpose: 'one web response body',
  },
  // The paid plan's limits; a plan runs at its share of them (Free at a
  // fifth: 1 call a second per token, 5 per tenant). Owner, 2026-09-23.
  rateLimitPerTokenMinute: {
    key: 'MANA_RATE_LIMIT_PER_TOKEN_MINUTE', defaultValue: 300, minimum: 10, maximum: 10_000, unit: 'calls',
    purpose: 'authenticated calls one token of a paid plan may make in one minute',
  },
  rateLimitPerTenantMinute: {
    key: 'MANA_RATE_LIMIT_PER_TENANT_MINUTE', defaultValue: 1_500, minimum: 10, maximum: 100_000, unit: 'calls',
    purpose: 'authenticated calls one tenant of a paid plan may make in one minute',
  },
  demoRateLimitPerAddressMinute: {
    key: 'MANA_DEMO_RATE_LIMIT_PER_ADDRESS_MINUTE', defaultValue: 30, minimum: 1, maximum: 600, unit: 'calls',
    purpose: 'anonymous demo calls one source address may make in one minute',
  },
  demoRateLimitPerTenantMinute: {
    key: 'MANA_DEMO_RATE_LIMIT_PER_TENANT_MINUTE', defaultValue: 300, minimum: 10, maximum: 3_000, unit: 'calls',
    purpose: 'anonymous demo calls the demo tenant may take in one minute',
  },
  batchMemoryEntries: {
    key: 'MANA_BATCH_MEMORY_ENTRIES', defaultValue: 100, minimum: 1, maximum: 500, unit: 'calls',
    purpose: 'memories one batch write may carry',
  },
  batchMemoryBytes: {
    key: 'MANA_BATCH_MEMORY_BYTES', defaultValue: 512 * 1_024, minimum: 16 * 1_024, maximum: 4 * 1_024 * 1_024, unit: 'bytes',
    purpose: 'text across one batch write, so a hundred long entries cannot arrive as one call',
  },
  batchDeadlineMs: {
    key: 'MANA_BATCH_DEADLINE_MS', defaultValue: 25_000, minimum: 1_000, maximum: 300_000, unit: 'ms',
    purpose: 'when a batch write stops and reports the rest unprocessed, inside the function timeout',
  },
  exportCooldownMs: {
    key: 'MANA_EXPORT_COOLDOWN_MS', defaultValue: 120_000, minimum: 0, maximum: 86_400_000, unit: 'ms',
    purpose: 'how long after one export a tenant waits for the next, so a click cannot be repeated into a bill',
  },
  exportRecords: {
    key: 'MANA_EXPORT_RECORDS', defaultValue: 2_000, minimum: 100, maximum: 50_000, unit: 'calls',
    purpose: 'project records one archive carries, with the rest counted and named',
  },
  exportDeadlineMs: {
    key: 'MANA_EXPORT_DEADLINE_MS', defaultValue: 20_000, minimum: 1_000, maximum: 300_000, unit: 'ms',
    purpose: 'when an export stops reading and says what it left out, inside the function timeout',
  },
  judgmentTimeoutMs: {
    key: 'MANA_JUDGMENT_TIMEOUT_MS', defaultValue: 2_000, minimum: 200, maximum: 30_000, unit: 'ms',
    purpose: 'wait for one judgment provider before the failsafe moves to the next or gives up',
  },
  judgmentBreakerCooldownMs: {
    key: 'MANA_JUDGMENT_BREAKER_COOLDOWN_MS', defaultValue: 60_000, minimum: 1_000, maximum: 3_600_000, unit: 'ms',
    purpose: 'how long a judgment provider that failed three times in a row is skipped',
  },
  searchTraceRetentionDays: {
    key: 'MANA_SEARCH_TRACE_RETENTION_DAYS', defaultValue: 30, minimum: 1, maximum: 365, unit: 'days',
    purpose: 'how long the purge keeps a search trace and a cached query vector',
  },
});

export const DEFAULT_RETRIEVAL_BOUNDS: RetrievalBounds = Object.freeze(
  Object.fromEntries(Object.entries(RETRIEVAL_BOUND_DEFINITIONS).map(([name, definition]) => [name, definition.defaultValue])) as RetrievalBounds,
);

// Pure: null when the text is an integer inside the closed range, else the
// reason. Shared with the environment catalog so one rule validates and reads.
export function boundProblem(definition: RetrievalBoundDefinition, value: string): string | null {
  if (!/^\d{1,9}$/u.test(value.trim())) return 'must be a positive integer';
  const number = Number(value.trim());
  if (number < definition.minimum || number > definition.maximum) {
    return `must be from ${definition.minimum} to ${definition.maximum} ${definition.unit}`;
  }
  return null;
}

// Reads every bound from the environment. An unset or empty key takes the
// default; an invalid value throws, naming the key and never the value.
export function readRetrievalBounds(environment: Readonly<Record<string, string | undefined>>): RetrievalBounds {
  const values: Record<string, number> = {};
  const problems: string[] = [];
  for (const [name, definition] of Object.entries(RETRIEVAL_BOUND_DEFINITIONS)) {
    const raw = environment[definition.key];
    if (raw === undefined || raw.trim() === '') {
      values[name] = definition.defaultValue;
      continue;
    }
    const problem = boundProblem(definition, raw);
    if (problem !== null) {
      problems.push(`${definition.key} ${problem}.`);
      continue;
    }
    values[name] = Number(raw.trim());
  }
  if (problems.length > 0) throw new Error(`The retrieval bounds are not valid. ${problems.join(' ')}`);
  return values as RetrievalBounds;
}

export type WebBounds = Pick<RetrievalBounds, 'webRequestTimeoutMs' | 'webReadTimeoutMs' | 'webMaximumBytes'>;

export function webBoundsOf(bounds: RetrievalBounds): WebBounds {
  return { webRequestTimeoutMs: bounds.webRequestTimeoutMs, webReadTimeoutMs: bounds.webReadTimeoutMs, webMaximumBytes: bounds.webMaximumBytes };
}
