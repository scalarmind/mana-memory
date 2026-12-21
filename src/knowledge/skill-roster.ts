// The skill roster (Moves 177 and 189): what skills exist, told to a connected
// agent for a few percent of what the bodies cost. Each line is the key, the
// front-matter description, and the parts by path, so an agent can fetch the
// body with mana_skill_read and a part when the task reaches it. Pure: the
// caller passes only the skills the requester may read.
import type { SkillPartClass } from './skill-bundle.ts';

export const SKILL_ROSTER_MAXIMUM_BYTES = 2_000;
const DESCRIPTION_MAXIMUM_CHARACTERS = 160;

export type SkillRosterEntry = {
  readonly skillKey: string;
  readonly artifactId: string;
  readonly description: string | null;
  readonly parts: readonly { readonly path: string; readonly partClass: SkillPartClass }[];
  // A skill hosted elsewhere (owner, 2026-09-23): the store keeps where it
  // lives, not a copy, and an agent installs it from there.
  readonly hostedAt?: string;
  // Issue #904: true for a skill the organization wrote, which the MCP
  // server lists as a resource; absent for an imported public skill.
  readonly organization?: true;
};

// The address a reference card names in its front matter, or null for a
// skill the store holds in full.
export function skillHostedAt(body: string): string | null {
  const front = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(body.trimStart());
  const line = front?.[1] === undefined ? undefined : /^hosted_at:\s*(\S+)\s*$/mu.exec(front[1])?.[1];
  if (line === undefined) return null;
  try {
    const url = new URL(line);
    return url.protocol === 'https:' && url.username === '' && url.password === '' ? url.href : null;
  } catch {
    return null;
  }
}

// Issue #1129: a pin names one upstream revision of a hosted skill and the
// manifest digest of its bundle. The store keeps the pin, never the bytes.
export type SkillHostedPin = { readonly revision: string; readonly digest: string };
export const SKILL_PIN_REVISION = /^[A-Za-z0-9][A-Za-z0-9._+\/-]{0,99}$/u;
export const SKILL_PIN_DIGEST = /^[0-9a-f]{64}$/u;

// The pin a reference card records, or null for an unpinned card.
export function skillHostedPin(body: string): SkillHostedPin | null {
  const front = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(body.trimStart())?.[1];
  const revision = front === undefined ? undefined : /^hosted_revision:\s*(\S+)\s*$/mu.exec(front)?.[1];
  const digest = front === undefined ? undefined : /^hosted_digest:\s*sha256:(\S+)\s*$/mu.exec(front)?.[1];
  return revision === undefined || digest === undefined || !SKILL_PIN_REVISION.test(revision) || !SKILL_PIN_DIGEST.test(digest)
    ? null : { revision, digest };
}

// The body a reference is stored as: a small skill whose front matter names
// the hosted address, so every reader of the store sees the same pointer.
// Issue #1129: a pin, when given, is recorded in the card, so a pull returns
// the address, the revision and the digest the hosted bundle must have.
export function skillReferenceCard(input: {
  readonly name: string; readonly description: string; readonly hostedAt: string; readonly pin?: SkillHostedPin;
}): string {
  const description = input.description.replace(/\s+/gu, ' ').trim();
  return [
    '---', `name: ${input.name}`, `description: ${description}`, `hosted_at: ${input.hostedAt}`,
    ...(input.pin === undefined ? [] : [`hosted_revision: ${input.pin.revision}`, `hosted_digest: sha256:${input.pin.digest}`]), '---',
    `# ${input.name}`, '',
    `This skill is hosted at ${input.hostedAt}. Read it or install it from there; the store keeps this reference, not a copy.`, '',
  ].join('\n');
}

// The description a SKILL.md declares in its YAML front matter, the field
// the Anthropic skills system reads to decide when a skill applies.
export function skillDescription(body: string): string | null {
  const front = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(body.trimStart());
  if (front?.[1] === undefined) return null;
  const line = /^description:\s*(.+)$/mu.exec(front[1])?.[1]?.trim();
  if (line === undefined || line === '') return null;
  return line.replace(/^(["'])(.*)\1$/u, '$2').replace(/\s+/gu, ' ').trim();
}

function rosterLine(entry: SkillRosterEntry): string {
  const description = entry.description === null ? '' : ` — ${entry.description.length <= DESCRIPTION_MAXIMUM_CHARACTERS
    ? entry.description : `${entry.description.slice(0, DESCRIPTION_MAXIMUM_CHARACTERS - 1).trimEnd()}…`}`;
  const parts = entry.hostedAt !== undefined ? ` · hosted at ${entry.hostedAt}`
    : entry.parts.length === 0 ? ''
      : ` · parts: ${entry.parts.map((part) => (part.partClass === 'executable' ? `${part.path} (code)` : part.path)).join(', ')}`;
  return `\n- ${entry.skillKey}${description}${parts}`;
}

// The roster section, bounded; skills past the bound are counted with the
// call that finds them. Empty when there is no skill.
export function skillRosterSection(entries: readonly SkillRosterEntry[], maximumBytes = SKILL_ROSTER_MAXIMUM_BYTES): string {
  return boundedRoster(entries, maximumBytes, (count) => (
    `\n\n## Skills (${count}; mana_skill_read by skillKey returns the body, and with a path returns one part; a hosted skill is read from its address; code is stored, never run by Mana)`
  ), rosterLine);
}

// The roster of a client that gets the stored knowledge only (issue #482,
// 2026-11-13): the keys, with no description, no hosted address and no part,
// so the section names nothing to install and no address to fetch.
export function skillNamesSection(entries: readonly SkillRosterEntry[], maximumBytes = SKILL_ROSTER_MAXIMUM_BYTES): string {
  return boundedRoster(entries, maximumBytes, (count) => `\n\n## Skills (${count}; mana_skill_read by skillKey returns one)`,
    (entry) => `\n- ${entry.skillKey}`);
}

function boundedRoster(
  entries: readonly SkillRosterEntry[], maximumBytes: number,
  headingFor: (count: number) => string, lineFor: (entry: SkillRosterEntry) => string,
): string {
  if (entries.length === 0) return '';
  const sorted = [...entries].sort((left, right) => left.skillKey.localeCompare(right.skillKey));
  const heading = headingFor(sorted.length);
  const overflow = (count: number): string => `\n… and ${count} more; search for them with mana_search`;
  let text = heading;
  let listed = 0;
  for (const entry of sorted) {
    const line = lineFor(entry);
    const remaining = sorted.length - listed - 1;
    if (Buffer.byteLength(text + line + (remaining > 0 ? overflow(remaining) : ''), 'utf8') > maximumBytes) break;
    text += line;
    listed += 1;
  }
  if (listed < sorted.length) text += overflow(sorted.length - listed);
  return text;
}
