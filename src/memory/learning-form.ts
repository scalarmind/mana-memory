// The form of a learning, checked at the write (2026-12-25). The plugin held
// this check as a script until 1.0.3; a client without the plugin never had
// it. It gives a hint in the answer of the write and never refuses: the
// statement is stored as the person said it. A learning/ record in plain words,
// such as a decision, has no form, so it gets no hint.
//
// Pure: the key and the text in, sentences out. No model, no database.

const FIELD = /^(learned|impact|strategy|scope|also)\s*:(.*)$/iu;
const EMPTY = /^(?:tbd|todo|n\/?a|none|\?+|-+|\.+)?\.?$/iu;

const ASK = {
  learned: 'learned: is empty or missing. Say why the rule holds.',
  impact: 'impact: names nothing seen. Write confirmed=<what was seen> | suspected=<what is not verified, or none>.',
  strategy: 'strategy: is empty or missing. Name the check or the action for the next time; without one, this is an action item and not a learning.',
} as const;

export function learningFormHints(memoryKey: string | null, text: string): readonly string[] {
  if (memoryKey === null || !memoryKey.startsWith('learning/') || memoryKey === 'learning/glossary') return [];
  // A value can stand on the lines below its field.
  const fields = new Map<string, string>();
  let open: string | undefined;
  for (const line of text.split(/\r\n?|\n/u)) {
    const [, name, value] = FIELD.exec(line.trim()) ?? [];
    if (name !== undefined) open = name.toLowerCase();
    if (open !== undefined) fields.set(open, `${fields.get(open) ?? ''} ${value ?? line}`.trim());
  }
  if (!['learned', 'impact', 'strategy'].some((name) => fields.has(name))) return [];
  const filled = (value: string | undefined): boolean => value !== undefined && !EMPTY.test(value.trim());
  const impact = fields.get('impact') ?? '';
  return [
    ...(filled(fields.get('learned')) ? [] : [ASK.learned]),
    ...(filled(/confirmed\s*=([^|]*)/iu.exec(impact)?.[1]) ? [] : [ASK.impact]),
    ...(filled(fields.get('strategy')) ? [] : [ASK.strategy]),
  ];
}
