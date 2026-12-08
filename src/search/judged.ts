// Mana Memory: this module stands in for a module of the hosted service.
// It keeps the names the open modules import and gives the one-person behavior.
// Mana Memory has no relevance judge; a search reports no judgment.
export type SearchJudgment = { readonly status: 'unavailable'; readonly rubricVersion: string; readonly reason: 'not_configured' };
