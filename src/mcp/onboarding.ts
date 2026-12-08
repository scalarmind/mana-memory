// Mana Memory: this module stands in for a module of the hosted service.
// It keeps the names the open modules import and gives the one-person behavior.
export const LOCAL_CODING_AGENTS: readonly string[] = Object.freeze(['agent:claude-code', 'agent:codex', 'agent:copilot']);

export function isLocalCodingAgent(actingAgent: string): boolean {
  return LOCAL_CODING_AGENTS.includes(actingAgent);
}
