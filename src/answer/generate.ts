// Mana Memory: this module stands in for a module of the hosted service.
// It keeps the names the open modules import and gives the one-person behavior.
// Mana Memory has no answer model: mana_answer is not served.
export const ANSWER_STATUSES = ['answered', 'no_answer', 'model_unavailable'] as const;
