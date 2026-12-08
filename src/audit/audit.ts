import { createHash } from 'node:crypto';
import { canonicalize } from './event-ledger.ts';

export type AuditTier = 'A' | 'B' | 'C' | 'D';
const tierByDecision = new Map<string, AuditTier>([
  ['authorization', 'A'], ['approval', 'A'], ['exposure', 'A'], ['lifecycle', 'A'],
  ['rollback', 'A'], ['rebuild', 'A'], ['canonical_event', 'A'],
  ['retrieval', 'B'], ['access', 'B'], ['operational_trace', 'C'], ['aggregate_telemetry', 'D'],
]);
const contentKeys = new Set(['answer', 'body', 'chunk', 'content', 'excerpt', 'message', 'prompt', 'quote', 'raw', 'text']);

export function auditTier(decisionClass: string): AuditTier | null {
  return tierByDecision.get(decisionClass) ?? null;
}

export function auditContentFindings(value: unknown, maximumDepth = 8): readonly string[] {
  const findings: string[] = [];
  function visit(item: unknown, path: string, depth: number): void {
    if (depth > maximumDepth) {
      findings.push(path || '(root)');
      return;
    }
    if (item === null || typeof item !== 'object') return;
    if (Array.isArray(item)) {
      item.forEach((entry, index) => visit(entry, `${path}[${index}]`, depth + 1));
      return;
    }
    for (const [key, entry] of Object.entries(item as Record<string, unknown>)) {
      const next = path === '' ? key : `${path}.${key}`;
      const tokens = key.toLowerCase().split('_');
      const reference = tokens.some((token) => ['hash', 'id', 'ids', 'reference', 'sha256'].includes(token));
      if (!reference && tokens.some((token) => contentKeys.has(token))) findings.push(next);
      else visit(entry, next, depth + 1);
    }
  }
  visit(value, '', 0);
  return findings;
}

export function auditId(fields: Readonly<Record<string, unknown>>): string {
  return `aud_${createHash('sha256').update(canonicalize(fields)).digest('hex')}`;
}
