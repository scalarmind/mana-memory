// Mana Memory: this module stands in for a module of the hosted service.
// It keeps the names the open modules import and gives the one-person behavior.
export const LOCAL_CODING_AGENTS: readonly string[] = Object.freeze(['agent:claude-code', 'agent:codex', 'agent:copilot']);

// Every agent of Mana Memory is an agent of the one person, on that person's
// machine, so each one gets the operating rules and the install of the Mana
// Memory block, whatever name the person gave it. The name selects text
// only; it never grants or refuses anything.
export function isLocalCodingAgent(_actingAgent: string): boolean {
  return true;
}
