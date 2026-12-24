// Mana Memory: the agents of the person. Each agent holds one grant and one
// bearer token for the HTTP MCP server. The store keeps the SHA-256 of each
// token, never the token, in a private file of the state directory.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { writePrivateFile } from '../storage/private-file.ts';

export type LocalAgent = {
  readonly name: string;
  readonly actingAgent: string;
  readonly grantId: string;
  readonly tokenSha256: string;
  readonly createdAt: string;
};

const AGENT_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/u;
const AGENTS_FILE = 'agents.json';
const TOKEN_PREFIX = 'mana_memory_';

export function agentName(value: string): string {
  if (!AGENT_NAME.test(value)) throw new Error('An agent name is lowercase letters, digits, dot, dash or underscore, at most 64 characters.');
  return value;
}

export function actingAgentOf(name: string): string {
  return `agent:${agentName(name)}`;
}

// The environment variable that holds an agent's token in the person's shell.
// Two names can map to one variable; agent add refuses the second of them.
export function tokenVariable(name: string): string {
  return `MANA_TOKEN_${agentName(name).toUpperCase().replaceAll(/[^A-Z0-9]/gu, '_')}`;
}

export function newAgentToken(): string {
  return `${TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
}

export function tokenSha256(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function validAgent(value: unknown): value is LocalAgent {
  if (typeof value !== 'object' || value === null) return false;
  const held = value as Record<string, unknown>;
  return typeof held['name'] === 'string' && AGENT_NAME.test(held['name'])
    && held['actingAgent'] === `agent:${held['name']}`
    && typeof held['grantId'] === 'string' && /^grt_[0-9a-f]{40}$/u.test(held['grantId'])
    && typeof held['tokenSha256'] === 'string' && /^[0-9a-f]{64}$/u.test(held['tokenSha256'])
    && typeof held['createdAt'] === 'string';
}

// Fails closed: a file that is not the expected shape refuses every agent.
export async function readAgents(stateRoot: string): Promise<readonly LocalAgent[]> {
  let text: string;
  try {
    text = await readFile(join(stateRoot, AGENTS_FILE), 'utf8');
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ENOENT') return [];
    throw error;
  }
  const parsed = JSON.parse(text) as unknown;
  const agents = typeof parsed === 'object' && parsed !== null ? (parsed as { agents?: unknown }).agents : undefined;
  if (!Array.isArray(agents) || !agents.every(validAgent)) throw new Error('The agents file of the store is not valid.');
  return agents;
}

export async function writeAgents(stateRoot: string, agents: readonly LocalAgent[]): Promise<void> {
  await writePrivateFile(join(stateRoot, AGENTS_FILE), `${JSON.stringify({ agents }, null, 2)}\n`);
}

// The agent that holds this token, or undefined. Each comparison takes the
// same time whatever the token is.
export function agentForToken(agents: readonly LocalAgent[], token: string): LocalAgent | undefined {
  const presented = Buffer.from(tokenSha256(token), 'hex');
  let found: LocalAgent | undefined;
  for (const agent of agents) {
    if (timingSafeEqual(presented, Buffer.from(agent.tokenSha256, 'hex'))) found = agent;
  }
  return found;
}
