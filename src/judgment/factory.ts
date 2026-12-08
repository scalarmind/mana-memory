// Mana Memory: this module stands in for a module of the hosted service.
// It keeps the names the open modules import and gives the one-person behavior.
import type { OperatorLogFields } from '../mcp/log.ts';
import type { JudgmentDeps } from './runner.ts';

// Mana Memory names no judgment chain, so the deterministic order stands.
export function judgmentDepsForProcess(
  _environment: Readonly<Record<string, string | undefined>>,
  _input: { readonly model: unknown; readonly bounds: unknown; readonly log: (fields: OperatorLogFields) => void },
): JudgmentDeps | undefined {
  return undefined;
}
