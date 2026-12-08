// Mana Memory: this module stands in for a module of the hosted service.
// It keeps the names the open modules import and gives the one-person behavior.
// Mana Memory talks only to a model server on this machine (Ollama or LM Studio).
import type { EmbeddingProvider, JsonSchema, ModelUsage, StructuredGenerationProvider } from './provider.ts';

export const BEDROCK_ENVIRONMENT = {
  region: 'MANA_BEDROCK_REGION',
  chatModel: 'MANA_BEDROCK_CHAT_MODEL',
  embedModel: 'MANA_BEDROCK_EMBED_MODEL',
} as const;

const NOT_LOCAL = 'Mana Memory does not use Amazon Bedrock. Use Ollama or LM Studio on this machine.';

export class BedrockClient implements StructuredGenerationProvider, EmbeddingProvider {
  readonly providerId = 'bedrock' as const;
  readonly chatModel = '';
  readonly embedModel = '';

  constructor(_options: unknown) {
    throw new Error(NOT_LOCAL);
  }

  async structuredChat(_input: {
    readonly system: string; readonly prompt: string; readonly schema: JsonSchema;
  }): Promise<{ readonly model: string; readonly value: unknown; readonly usage?: ModelUsage }> {
    throw new Error(NOT_LOCAL);
  }

  async embed(_texts: readonly string[]): Promise<readonly (readonly number[])[]> {
    throw new Error(NOT_LOCAL);
  }
}
