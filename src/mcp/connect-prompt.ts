// Mana Memory: this module stands in for a module of the hosted service.
// It keeps the names the open modules import and gives the one-person behavior.
// The rules every connected agent reads in the standing instructions.
import { createHash } from 'node:crypto';

export const RULES_CHANGED_AT = '2026-12-03';

export const OPERATING_RULES = [
  '1. Give each record a fresh interactionId; a reused one revises the record before it. To correct a record, store the same key with a changeReason.',
  '2. A name and a date on a decision are attribution, not personal data.',
  '3. Never store a secret, a password or a key.',
  '4. Read these instructions again before you store anything after a long stretch of work.',
  '5. When the revision above differs from the one you read, follow the new one.',
].join('\n');

export const RULES_VERSION = createHash('sha256').update(OPERATING_RULES, 'utf8').digest('hex').slice(0, 12);

export function operatingRulesSection(): string {
  return [
    `## How to work with this store (revision ${RULES_VERSION}, ${RULES_CHANGED_AT})`,
    OPERATING_RULES,
  ].join('\n');
}
