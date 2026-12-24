// Company edition step 2 (owner, 2026-12-19): an OpenAI-compatible provider for
// the company's own gateway, the product decision the local model boundary asks
// for. No endpoint is shipped: the operator names URL, hosts, model and bearer.
import { readFileSync } from 'node:fs';
import {
  ModelSendNotRecordedError, noteModelRequest, noteModelResponse, recordModelSend, type ModelSendLedger, type ModelSendSurface,
} from './model-use.ts';
import { ModelBusyError, ModelUnreachableError, modelUsage, requestSignal, type JsonSchema, type LocalModelProvider, type ModelUsage } from './provider.ts';

export const REMOTE_MODEL_ENVIRONMENT = {
  url: 'MANA_MODEL_REMOTE_URL',
  allowedHosts: 'MANA_MODEL_REMOTE_ALLOWED_HOSTS',
  model: 'MANA_MODEL_REMOTE_MODEL',
  embedModel: 'MANA_MODEL_REMOTE_EMBED_MODEL',
  tokenFile: 'MANA_MODEL_REMOTE_TOKEN_FILE',
} as const;
const REMOTE_TIMEOUT_MS = 120_000;
const MAX_RESPONSE_BYTES = 5_000_000;
const SURFACE_PATHS: Readonly<Record<ModelSendSurface, string>> = { chat: 'chat/completions', embeddings: 'embeddings' };
// Pure: an entry is a host, or a host:port that also pins the port. The URL
// parser normalizes case and Unicode names, the same way it reads the URL, but
// it drops the default port 443 of https, so the same entry is read as http, where 443 is kept.
interface AllowedHost { readonly hostname: string; readonly port: string | null }
function allowedHost(entry: string): AllowedHost {
  const parsed = URL.canParse(`https://${entry}`) ? new URL(`https://${entry}`) : null;
  if (parsed === null || parsed.pathname !== '/' || parsed.username !== '' || parsed.search !== '' || parsed.hash !== '') {
    throw new Error('MANA_MODEL_REMOTE_ALLOWED_HOSTS must list host names.');
  }
  return { hostname: parsed.hostname, port: parsed.port !== '' ? parsed.port : new URL(`http://${entry}`).port || null };
}

// Pure: an https URL, no userinfo, host exactly in the list; an empty list is an error.
export function allowedRemoteUrl(value: string | undefined, allowedHosts: string | undefined): URL {
  const hosts = (allowedHosts ?? '').split(',').map((host) => host.trim()).filter((host) => host !== '').map(allowedHost);
  if (hosts.length === 0) throw new Error('MANA_MODEL_REMOTE_ALLOWED_HOSTS must name at least one host.');
  const url = URL.canParse(value ?? '') ? new URL(value ?? '') : null;
  if (url === null) throw new Error('MANA_MODEL_REMOTE_URL must be a URL.');
  if (url.protocol !== 'https:') throw new Error('MANA_MODEL_REMOTE_URL must be an https URL.');
  if (url.username !== '' || url.password !== '') throw new Error('MANA_MODEL_REMOTE_URL must not carry credentials.');
  if (!hosts.some((host) => host.hostname === url.hostname && (host.port === null || host.port === (url.port || '443')))) throw new Error('The MANA_MODEL_REMOTE_URL host is not in MANA_MODEL_REMOTE_ALLOWED_HOSTS.');
  url.pathname = url.pathname.replace(/\/+$/u, '');
  url.search = url.hash = '';
  return url;
}

function modelName(value: string | undefined): string {
  const model = (value ?? '').trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,255}$/u.test(model)) throw new Error('MANA_MODEL_REMOTE_MODEL is not a valid model name.');
  return model;
}

// The bearer comes from a mounted file, never from an environment value.
function bearerToken(path: string | undefined): string {
  if (path === undefined || !path.startsWith('/')) throw new Error('MANA_MODEL_REMOTE_TOKEN_FILE must be an absolute path.');
  let token: string;
  try {
    token = readFileSync(path, 'utf8').trim();
  } catch {
    throw new Error('MANA_MODEL_REMOTE_TOKEN_FILE cannot be read.');
  }
  if (!/^[\x21-\x7e]{1,4096}$/u.test(token)) throw new Error('MANA_MODEL_REMOTE_TOKEN_FILE must hold one bearer token.');
  return token;
}

// The body is read with a size cap whether or not the gateway declares a
// length; a read that times out or breaks is an unreachable gateway.
async function cappedText(response: Response): Promise<string> {
  const tooLarge = new RangeError('The remote model response is too large.');
  if (Number(response.headers.get('content-length') ?? 0) > MAX_RESPONSE_BYTES) throw tooLarge;
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const chunk of response.body ?? []) {
      size += chunk.byteLength;
      if (size > MAX_RESPONSE_BYTES) break;
      chunks.push(chunk);
    }
  } catch {
    throw new ModelUnreachableError('Remote model');
  }
  if (size > MAX_RESPONSE_BYTES) throw tooLarge;
  return Buffer.concat(chunks).toString('utf8');
}

export class RemoteCompatibleClient implements LocalModelProvider {
  readonly providerId = 'remote' as const;
  readonly baseUrl: URL;
  // The identity derived output records and keys by: the model at the gateway
  // host and base path, so one gateway never answers for another.
  readonly chatModel: string;
  readonly embedModel: string;
  readonly #chatName: string;
  readonly #embedName: string;
  readonly #basePath: string;
  readonly #token: string;
  readonly #fetch: typeof fetch;
  readonly #ledger: ModelSendLedger;

  constructor(input: {
    readonly url: string | undefined; readonly allowedHosts: string | undefined; readonly model: string | undefined;
    readonly embedModel?: string | undefined; readonly tokenFile: string | undefined; readonly fetchImpl?: typeof fetch | undefined;
    // The ledger of each send; the default is the one the process boundary binds.
    readonly sendLedger?: ModelSendLedger | undefined;
  }) {
    this.baseUrl = allowedRemoteUrl(input.url, input.allowedHosts);
    this.#chatName = modelName(input.model);
    this.#embedName = input.embedModel === undefined || input.embedModel.trim() === ''
      ? this.#chatName : modelName(input.embedModel);
    this.#basePath = this.baseUrl.pathname.replace(/\/+$/u, '');
    this.chatModel = `${this.#chatName}@${this.baseUrl.host}${this.#basePath}`;
    this.embedModel = `${this.#embedName}@${this.baseUrl.host}${this.#basePath}`;
    this.#token = bearerToken(input.tokenFile);
    this.#fetch = input.fetchImpl ?? fetch;
    this.#ledger = input.sendLedger ?? recordModelSend;
  }

  async #post(surface: ModelSendSurface, body: unknown, stop?: AbortSignal): Promise<unknown> {
    // Set the path on a copy: a relative URL such as "//other.host" would leave the listed host.
    const target = new URL(this.baseUrl);
    target.pathname = `${this.#basePath}/${SURFACE_PATHS[surface]}`;
    const payload = JSON.stringify(body);
    // One ledger line before the content leaves the host; no line, no send.
    try {
      await this.#ledger({
        provider: this.providerId, model: surface === 'chat' ? this.chatModel : this.embedModel,
        host: this.baseUrl.host, surface, bytes: Buffer.byteLength(payload, 'utf8'),
      });
    } catch {
      throw new ModelSendNotRecordedError();
    }
    let response: Response;
    try {
      noteModelRequest();
      response = await this.#fetch(target, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.#token}` },
        body: payload,
        redirect: 'error',
        signal: requestSignal(REMOTE_TIMEOUT_MS, stop),
      });
    } catch {
      throw new ModelUnreachableError('Remote model');
    }
    if (response.redirected || (response.status >= 300 && response.status < 400)) throw new Error('The remote model gateway answered with a redirect.');
    if (response.status === 429 || response.status === 503) throw new ModelBusyError('Remote model');
    if (!response.ok) throw new Error(`The remote model gateway returned HTTP ${response.status}.`);
    noteModelResponse();
    try {
      return JSON.parse(await cappedText(response)) as unknown;
    } catch (error) {
      if (error instanceof ModelUnreachableError || error instanceof RangeError) throw error;
      throw new Error('The remote model gateway returned invalid JSON.');
    }
  }

  async structuredChat(input: {
    readonly system: string; readonly prompt: string; readonly schema: JsonSchema; readonly signal?: AbortSignal;
  }): Promise<{ readonly model: string; readonly value: unknown; readonly usage?: ModelUsage }> {
    const envelope = await this.#post('chat', {
      model: this.#chatName,
      messages: [{ role: 'system', content: input.system }, { role: 'user', content: input.prompt }],
      response_format: { type: 'json_schema', json_schema: { name: 'mana_structured_result', strict: true, schema: input.schema } },
      temperature: 0,
      max_tokens: 4096,
      stream: false,
    }, input.signal) as {
      model?: unknown;
      choices?: Array<{ finish_reason?: unknown; message?: { content?: unknown } }>;
      usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
    };
    const choice = envelope.choices?.[0];
    if (choice?.finish_reason === 'length') throw new Error('The remote model structured output is too large.');
    if (typeof choice?.message?.content !== 'string') throw new Error('The remote model gateway returned an invalid chat response.');
    const usage = modelUsage(envelope.usage?.prompt_tokens, envelope.usage?.completion_tokens);
    try {
      const value = JSON.parse(choice.message.content) as unknown;
      return { model: this.chatModel, value, ...(usage === undefined ? {} : { usage }) };
    } catch {
      throw new Error('The remote model gateway returned invalid structured output.');
    }
  }

  async embed(texts: readonly string[]): Promise<readonly (readonly number[])[]> {
    if (texts.length === 0) return [];
    const envelope = await this.#post('embeddings', { model: this.#embedName, input: texts }) as {
      data?: Array<{ index?: unknown; embedding?: unknown }>;
    };
    if (!Array.isArray(envelope.data) || envelope.data.length !== texts.length) {
      throw new Error('The remote model gateway returned an invalid embedding response.');
    }
    const ordered = [...envelope.data].sort((left, right) => Number(left.index) - Number(right.index));
    const vectors = ordered.map((item, index) => {
      if (item.index !== index || !Array.isArray(item.embedding) || item.embedding.length === 0
        || item.embedding.some((value) => typeof value !== 'number' || !Number.isFinite(value))) {
        throw new Error('The remote model gateway returned an invalid embedding vector.');
      }
      return item.embedding as number[];
    });
    if (vectors.some((item) => item.length !== vectors[0]?.length)) {
      throw new Error('The remote model gateway returned embedding vectors with different dimensions.');
    }
    return vectors;
  }
}
