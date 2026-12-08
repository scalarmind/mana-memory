// Mana Memory: the MCP server over HTTP, for a store that runs in a container.
// Each request carries the bearer token of one agent of the person, and the
// request is served under that agent's grant. The server answers only a Host
// header of this machine, so a web page cannot reach it through DNS rebinding.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { LOCAL_PERSON } from '../application.ts';
import { agentForToken, readAgents, type LocalAgent } from '../local/agents.ts';
import { createDatabaseRuntime } from '../storage/database.ts';
import { assertPrivateStateDirectory } from '../storage/state-directory.ts';
import type { RetrievalBounds } from '../config/bounds.ts';
import { createManaMcpServer, openGrantSession, standingInstructions, type McpBinding } from './server.ts';

export const LOCAL_HTTP_PORT = 8765;
const MAXIMUM_BODY_BYTES = 4 * 1_024 * 1_024;
const LOCAL_HOSTS = ['127.0.0.1', 'localhost', '[::1]'];

// The host name decides; the port may differ when a container publishes the
// server on another port of the machine.
export function hostIsLocal(host: string | undefined): boolean {
  if (host === undefined) return false;
  const name = /^(\[[0-9a-f:]+\]|[^:]+)(?::[0-9]{1,5})?$/iu.exec(host)?.[1]?.toLowerCase();
  return name !== undefined && LOCAL_HOSTS.includes(name);
}

export function bearerToken(header: string | undefined): string | undefined {
  const match = /^Bearer ([A-Za-z0-9_-]{16,200})$/u.exec(header ?? '');
  return match?.[1];
}

async function webRequest(incoming: IncomingMessage): Promise<Request> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of incoming) {
    size += (chunk as Buffer).byteLength;
    if (size > MAXIMUM_BODY_BYTES) throw new Error('The request body is too large.');
    chunks.push(chunk as Buffer);
  }
  const body = Buffer.concat(chunks);
  const headers: [string, string][] = [];
  for (const [name, value] of Object.entries(incoming.headers)) {
    if (value === undefined) continue;
    for (const entry of Array.isArray(value) ? value : [value]) headers.push([name, entry]);
  }
  return new Request(`http://127.0.0.1${incoming.url ?? '/'}`, {
    method: incoming.method ?? 'GET', headers, body: body.byteLength === 0 ? null : body,
  });
}

async function writeResponse(response: Response, out: ServerResponse): Promise<void> {
  out.writeHead(response.status, Object.fromEntries(response.headers.entries()));
  out.end(response.body === null ? undefined : Buffer.from(await response.arrayBuffer()));
}

function deny(out: ServerResponse, status: number, message: string): void {
  out.writeHead(status, {
    'content-type': 'application/json',
    ...(status === 401 ? { 'www-authenticate': 'Bearer' } : {}),
  });
  out.end(JSON.stringify({ error: message }));
}

export async function startLocalHttpServer(input: {
  readonly stateDirectory: string;
  readonly host?: string;
  readonly port?: number;
  readonly bounds?: RetrievalBounds;
}): Promise<{ readonly port: number; readonly close: () => Promise<void> }> {
  const paths = await assertPrivateStateDirectory(input.stateDirectory);
  const runtime = await createDatabaseRuntime(paths.database);
  const run = async <T>(action: () => Promise<T>): Promise<T> => runtime.run(action);
  const bounds = input.bounds === undefined ? {} : { bounds: input.bounds };
  const bindingOf = (agent: LocalAgent): McpBinding => ({
    stateDirectory: input.stateDirectory, grantId: agent.grantId,
    principalId: LOCAL_PERSON, actingAgent: agent.actingAgent,
  });
  const handler = createMcpHandler(async (context) => {
    const agents = await readAgents(paths.root);
    const agent = agents.find((held) => held.name === context.authInfo?.clientId);
    if (agent === undefined) throw new Error('The request carries no agent.');
    const binding = bindingOf(agent);
    // A grant that does not resolve holds no action, so no tool is listed.
    const allowedActions = await openGrantSession(binding, { run });
    const instructions = await standingInstructions(binding, { run, ...bounds });
    return createManaMcpServer(binding, {
      run, ...bounds, ...(instructions === undefined ? {} : { instructions }),
      allowedActions: allowedActions ?? [],
    });
  }, {
    legacy: 'stateless',
    responseMode: 'json',
    maxSubscriptions: 0,
    onerror: (error) => process.stderr.write(`Mana MCP handler error: ${error.message}\n`),
  });
  const server = createServer((incoming, out) => {
    void (async (): Promise<void> => {
      if (!hostIsLocal(incoming.headers.host)) {
        deny(out, 403, 'The Host header is not this machine.');
        return;
      }
      const path = new URL(incoming.url ?? '/', 'http://127.0.0.1').pathname;
      if (path === '/health') {
        out.writeHead(200, { 'content-type': 'application/json' });
        out.end(JSON.stringify({ status: 'ok' }));
        return;
      }
      if (path !== '/mcp') {
        deny(out, 404, 'Not found.');
        return;
      }
      const token = bearerToken(incoming.headers.authorization);
      const agent = token === undefined ? undefined : agentForToken(await readAgents(paths.root), token);
      if (agent === undefined) {
        deny(out, 401, 'A valid agent token is required.');
        return;
      }
      const response = await handler.fetch(await webRequest(incoming), {
        authInfo: { token: agent.tokenSha256, clientId: agent.name, scopes: [] },
      });
      await writeResponse(response, out);
    })().catch((error: unknown) => {
      process.stderr.write(`Mana MCP HTTP error: ${error instanceof Error ? error.message : String(error)}\n`);
      if (!out.headersSent) deny(out, 500, 'The request failed.');
      else out.end();
    });
  });
  const bound = await new Promise<number>((resolvePort, rejectPort) => {
    server.once('error', rejectPort);
    server.listen(input.port ?? LOCAL_HTTP_PORT, input.host ?? '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') rejectPort(new Error('The MCP HTTP server has no port.'));
      else resolvePort(address.port);
    });
  });
  return {
    port: bound,
    close: async () => {
      await new Promise<void>((done) => { server.close(() => done()); });
      await handler.close();
      await runtime.close();
    },
  };
}
