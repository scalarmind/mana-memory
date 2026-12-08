export type JsonSchema = Readonly<Record<string, unknown>>;

// A connection-level failure: the model service did not respond. A reachable
// service that misbehaves throws a plain Error instead. TypeSafe is the one
// hosted judgment service (JEV-01); the others run beside Mana.
export class ModelUnreachableError extends Error {
  constructor(service: 'Ollama' | 'LM Studio' | 'Bedrock' | 'TypeSafe') {
    super(service === 'TypeSafe' ? 'Mana cannot reach the TypeSafe service.' : `Mana cannot reach the local ${service} service.`);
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
  constructor(service: 'Ollama' | 'LM Studio' | 'Bedrock' | 'TypeSafe') {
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

export type StructuredGenerationProvider = {
  readonly providerId: 'ollama' | 'lmstudio' | 'bedrock';
  readonly chatModel: string;
  structuredChat(input: {
    readonly system: string;
    readonly prompt: string;
    readonly schema: JsonSchema;
  }): Promise<{ readonly model: string; readonly value: unknown; readonly usage?: ModelUsage }>;
};

// The service name that an error names for each provider.
export const MODEL_SERVICE_NAMES = { ollama: 'Ollama', lmstudio: 'LM Studio', bedrock: 'Bedrock' } as const;

export type EmbeddingProvider = {
  readonly providerId: 'ollama' | 'lmstudio' | 'bedrock';
  readonly embedModel: string;
  embed(texts: readonly string[]): Promise<readonly (readonly number[])[]>;
};

export type LocalModelProvider = StructuredGenerationProvider & EmbeddingProvider;
