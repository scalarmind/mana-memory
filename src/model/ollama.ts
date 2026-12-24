export const OLLAMA_DEFAULT_URL = 'http://127.0.0.1:11434';
export const OLLAMA_DEFAULT_CHAT_MODEL = 'gemma4:e4b';
export const OLLAMA_DEFAULT_EMBED_MODEL = 'embeddinggemma';

export const OLLAMA_ENVIRONMENT = {
  url: 'MANA_OLLAMA_URL',
  chatModel: 'MANA_OLLAMA_CHAT_MODEL',
  embedModel: 'MANA_OLLAMA_EMBED_MODEL',
} as const;

import { noteModelRequest, noteModelResponse } from './model-use.ts';
import { ModelUnreachableError, type JsonSchema, type LocalModelProvider, type ModelUsage, modelUsage, requestSignal } from './provider.ts';

function localOllamaUrl(value: string): URL {
  const url = new URL(value);
  const local = url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]';
  if (url.protocol !== 'http:' || !local || url.username !== '' || url.password !== '') {
    throw new Error('The Ollama URL must be an unauthenticated local HTTP URL.');
  }
  url.pathname = url.pathname.replace(/\/$/u, '');
  url.search = '';
  url.hash = '';
  return url;
}

function modelName(value: string): string {
  const model = value.trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u.test(model)) {
    throw new Error('The Ollama model name is not valid.');
  }
  return model;
}

async function responseJson(response: Response): Promise<unknown> {
  if (!response.ok) throw new Error(`Ollama returned HTTP ${response.status}.`);
  noteModelResponse();
  const declared = response.headers.get('content-length');
  if (declared !== null && Number(declared) > 5_000_000) throw new Error('The Ollama response is too large.');
  const body = await response.text();
  if (body.length > 5_000_000) throw new Error('The Ollama response is too large.');
  try {
    return JSON.parse(body);
  } catch {
    throw new Error('Ollama returned invalid JSON.');
  }
}

export class OllamaClient implements LocalModelProvider {
  readonly providerId = 'ollama' as const;
  readonly baseUrl: URL;
  readonly chatModel: string;
  readonly embedModel: string;
  readonly fetchImpl: typeof fetch;

  constructor(input: {
    readonly baseUrl?: string;
    readonly chatModel?: string;
    readonly embedModel?: string;
    readonly fetchImpl?: typeof fetch;
  } = {}) {
    this.baseUrl = localOllamaUrl(input.baseUrl ?? OLLAMA_DEFAULT_URL);
    this.chatModel = modelName(input.chatModel ?? OLLAMA_DEFAULT_CHAT_MODEL);
    this.embedModel = modelName(input.embedModel ?? OLLAMA_DEFAULT_EMBED_MODEL);
    this.fetchImpl = input.fetchImpl ?? fetch;
  }

  async structuredChat(input: {
    readonly system: string;
    readonly prompt: string;
    readonly schema: JsonSchema; readonly signal?: AbortSignal;
  }): Promise<{ readonly model: string; readonly value: unknown; readonly usage?: ModelUsage }> {
    let response: Response;
    try {
      noteModelRequest();
      response = await this.fetchImpl(new URL('/api/chat', this.baseUrl), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: this.chatModel,
          messages: [
            { role: 'system', content: input.system },
            { role: 'user', content: input.prompt },
          ],
          stream: false,
          think: false,
          format: input.schema,
          options: { temperature: 0, num_ctx: 32768, num_predict: 4096 },
        }),
        signal: requestSignal(120_000, input.signal),
      });
    } catch {
      throw new ModelUnreachableError('Ollama');
    }
    const envelope = await responseJson(response) as {
      model?: unknown;
      message?: { content?: unknown };
      done?: unknown;
      done_reason?: unknown;
    };
    if (typeof envelope.model !== 'string' || envelope.done !== true
      || typeof envelope.message?.content !== 'string') {
      throw new Error('Ollama returned an invalid chat response.');
    }
    if (envelope.done_reason === 'length') {
      throw new Error('The Ollama structured output is too large.');
    }
    try {
      const counts = envelope as { prompt_eval_count?: unknown; eval_count?: unknown };
      const usage = modelUsage(counts.prompt_eval_count, counts.eval_count);
      return { model: envelope.model, value: JSON.parse(envelope.message.content), ...(usage === undefined ? {} : { usage }) };
    } catch {
      throw new Error('Ollama returned invalid structured output.');
    }
  }

  async embed(texts: readonly string[]): Promise<readonly (readonly number[])[]> {
    if (texts.length === 0) return [];
    let response: Response;
    try {
      noteModelRequest();
      response = await this.fetchImpl(new URL('/api/embed', this.baseUrl), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: this.embedModel, input: texts, truncate: false }),
        signal: AbortSignal.timeout(120_000),
      });
    } catch {
      throw new ModelUnreachableError('Ollama');
    }
    const envelope = await responseJson(response) as { embeddings?: unknown };
    if (!Array.isArray(envelope.embeddings) || envelope.embeddings.length !== texts.length) {
      throw new Error('Ollama returned an invalid embedding response.');
    }
    const embeddings = envelope.embeddings.map((item) => {
      if (!Array.isArray(item) || item.length === 0
        || item.some((value) => typeof value !== 'number' || !Number.isFinite(value))) {
        throw new Error('Ollama returned an invalid embedding vector.');
      }
      return item as number[];
    });
    const dimensions = embeddings[0]?.length;
    if (embeddings.some((item) => item.length !== dimensions)) {
      throw new Error('Ollama returned embedding vectors with different dimensions.');
    }
    return embeddings;
  }
}
