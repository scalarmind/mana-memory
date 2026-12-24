import { noteModelRequest, noteModelResponse } from './model-use.ts';
import { ModelUnreachableError, type JsonSchema, type LocalModelProvider, type ModelUsage, modelUsage, requestSignal } from './provider.ts';

export const LM_STUDIO_DEFAULT_URL = 'http://127.0.0.1:1234';
export const LM_STUDIO_ENVIRONMENT = {
  url: 'MANA_LM_STUDIO_URL',
  chatModel: 'MANA_LM_STUDIO_CHAT_MODEL',
  embedModel: 'MANA_LM_STUDIO_EMBED_MODEL',
} as const;

function localUrl(value: string): URL {
  const url = new URL(value);
  const local = url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]';
  if (url.protocol !== 'http:' || !local || url.username !== '' || url.password !== '') {
    throw new Error('The LM Studio URL must be an unauthenticated local HTTP URL.');
  }
  url.pathname = '';
  url.search = '';
  url.hash = '';
  return url;
}

function modelName(value: string, kind: string): string {
  const model = value.trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,255}$/u.test(model)) {
    throw new Error(`The LM Studio ${kind} model name is not valid.`);
  }
  return model;
}

async function responseJson(response: Response): Promise<unknown> {
  if (!response.ok) throw new Error(`LM Studio returned HTTP ${response.status}.`);
  noteModelResponse();
  const declared = response.headers.get('content-length');
  if (declared !== null && Number(declared) > 5_000_000) throw new Error('The LM Studio response is too large.');
  const body = await response.text();
  if (body.length > 5_000_000) throw new Error('The LM Studio response is too large.');
  try {
    return JSON.parse(body) as unknown;
  } catch {
    throw new Error('LM Studio returned invalid JSON.');
  }
}

export class LmStudioClient implements LocalModelProvider {
  readonly providerId = 'lmstudio' as const;
  readonly baseUrl: URL;
  readonly chatModel: string;
  readonly embedModel: string;
  readonly fetchImpl: typeof fetch;

  constructor(input: {
    readonly chatModel: string;
    readonly embedModel: string;
    readonly baseUrl?: string;
    readonly fetchImpl?: typeof fetch;
  }) {
    this.baseUrl = localUrl(input.baseUrl ?? LM_STUDIO_DEFAULT_URL);
    this.chatModel = modelName(input.chatModel, 'chat');
    this.embedModel = modelName(input.embedModel, 'embedding');
    this.fetchImpl = input.fetchImpl ?? fetch;
  }

  async structuredChat(input: {
    readonly system: string; readonly prompt: string; readonly schema: JsonSchema; readonly signal?: AbortSignal;
  }): Promise<{ readonly model: string; readonly value: unknown; readonly usage?: ModelUsage }> {
    let response: Response;
    try {
      noteModelRequest();
      response = await this.fetchImpl(new URL('/v1/chat/completions', this.baseUrl), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: this.chatModel,
          messages: [
            { role: 'system', content: input.system },
            { role: 'user', content: input.prompt },
          ],
          response_format: {
            type: 'json_schema',
            json_schema: { name: 'mana_structured_result', strict: true, schema: input.schema },
          },
          temperature: 0,
          max_tokens: 4096,
          stream: false,
        }),
        signal: requestSignal(120_000, input.signal),
      });
    } catch {
      throw new ModelUnreachableError('LM Studio');
    }
    const envelope = await responseJson(response) as {
      model?: unknown;
      choices?: Array<{ finish_reason?: unknown; message?: { content?: unknown } }>;
    };
    const choice = envelope.choices?.[0];
    if (choice?.finish_reason === 'length') throw new Error('The LM Studio structured output is too large.');
    if (typeof envelope.model !== 'string' || typeof choice?.message?.content !== 'string') {
      throw new Error('LM Studio returned an invalid chat response.');
    }
    try {
      const reported = (envelope as { usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } }).usage;
      const usage = modelUsage(reported?.prompt_tokens, reported?.completion_tokens);
      return { model: envelope.model, value: JSON.parse(choice.message.content) as unknown, ...(usage === undefined ? {} : { usage }) };
    } catch {
      throw new Error('LM Studio returned invalid structured output.');
    }
  }

  async embed(texts: readonly string[]): Promise<readonly (readonly number[])[]> {
    if (texts.length === 0) return [];
    let response: Response;
    try {
      noteModelRequest();
      response = await this.fetchImpl(new URL('/v1/embeddings', this.baseUrl), {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: this.embedModel, input: texts }),
        signal: AbortSignal.timeout(120_000),
      });
    } catch {
      throw new ModelUnreachableError('LM Studio');
    }
    const envelope = await responseJson(response) as {
      data?: Array<{ index?: unknown; embedding?: unknown }>;
    };
    if (!Array.isArray(envelope.data) || envelope.data.length !== texts.length) {
      throw new Error('LM Studio returned an invalid embedding response.');
    }
    const ordered = [...envelope.data].sort((left, right) => Number(left.index) - Number(right.index));
    const vectors = ordered.map((item, index) => {
      if (item.index !== index || !Array.isArray(item.embedding) || item.embedding.length === 0
        || item.embedding.some((value) => typeof value !== 'number' || !Number.isFinite(value))) {
        throw new Error('LM Studio returned an invalid embedding vector.');
      }
      return item.embedding as number[];
    });
    const dimensions = vectors[0]?.length;
    if (vectors.some((item) => item.length !== dimensions)) {
      throw new Error('LM Studio returned embedding vectors with different dimensions.');
    }
    return vectors;
  }
}
