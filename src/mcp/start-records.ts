// Whether the text of an initialize leaves the records out (2026-12-26): Codex
// repeats that text behind each tool, and ChatGPT keeps it for days. The name
// that the program gives of itself decides; a program that says nothing we know
// is judged by the agent of its binding. The records are then in the answer of
// mana_standing_instructions only, so this takes text away and adds none.
export function startsWithoutRecords(clientName: string | null, actingAgent: string): boolean {
  const name = (clientName ?? '').toLowerCase();
  if (/codex|chatgpt|openai/u.test(name)) return true;
  if (/claude|anthropic|copilot|cursor|visual studio code|vscode|opencode/u.test(name)) return false;
  return actingAgent === 'agent:codex' || actingAgent === 'agent:chatgpt';
}

// The name of the program in an initialize, or in the metadata of a
// server/discover (protocol 2026-07-28); null when it gives none. Display text.
export function clientNameOf(body: string): string | null {
  try {
    const { params } = JSON.parse(body) as { params?: { clientInfo?: unknown; _meta?: Record<string, unknown> } };
    const info = params?.clientInfo ?? params?._meta?.['io.modelcontextprotocol/clientInfo'];
    const name = (info as { name?: unknown } | null | undefined)?.name;
    return typeof name === 'string' ? name.slice(0, 200) : null;
  } catch {
    return null;
  }
}
