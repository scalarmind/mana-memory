// Mana Memory: this module stands in for a module of the hosted service.
// It keeps the names the open modules import and gives the one-person behavior.
// Mana Memory has one judge at most: TypeSafe, with the person's own token
// (local/judge.ts).
import type { Judgeable, Judged } from '../local/judge.ts';

export type JudgmentDeps = {
  readonly order: <T extends Judgeable>(query: string, results: readonly T[]) => Promise<Judged<T>>;
};
