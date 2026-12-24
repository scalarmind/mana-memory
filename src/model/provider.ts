export type JsonSchema = Readonly<Record<string, unknown>>;

// A connection-level failure: the model service did not respond. A reachable
// service that misbehaves throws a plain Error instead. TypeSafe is the one
// hosted judgment service (JEV-01); the others run beside Mana.
export type ModelServiceName = 'Ollama' | 'LM Studio' | 'Bedrock' | 'TypeSafe' | 'Remote model';

export class ModelUnreachableError extends Error {
  constructor(service: ModelServiceName) {
    super(service === 'TypeSafe' || service === 'Remote model'
      ? `Mana cannot reach the ${service} service.` : `Mana cannot reach the local ${service} service.`);
    this.name = 'ModelUnreachableError';
  }
}

// The service answered and asked to be called again later: a throttle or a
// rate limit, not a failure and not a misbehaviour. A caller that can wait
// retries; a caller that cannot degrades as it would for an unreachable
// service. Named separately because a throttle that reads as "unreachable"
// gets a fallback it does not need, and one that reads as a plain Error loses
// the work (2026-09-22: the hosted embedding rebuild threw away 886 documents
// on one throttled batch).
export class ModelBusyError extends Error {
  constructor(service: ModelServiceName) {
    super(`The ${service} service asked Mana to retry later.`);
    this.name = 'ModelBusyError';
  }
}

// Model token usage as the backend reports it. Metering records it per
// answer; a provider that reports none leaves it undefined.
export type ModelUsage = { readonly inputTokens: number; readonly outputTokens: number };

export function modelUsage(input: unknown, output: unknown): ModelUsage | undefined {
  return typeof input === 'number' && typeof output === 'number'
    && Number.isFinite(input) && Number.isFinite(output)
    ? { inputTokens: input, outputTokens: output } : undefined;
}

// 'remote' is the operator's own gateway behind an exact-host allowlist.
export type ModelProviderId = 'ollama' | 'lmstudio' | 'bedrock' | 'remote';

export type StructuredGenerationProvider = {
  readonly providerId: ModelProviderId;
  readonly chatModel: string;
  structuredChat(input: {
    readonly system: string;
    readonly prompt: string;
    readonly schema: JsonSchema;
    // Stops the request, and any later request of the same call.
    readonly signal?: AbortSignal;
    // For an answer longer than the default of Bedrock, 2,048 tokens. The
    // other providers always give MODEL_OUTPUT_TOKENS_LARGE.
    readonly maxOutputTokens?: typeof MODEL_OUTPUT_TOKENS_LARGE;
  }): Promise<{ readonly model: string; readonly value: unknown; readonly usage?: ModelUsage }>;
};

export const MODEL_OUTPUT_TOKENS_LARGE = 4_096;

// The time limit of one request, with the stop of the caller when it has one.
export function requestSignal(timeoutMs: number, stop: AbortSignal | undefined): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return stop === undefined ? timeout : AbortSignal.any([timeout, stop]);
}

// The service name that an error names for each provider.
export const MODEL_SERVICE_NAMES = { ollama: 'Ollama', lmstudio: 'LM Studio', bedrock: 'Bedrock', remote: 'Remote model' } as const;

export type EmbeddingProvider = {
  readonly providerId: ModelProviderId;
  readonly embedModel: string;
  embed(texts: readonly string[]): Promise<readonly (readonly number[])[]>;
};

export type LocalModelProvider = StructuredGenerationProvider & EmbeddingProvider;
