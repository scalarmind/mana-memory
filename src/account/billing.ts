// Mana Memory: this module stands in for a module of the hosted service.
// It keeps the names the open modules import and gives the one-person behavior.
// Mana Memory meters nothing: no plan, no allowance.
export const CALL_LIMIT_MESSAGE = 'The plan limit for calls that use a model is reached for this period; reading and storing still work.';
export const METERED_SURFACES = [
  'mana_search', 'mana_retrieve', 'mana_answer', 'front_search', 'front_summary', 'graph_summary', 'graph_topic_suggest',
] as const;
export type MeteredSurface = typeof METERED_SURFACES[number];
