// Mana Memory: this module stands in for a module of the hosted service.
// It keeps the names the open modules import and gives the one-person behavior.
export type InterestShadow = {
  readonly modelScore: 0 | 1 | 2 | 3 | 4 | null;
  readonly normalizedScore: number | null;
  readonly mode: 'shadow' | 'active';
};

export function interestShadow(_value: unknown, active = false): InterestShadow {
  return { modelScore: null, normalizedScore: null, mode: active ? 'active' : 'shadow' };
}
