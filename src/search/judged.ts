// Mana Memory: this module stands in for a module of the hosted service.
// It keeps the names the open modules import and gives the one-person behavior.
// What a search says about its order. `rubricVersion` names the public rule of
// local/judge.ts.
export type SearchJudgment =
  | {
    readonly status: 'judged'; readonly rubricVersion: string; readonly providerId: 'typesafe'; readonly model: string;
    readonly latencyMs: number;
    // The results that TypeSafe scored, and those that never left the machine.
    readonly judged: number; readonly withheld: number;
  }
  | {
    readonly status: 'unavailable'; readonly rubricVersion: string;
    readonly reason: 'no_token' | 'nothing_to_send' | 'token_refused' | 'unreachable' | 'timeout' | 'malformed' | 'paused';
  };
