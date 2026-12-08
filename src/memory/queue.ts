// Mana Memory: this module stands in for a module of the hosted service.
// It keeps the names the open modules import and gives the one-person behavior.
// Mana Memory has no review queue, so a memory carries no review signal.
export type ReviewSignal = 'no_key' | 'pointer_shell' | 'end_date_passed' | 'placeholder_title' | 'missing_name'
  | 'duplicate';

export function reviewSignals(_memory: {
  readonly memoryKey: string | null; readonly title: string; readonly preview: string; readonly now: string;
  readonly activeKeys: ReadonlySet<string>; readonly toolNames: ReadonlySet<string>;
  readonly citedKnown: boolean;
}): readonly ReviewSignal[] {
  return [];
}
