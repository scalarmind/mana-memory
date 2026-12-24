import { BedrockClient, BEDROCK_ENVIRONMENT } from './bedrock.ts';
import { LmStudioClient } from './lm-studio.ts';
import { OllamaClient } from './ollama.ts';
import type { EmbeddingProvider, StructuredGenerationProvider } from './provider.ts';
import { OLLAMA_ENVIRONMENT } from './ollama.ts';
import { LM_STUDIO_ENVIRONMENT } from './lm-studio.ts';
import { REMOTE_MODEL_ENVIRONMENT, RemoteCompatibleClient } from './remote-compatible.ts';

export type LocalModelProviderName = 'ollama' | 'lmstudio' | 'bedrock' | 'remote';

export const LOCAL_MODEL_ENVIRONMENT = {
  provider: 'MANA_MODEL_PROVIDER',
} as const;

export function localModelProviderName(value?: string): LocalModelProviderName {
  if (value === undefined || value.trim() === '' || value === 'ollama') return 'ollama';
  if (value === 'lmstudio') return 'lmstudio';
  if (value === 'bedrock') return 'bedrock';
  if (value === 'remote') return 'remote';
  throw new Error('MANA_MODEL_PROVIDER must be ollama, lmstudio, bedrock, or remote.');
}

export type LocalModelOptions = {
  readonly modelProvider?: LocalModelProviderName | undefined;
  readonly ollamaUrl?: string | undefined;
  readonly lmStudioUrl?: string | undefined;
  readonly bedrockRegion?: string | undefined;
  readonly remoteUrl?: string | undefined;
  readonly remoteAllowedHosts?: string | undefined;
  readonly remoteTokenFile?: string | undefined;
  readonly chatModel?: string | undefined;
  readonly embedModel?: string | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
};

// The model options among the input of one operation, all of them: a call
// that hands on a part of them gives a provider without its address. A key
// that is not set stays absent.
const MODEL_OPTION_KEYS = [
  'modelProvider', 'ollamaUrl', 'lmStudioUrl', 'bedrockRegion', 'remoteUrl', 'remoteAllowedHosts', 'remoteTokenFile',
  'chatModel', 'embedModel', 'fetchImpl',
] as const satisfies readonly (keyof LocalModelOptions)[];

export function modelOptionsOf(input: LocalModelOptions): LocalModelOptions {
  return Object.fromEntries(MODEL_OPTION_KEYS.filter((key) => input[key] !== undefined).map((key) => [key, input[key]]));
}

export function localModelOptionsFromEnvironment(environment: NodeJS.ProcessEnv): LocalModelOptions {
  const modelProvider = localModelProviderName(environment[LOCAL_MODEL_ENVIRONMENT.provider]);
  if (modelProvider === 'lmstudio') return {
    modelProvider,
    ...(environment[LM_STUDIO_ENVIRONMENT.url] === undefined
      ? {} : { lmStudioUrl: environment[LM_STUDIO_ENVIRONMENT.url] }),
    ...(environment[LM_STUDIO_ENVIRONMENT.chatModel] === undefined
      ? {} : { chatModel: environment[LM_STUDIO_ENVIRONMENT.chatModel] }),
    ...(environment[LM_STUDIO_ENVIRONMENT.embedModel] === undefined
      ? {} : { embedModel: environment[LM_STUDIO_ENVIRONMENT.embedModel] }),
  };
  // Bedrock has its own keys and used to fall through to the Ollama branch
  // below (Move 132), so MANA_BEDROCK_CHAT_MODEL and MANA_BEDROCK_EMBED_MODEL
  // were read by nothing and it worked only by its own defaults. Worse, an
  // MANA_OLLAMA_CHAT_MODEL left in the environment would have been handed to
  // Bedrock as a model id.
  if (modelProvider === 'bedrock') return {
    modelProvider,
    ...(environment[BEDROCK_ENVIRONMENT.region] === undefined
      ? {} : { bedrockRegion: environment[BEDROCK_ENVIRONMENT.region] }),
    ...(environment[BEDROCK_ENVIRONMENT.chatModel] === undefined
      ? {} : { chatModel: environment[BEDROCK_ENVIRONMENT.chatModel] }),
    ...(environment[BEDROCK_ENVIRONMENT.embedModel] === undefined
      ? {} : { embedModel: environment[BEDROCK_ENVIRONMENT.embedModel] }),
  };
  // Only the remote keys; a missing one stays undefined and the provider refuses.
  if (modelProvider === 'remote') return {
    modelProvider,
    remoteUrl: environment[REMOTE_MODEL_ENVIRONMENT.url],
    remoteAllowedHosts: environment[REMOTE_MODEL_ENVIRONMENT.allowedHosts],
    remoteTokenFile: environment[REMOTE_MODEL_ENVIRONMENT.tokenFile],
    chatModel: environment[REMOTE_MODEL_ENVIRONMENT.model],
    embedModel: environment[REMOTE_MODEL_ENVIRONMENT.embedModel],
  };
  return {
    modelProvider,
    ...(environment[OLLAMA_ENVIRONMENT.url] === undefined
      ? {} : { ollamaUrl: environment[OLLAMA_ENVIRONMENT.url] }),
    ...(environment[OLLAMA_ENVIRONMENT.chatModel] === undefined
      ? {} : { chatModel: environment[OLLAMA_ENVIRONMENT.chatModel] }),
    ...(environment[OLLAMA_ENVIRONMENT.embedModel] === undefined
      ? {} : { embedModel: environment[OLLAMA_ENVIRONMENT.embedModel] }),
  };
}

function bedrockClient(input: LocalModelOptions): BedrockClient {
  const region = input.bedrockRegion ?? process.env[BEDROCK_ENVIRONMENT.region];
  return new BedrockClient({
    ...(region === undefined || region === '' ? {} : { region }),
    ...(input.chatModel === undefined ? {} : { chatModel: input.chatModel }),
    ...(input.embedModel === undefined ? {} : { embedModel: input.embedModel }),
  });
}

function remoteClient(input: LocalModelOptions): RemoteCompatibleClient {
  return new RemoteCompatibleClient({
    url: input.remoteUrl, allowedHosts: input.remoteAllowedHosts, tokenFile: input.remoteTokenFile,
    model: input.chatModel, embedModel: input.embedModel, fetchImpl: input.fetchImpl,
  });
}

export function createGenerationProvider(input: LocalModelOptions): StructuredGenerationProvider {
  if (input.modelProvider === 'bedrock') return bedrockClient(input);
  if (input.modelProvider === 'remote') return remoteClient(input);
  if ((input.modelProvider ?? 'ollama') === 'ollama') {
    return new OllamaClient({
      ...(input.ollamaUrl === undefined ? {} : { baseUrl: input.ollamaUrl }),
      ...(input.chatModel === undefined ? {} : { chatModel: input.chatModel }),
      ...(input.embedModel === undefined ? {} : { embedModel: input.embedModel }),
      ...(input.fetchImpl === undefined ? {} : { fetchImpl: input.fetchImpl }),
    });
  }
  const chatModel = input.chatModel?.trim();
  if (chatModel === undefined || chatModel === '') {
    throw new Error('MANA_LM_STUDIO_CHAT_MODEL is required for local generation.');
  }
  return new LmStudioClient({
    chatModel,
    embedModel: input.embedModel?.trim() || chatModel,
    ...(input.lmStudioUrl === undefined ? {} : { baseUrl: input.lmStudioUrl }),
    ...(input.fetchImpl === undefined ? {} : { fetchImpl: input.fetchImpl }),
  });
}

export function createEmbeddingProvider(input: LocalModelOptions): EmbeddingProvider {
  if (input.modelProvider === 'bedrock') return bedrockClient(input);
  if (input.modelProvider === 'remote') return remoteClient(input);
  if ((input.modelProvider ?? 'ollama') === 'ollama') {
    return new OllamaClient({
      ...(input.ollamaUrl === undefined ? {} : { baseUrl: input.ollamaUrl }),
      ...(input.chatModel === undefined ? {} : { chatModel: input.chatModel }),
      ...(input.embedModel === undefined ? {} : { embedModel: input.embedModel }),
      ...(input.fetchImpl === undefined ? {} : { fetchImpl: input.fetchImpl }),
    });
  }
  const embedModel = input.embedModel?.trim();
  if (embedModel === undefined || embedModel === '') {
    throw new Error('MANA_LM_STUDIO_EMBED_MODEL is required for local embeddings.');
  }
  return new LmStudioClient({
    chatModel: input.chatModel?.trim() || embedModel,
    embedModel,
    ...(input.lmStudioUrl === undefined ? {} : { baseUrl: input.lmStudioUrl }),
    ...(input.fetchImpl === undefined ? {} : { fetchImpl: input.fetchImpl }),
  });
}
