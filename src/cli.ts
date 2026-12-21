#!/usr/bin/env node
// Mana Memory: the command line of the one-person edition.
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  grantLocalAgentMana, initializeMana, listMemoriesMana, rememberInteractionMana, revokeLocalAgentMana, searchMana, verifyLedgerMana,
} from './application.ts';
import { readRetrievalBounds } from './config/bounds.ts';
import { actingAgentOf, agentName, newAgentToken, readAgents, tokenSha256, writeAgents } from './local/agents.ts';
import { explainStoreFailure } from './local/store-version.ts';
import { connectCommands, connectedPrompt } from './mcp/connect-prompt.ts';
import { LOCAL_HTTP_PORT, startLocalHttpServer } from './mcp/local-http.ts';
import { startManaMcpServer } from './mcp/server.ts';
import { sha256Hex } from './knowledge/artifact-identity.ts';
import { assertPrivateStateDirectory } from './storage/state-directory.ts';
import { LOCAL_PERSON } from './application.ts';

const MEMORY_TYPES = ['event', 'preference', 'entity_state', 'case'] as const;
type MemoryType = typeof MEMORY_TYPES[number];

const USAGE = `Mana Memory: a memory store for your AI agents, on your machine.

Usage: mana <command> [options]

  init                         Create the store.
  agent add <name>             Give an agent access; prints its token once.
  agent list                   List the agents.
  agent remove <name>          Remove an agent's token.
  mcp --agent <name>           Serve MCP over stdio for one agent.
  serve [--host H] [--port P]  Serve MCP over HTTP at /mcp (default 127.0.0.1:${LOCAL_HTTP_PORT}).
  remember --key K --text T    Store a statement under a key (--title, --type).
  search <query>               Search the store.
  memory list [--prefix P]     List the active records.
  prompt                       Print the prompt to paste into a connected agent.
  verify                       Check every event of the store's ledger.

The store is in --state, or MANA_STATE, or ~/.mana-memory.`;

type Output = { readonly log: (line: string) => void; readonly error: (line: string) => void };

function optionValue(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  const value = args[index + 1];
  if (value === undefined || value.startsWith('--')) throw new Error(`The ${name} option needs a value.`);
  return value;
}

function required(args: readonly string[], name: string): string {
  const value = optionValue(args, name);
  if (value === undefined) throw new Error(`The ${name} option is required.`);
  return value;
}

// The words of the command, without the options and their values.
function words(args: readonly string[]): readonly string[] {
  const out: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] as string;
    if (arg.startsWith('--')) index += 1;
    else out.push(arg);
  }
  return out;
}

// The path of this file, for the commands that start the stdio server.
const CLI_PATH = fileURLToPath(import.meta.url);

// The store folder the person named, or undefined for the default one.
function stateOption(args: readonly string[], environment: Readonly<Record<string, string | undefined>>): string | undefined {
  return optionValue(args, '--state') ?? environment['MANA_STATE'];
}

export function stateDirectoryOf(args: readonly string[], environment: Readonly<Record<string, string | undefined>>): string {
  return resolve(optionValue(args, '--state') ?? environment['MANA_STATE'] ?? resolve(homedir(), '.mana-memory'));
}

export async function main(
  args: readonly string[],
  environment: Readonly<Record<string, string | undefined>> = process.env,
  output: Output = { log: (line) => console.log(line), error: (line) => console.error(line) },
): Promise<number> {
  const [command, sub, name] = words(args);
  if (command === undefined || command === 'help' || args.includes('--help')) {
    output.log(USAGE);
    return command === undefined ? 2 : 0;
  }
  let stateDirectory: string | undefined;
  try {
    stateDirectory = stateDirectoryOf(args, environment);
    if (command === 'init') {
      const paths = await initializeMana(stateDirectory);
      output.log(`Mana Memory store ready at ${paths.root}.`);
      output.log('Next: mana agent add <name>');
      return 0;
    }
    if (command === 'agent' && sub === 'add' && name !== undefined) {
      const paths = await assertPrivateStateDirectory(stateDirectory);
      const agents = await readAgents(paths.root);
      const held = agentName(name);
      if (agents.some((agent) => agent.name === held)) throw new Error(`The agent ${held} exists. Remove it first to issue a new token.`);
      const actingAgent = actingAgentOf(held);
      const grant = await grantLocalAgentMana({ stateDirectory, actingAgent });
      const token = newAgentToken();
      await writeAgents(paths.root, [...agents, {
        name: held, actingAgent, grantId: grant.grantId, tokenSha256: tokenSha256(token), createdAt: new Date().toISOString(),
      }]);
      output.log(`Agent ${held} added.`);
      output.log(`Token (shown once): ${token}`);
      output.log('');
      // In the container, the agent runs on the machine and reaches the
      // published port; a stdio command would name a path inside the image.
      if (environment['MANA_IN_CONTAINER'] === '1') {
        output.log('Connect it over HTTP once the server runs (docker compose up -d):');
        output.log(`  Claude Code: claude mcp add --transport http mana http://127.0.0.1:${LOCAL_HTTP_PORT}/mcp --header "Authorization: Bearer <token>"`);
        output.log(`  Other:       an HTTP MCP server at http://127.0.0.1:${LOCAL_HTTP_PORT}/mcp with the header Authorization: Bearer <token>`);
      } else {
        output.log('Connect it over stdio (no token needed):');
        const named = stateOption(args, environment) === undefined ? {} : { stateDirectory };
        for (const line of connectCommands({ cli: CLI_PATH, agent: held, ...named })) output.log(`  ${line}`);
        output.log(`Or over HTTP: run mana serve, and send the token as a bearer token to http://127.0.0.1:${LOCAL_HTTP_PORT}/mcp.`);
      }
      output.log('');
      output.log('Then paste this into the agent (mana prompt prints it again):');
      output.log(connectedPrompt());
      return 0;
    }
    if (command === 'agent' && sub === 'list') {
      const paths = await assertPrivateStateDirectory(stateDirectory);
      for (const agent of await readAgents(paths.root)) output.log(`${agent.name}\t${agent.grantId}\t${agent.createdAt}`);
      return 0;
    }
    if (command === 'agent' && sub === 'remove' && name !== undefined) {
      const paths = await assertPrivateStateDirectory(stateDirectory);
      const agents = await readAgents(paths.root);
      const removed = agents.find((agent) => agent.name === name);
      if (removed === undefined) throw new Error(`No agent is named ${name}.`);
      // The grant goes first: when the token write fails after it, the token
      // reaches a revoked grant and opens nothing.
      await revokeLocalAgentMana({ stateDirectory, grantId: removed.grantId });
      await writeAgents(paths.root, agents.filter((agent) => agent !== removed));
      output.log(`Agent ${name} removed. Its grant is revoked and its token no longer opens the store.`);
      return 0;
    }
    if (command === 'mcp') {
      const paths = await assertPrivateStateDirectory(stateDirectory);
      const held = agentName(required(args, '--agent'));
      const agent = (await readAgents(paths.root)).find((entry) => entry.name === held);
      if (agent === undefined) throw new Error(`No agent is named ${held}. Run: mana agent add ${held}`);
      startManaMcpServer({
        stateDirectory, grantId: agent.grantId, principalId: LOCAL_PERSON, actingAgent: agent.actingAgent,
      }, { bounds: readRetrievalBounds(environment) });
      return 0;
    }
    if (command === 'serve') {
      const portText = optionValue(args, '--port') ?? environment['MANA_PORT'];
      const port = portText === undefined ? LOCAL_HTTP_PORT : Number(portText);
      if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('The port must be a number from 1 to 65535.');
      const host = optionValue(args, '--host') ?? environment['MANA_HOST'] ?? '127.0.0.1';
      const handle = await startLocalHttpServer({ stateDirectory, host, port, bounds: readRetrievalBounds(environment) });
      output.log(`Mana Memory MCP is listening on ${host}:${handle.port}/mcp.`);
      const stop = (): void => { void handle.close().then(() => process.exit(0)); };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      return 0;
    }
    if (command === 'remember') {
      const memoryKey = required(args, '--key');
      const text = required(args, '--text');
      const memoryType = (optionValue(args, '--type') ?? 'case') as MemoryType;
      if (!MEMORY_TYPES.includes(memoryType)) throw new Error(`The --type option is one of ${MEMORY_TYPES.join(', ')}.`);
      const title = optionValue(args, '--title');
      const stored = await rememberInteractionMana({
        stateDirectory, memoryType, text, memoryKey,
        interactionId: `cli-${sha256Hex(`${memoryKey}\n${text}`).slice(0, 24)}`,
        ...(title === undefined ? {} : { title }),
      });
      output.log(JSON.stringify({ artifactId: stored.artifactId, outcome: stored.outcome, memoryKey }, null, 2));
      return 0;
    }
    if (command === 'search' && sub !== undefined) {
      const query = words(args).slice(1).join(' ');
      const results = await searchMana({ stateDirectory, query });
      output.log(JSON.stringify(results.slice(0, 10).map((result) => ({
        artifactId: result.artifactId, title: result.title, excerpt: result.excerpt,
      })), null, 2));
      return 0;
    }
    if (command === 'memory' && sub === 'list') {
      const prefix = optionValue(args, '--prefix');
      const memories = await listMemoriesMana({
        stateDirectory, state: 'active', limit: 100, ...(prefix === undefined ? {} : { memoryKeyPrefix: prefix }),
      });
      for (const memory of memories) output.log(`${memory.memoryKey ?? '-'}\t${memory.title ?? ''}`);
      return 0;
    }
    if (command === 'verify') {
      const walked = await verifyLedgerMana({ stateDirectory });
      if (walked.ok) {
        output.log(`The ledger is intact: ${walked.events} events.`);
        return 0;
      }
      output.error(`The ledger is broken at event ${walked.brokenAt.toString()} (${walked.rule}).`);
      return 1;
    }
    if (command === 'prompt') {
      output.log(connectedPrompt());
      return 0;
    }
    output.error(USAGE);
    return 2;
  } catch (failure) {
    const error = await explainStoreFailure(stateDirectory, failure);
    output.error(error instanceof Error ? error.message : 'Mana Memory failed with an unknown error.');
    return 1;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exitCode = await main(process.argv.slice(2));
}
