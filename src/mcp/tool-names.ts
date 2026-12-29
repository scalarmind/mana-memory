// Every tool that createManaMcpServer can register, also the tools that only
// some grant actions get (Move 230). The review queue reads this list to find
// a memory that names a tool that no longer exists. A test holds it equal to
// the registered tools.
export const MANA_MCP_TOOL_NAMES: readonly string[] = [
  'mana_search', 'mana_retrieve', 'mana_context_list', 'mana_context_read', 'mana_provenance',
  'mana_memory_list', 'mana_standing_instructions', 'mana_memory_read',
  'mana_library_list', 'mana_skill_read', 'mana_skill_pull', 'mana_skill_write', 'mana_skill_upload', 'mana_memory_dismiss', 'mana_remember', 'mana_remember_batch',
  'mana_remember_interaction', 'mana_evidence_feedback', 'mana_answer',
];

// A tool that left, with what a client reads that still calls it. A client
// can hold an old list of tools for days, and "not found" would read as a fault.
// The day of the deploy that takes them out.
export const TOOLS_LEFT_ON = '30 December 2026';
const SESSIONS_LEFT = `was removed on ${TOOLS_LEFT_ON}: Mana no longer records a session. To keep a decision or a result, use mana_remember_interaction. mana_standing_instructions gives the start text. Ask your client to load the tools again.`;
export const RETIRED_TOOLS: Readonly<Record<string, string>> = {
  mana_explain_access: `mana_explain_access was removed on ${TOOLS_LEFT_ON}. Read "readers" in the answer of a read or a write: it names who can read the record. Ask your client to load the tools again.`,
  mana_session_start: `mana_session_start ${SESSIONS_LEFT}`,
  mana_session_append: `mana_session_append ${SESSIONS_LEFT}`,
  mana_session_commit: `mana_session_commit ${SESSIONS_LEFT}`,
  mana_session_read: `mana_session_read was removed on ${TOOLS_LEFT_ON}. The stored messages stay: mana_search finds them and mana_context_read opens one, for the person who wrote them. Ask your client to load the tools again.`,
  mana_memory_propose: `mana_memory_propose was removed on ${TOOLS_LEFT_ON}. Show the statement to the person, and store it with mana_remember_interaction when they agree. mana_memory_list with state "proposed" still lists the old proposals. Ask your client to load the tools again.`,
};
