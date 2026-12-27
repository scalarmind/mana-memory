// Mana Memory: the MCP server over HTTP, for a store that runs in a container.
// Each request carries the bearer token of one agent of the person, and the
// request is served under that agent's grant. The server answers only a Host
// header of this machine, so a web page cannot reach it through DNS rebinding,
// and it refuses the Origin header of any page but its own settings page.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { LOCAL_PERSON, memoryChangedMana } from '../application.ts';
import { parseAdminRequest, runAdminCommand } from '../local/admin-commands.ts';
import { startAdminSocket } from '../local/admin-socket.ts';
import { settleExports } from '../local/export-folder.ts';
import { settleMeaning, wakeMeaning } from '../local/meaning.ts';
import { agentForToken, readAgents, type LocalAgent } from '../local/agents.ts';
import { answerSettings } from '../local/settings-http.ts';
import { SettingsSessions } from '../local/settings-sessions.ts';
import { createDatabaseRuntime } from '../storage/database.ts';
import { assertPrivateStateDirectory } from '../storage/state-directory.ts';
import type { RetrievalBounds } from '../config/bounds.ts';
import { clientNameOf, startsWithoutRecords } from './start-records.ts';
import { createManaMcpServer, openGrantSession, standingInstructions, type McpBinding } from './server.ts';

export const LOCAL_HTTP_PORT = 8765;
// The port on the person's machine: a container publishes its own port on
// the one that compose.yaml names.
export function publishedPort(environment: Readonly<Record<string, string | undefined>>, bound: number = LOCAL_HTTP_PORT): number {
  const named = Number(environment['MANA_PUBLISHED_PORT']);
  return Number.isInteger(named) && named > 0 && named <= 65_535 ? named : bound;
}

const MAXIMUM_BODY_BYTES = 4 * 1_024 * 1_024;
const LOCAL_HOSTS = ['127.0.0.1', 'localhost', '[::1]'];

// The host name decides; the port may differ when a container publishes the
// server on another port of the machine.
export function hostIsLocal(host: string | undefined): boolean {
  if (host === undefined) return false;
  const name = /^(\[[0-9a-f:]+\]|[^:]+)(?::[0-9]{1,5})?$/iu.exec(host)?.[1]?.toLowerCase();
  return name !== undefined && LOCAL_HOSTS.includes(name);
}

// An agent sends no Origin. A browser sends one for the page that asks, and
// only the settings page of this server passes, by its own address: a page of another
// local server is refused too, and so is the opaque origin `null`.
export function originIsAllowed(origin: string | undefined, host: string | undefined): boolean {
  return origin === undefined || (hostIsLocal(host) && origin.toLowerCase() === `http://${host}`.toLowerCase());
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

// True when the answer to the JSON-RPC body carries the standing
// instructions: an initialize or a server/discover, as on the hosted service.
export function carriesInstructions(text: string): boolean {
  try {
    const body = JSON.parse(text) as unknown;
    return (Array.isArray(body) ? body : [body]).some((message: { method?: unknown } | null) =>
      message?.method === 'initialize' || message?.method === 'server/discover');
  } catch {
    return false;
  }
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
  readonly instructionsBuild?: typeof standingInstructions;
}): Promise<{ readonly port: number; readonly close: () => Promise<void> }> {
  const paths = await assertPrivateStateDirectory(input.stateDirectory);
  const runtime = await createDatabaseRuntime(paths.database);
  const run = async <T>(action: () => Promise<T>): Promise<T> => runtime.run(action);
  const bounds = input.bounds === undefined ? {} : { bounds: input.bounds };
  const instructionsBuild = input.instructionsBuild ?? standingInstructions;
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
    // The build reads every standing record, and only the opening answer sends it.
    const instructions = context.authInfo?.extra?.['instructed'] === true
      ? await instructionsBuild(binding, {
        run, ...bounds, withoutRecords: startsWithoutRecords(context.authInfo.extra['clientName'] as string | null, binding.actingAgent),
      }) : undefined;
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
  const sessions = new SettingsSessions();
  const server = createServer((incoming, out) => {
    void (async (): Promise<void> => {
      if (!hostIsLocal(incoming.headers.host)) {
        deny(out, 403, 'The Host header is not this machine.');
        return;
      }
      if (!originIsAllowed(incoming.headers.origin, incoming.headers.host)) {
        deny(out, 403, 'The Origin header is not this server.');
        return;
      }
      const path = new URL(incoming.url ?? '/', 'http://127.0.0.1').pathname;
      if (path === '/health') {
        out.writeHead(200, { 'content-type': 'application/json' });
        out.end(JSON.stringify({ status: 'ok' }));
        return;
      }
      if (path === '/settings' || path.startsWith('/settings/api/')) {
        const request = await webRequest(incoming);
        await writeResponse(await run(async () => answerSettings({ request, sessions, stateDirectory: input.stateDirectory })), out);
        return;
      }
      if (path === '/') {
        // Many people open the bare address first.
        out.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
        out.end('Mana Memory runs here. Agents connect to /mcp. For the settings page, run: mana settings\nWith Docker: docker compose exec mana mana settings\n');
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
      const request = await webRequest(incoming);
      const opened = await request.clone().text();
      const instructed = carriesInstructions(opened);
      // Behind the answer: the opening of a session never waits for the model.
      if (instructed) void wakeMeaning(paths.root).catch(() => undefined);
      const response = await handler.fetch(request, {
        authInfo: { token: agent.tokenSha256, clientId: agent.name, scopes: [], extra: { instructed, clientName: clientNameOf(opened) } },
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
  // The command line reaches the store through this server while it runs.
  // Without the socket, the server still serves agents, and the command line
  // names this process as the holder of the store.
  const admin = await startAdminSocket({
    root: paths.root,
    serve: async (request) => {
      const admin = parseAdminRequest(request);
      if (admin.verb === 'settings-link') return { url: `http://127.0.0.1:${publishedPort(process.env, bound)}/settings#${sessions.issueTicket()}` };
      return run(async () => runAdminCommand(input.stateDirectory, admin));
    },
  }).catch((error: unknown) => {
    process.stderr.write(`Mana Memory admin socket is off: ${error instanceof Error ? error.message : String(error)}\n`);
    return undefined;
  });
  // The export folder and the vectors catch up with what an earlier process left undone.
  await run(async () => memoryChangedMana(input.stateDirectory));
  return {
    port: bound,
    close: async () => {
      await admin?.close();
      await new Promise<void>((done) => { server.close(() => done()); });
      await handler.close();
      await settleExports();
      await settleMeaning();
      await runtime.close();
    },
  };
}
