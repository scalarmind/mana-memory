// Every tool that createManaMcpServer can register, also the tools that only
// some grant actions get (Move 230). The review queue reads this list to find
// a memory that names a tool that no longer exists. A test holds it equal to
// the registered tools.
export const MANA_MCP_TOOL_NAMES: readonly string[] = [
  'mana_search', 'mana_retrieve', 'mana_context_list', 'mana_context_read', 'mana_provenance',
  'mana_explain_access', 'mana_memory_list', 'mana_standing_instructions', 'mana_memory_read',
  'mana_library_list', 'mana_skill_read', 'mana_skill_pull', 'mana_skill_write', 'mana_skill_upload', 'mana_memory_dismiss', 'mana_remember', 'mana_remember_batch',
  'mana_remember_interaction', 'mana_evidence_feedback', 'mana_session_start', 'mana_session_append',
  'mana_session_read', 'mana_session_commit', 'mana_memory_propose', 'mana_answer',
];
