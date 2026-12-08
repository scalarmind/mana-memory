// Mana Memory: this module stands in for a module of the hosted service.
// It keeps the names the open modules import and gives the one-person behavior.
// Mana Memory has no judgment chain: no relevance judge runs.
export type JudgmentDeps = { readonly chain: readonly never[]; readonly timeoutMs: number };
