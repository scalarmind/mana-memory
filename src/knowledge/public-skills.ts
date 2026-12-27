// The skills of Mana (#1000), the same for every organization, for each
// signed-in person and connected agent. Their text is on no public page
// (owner, 2026-12-25); "public" in a name here means "of no organization". They
// are code, not tenant data: scripts/publish-skills.mjs writes them from
// .claude/skills into public-skills.json, without the parts that change a
// person's machine (servedText there), so each runtime that loads src/
// holds the bytes, and only a reviewed change of the repository changes them.
//
// A version is the digest of the skill's manifest (skill-archive.ts). This
// module reads only. Nothing here runs a file, and Mana Memory ships an empty
// copy.
import embedded from './public-skills.json' with { type: 'json' };
import { sha256Hex } from './artifact-identity.ts';
import { packSkillBundle, type BuiltSkillManifest, type SkillBundleFile } from './skill-archive.ts';
import { planSkillParts, SKILL_BODY_PATH, type SkillPartClass } from './skill-bundle.ts';

type EmbeddedSkill = {
  readonly name: string; readonly description: string; readonly version: string;
  readonly license?: string; readonly optional?: boolean;
  readonly files: readonly { readonly path: string; readonly text: string }[];
};
const SKILLS: readonly EmbeddedSkill[] = embedded.skills;

// The first segment of a public skill's key. No organization writes a key
// under it (skills.ts), so its skill never reads as a public one.
const PREFIX = 'mana-library';
export const PUBLIC_SKILL_KEY_RESERVED = 'A skill key cannot start with mana-library, which names the public skills of Mana.';
const UNKNOWN = 'No public skill of Mana has this key.';
export const PUBLIC_SKILL_NO_PART = 'The public skill has no part at this path.';
const CODE_NOTICE = 'Stored code, for reading. Mana never runs it, and it needs the person\u2019s own request before any use.';

// The public skill whose name is nearest to the last part of a key, or null
// when none is near: the same name, or a name with a few wrong letters.
function nearestPublicSkill(skillKey: string): string | null {
  const asked = skillKey.split('/').at(-1) ?? '';
  let nearest: { readonly name: string; readonly distance: number } | null = null;
  for (const { name } of SKILLS) {
    const distance = lettersApart(asked, name);
    if (distance <= Math.max(1, Math.floor(name.length / 5)) && (nearest === null || distance < nearest.distance)) nearest = { name, distance };
  }
  return nearest === null ? null : `${PREFIX}/${nearest.name}`;
}

function lettersApart(left: string, right: string): number {
  let row = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let at = 1; at <= left.length; at += 1) {
    const next = [at];
    for (let to = 1; to <= right.length; to += 1) {
      next.push(Math.min((row[to] ?? 0) + 1, (next[to - 1] ?? 0) + 1, (row[to - 1] ?? 0) + (left[at - 1] === right[to - 1] ? 0 : 1)));
    }
    row = next;
  }
  return row.at(-1) ?? 0;
}

// The refusal of a skill of the store. It comes from the key that the caller
// sent and from the public names only, so a skill that the caller may not
// read and a skill that does not exist get the same words.
const UNAVAILABLE = 'The requested Mana knowledge is not available.';
const publicHint = (key: string): string => `${UNAVAILABLE} The nearest public skill of Mana is ${key}.`;
export function skillUnavailable(skillKey: string): string {
  const nearest = nearestPublicSkill(skillKey);
  if (nearest !== null) return publicHint(nearest);
  return SKILLS.length === 0 ? UNAVAILABLE : `${UNAVAILABLE} mana_library_list names the public skills of Mana, ${PREFIX}/<name>.`;
}
// Every refusal that skillUnavailable gives.
export const SKILL_UNAVAILABLE: readonly string[] = [skillUnavailable(''), ...SKILLS.map(({ name }) => publicHint(`${PREFIX}/${name}`))];

// The names of the public skills, for a chat client and every other client that
// gets the stored knowledge only (owner, 2026-11-13). It has a heading of its own: the Skills section lists what the organization holds, and
// an agent reads a public skill when a task needs it. The prefix stands once,
// and the names that do not fit in the bound are counted, so a new skill never
// passes it.
export const PUBLIC_SKILLS_SECTION_BYTES = 400;
export function publicSkillsSection(names: readonly string[] = SKILLS.map(({ name }) => name)): string {
  if (names.length === 0) return '';
  const heading = `\n\n## Mana library (public skills; mana_skill_read with skillKey ${PREFIX}/<name> returns one, mana_library_list says what each does)\n`;
  for (let shown = names.length; ; shown -= 1) {
    const more = shown === names.length ? '' : `, and ${names.length - shown} more in mana_library_list`;
    const section = `${heading}${names.slice(0, shown).join(', ')}${more}`;
    if (shown <= 1 || Buffer.byteLength(section) <= PUBLIC_SKILLS_SECTION_BYTES) return section;
  }
}

// When to read each public skill, for a local coding agent, in the order of the
// jobs that people ask for most. In a test of 26 December 2026 an agent read the
// right skill in 33 of 40 runs with these words, and in 25 of 80 with the names
// alone. The section stands before the records, so that a client which cuts the
// text still shows it: with ten more settings the names alone gave 7 of 40.
// Each byte is one that a record cannot use, so the section has a bound of its
// own, and tests/public-skills.test.ts holds that each skill has its words.
export const PUBLIC_SKILLS_WHEN_BYTES = 800;
const WHEN: Readonly<Record<string, string>> = {
  'sales-call-prep': 'prepare a customer call or meeting',
  'weekly-report': 'notes and numbers into an update for a manager',
  'decision-log': 'keep a decision with its reason, or ask if one exists before a change',
  'customer-feedback': 'file customer requests, or count the most wanted',
  'support-answer': 'reply to a ticket or complaint',
  'mana-meeting-actions': 'keep the actions of a team meeting',
  'chat-history': 'go through old AI chats, or find one',
  'token-burn': 'use what is left of an AI plan before its reset',
  'mana-deepsearch': 'all that Mana holds on one subject',
  'mana-learning': 'keep a lesson',
  'mana-assistant': 'open next steps and team settings',
  mana: 'other work with Mana',
};
export function publicSkillsWhenSection(): string {
  const jobs = Object.entries(WHEN).filter(([name]) => SKILLS.some((skill) => skill.name === name));
  if (jobs.length === 0) return '';
  return `## Mana library: when a request is one of these jobs, first read its skill with mana_skill_read (skillKey ${PREFIX}/<name>), then do the job\n${jobs.map(([name, job]) => `${name}: ${job}`).join('; ')}`;
}

// A public skill that does not exist, with the nearest one when a name is near.
const unknownHint = (key: string): string => `${UNKNOWN} The nearest one is ${key}.`;
export const PUBLIC_SKILL_UNKNOWN: readonly string[] = [UNKNOWN, ...SKILLS.map(({ name }) => unknownHint(`${PREFIX}/${name}`))];

export function isPublicSkillKey(skillKey: string): boolean {
  return skillKey === PREFIX || skillKey.startsWith(`${PREFIX}/`);
}

export type PublicSkillSummary = {
  readonly skillKey: string; readonly name: string; readonly description: string; readonly version: string;
  readonly license?: string; readonly optional?: boolean; readonly files: readonly string[];
};

export function listPublicSkills(): readonly PublicSkillSummary[] {
  return SKILLS.map(({ files, ...skill }) => ({ skillKey: `${PREFIX}/${skill.name}`, ...skill, files: files.map((file) => file.path) }));
}

function publicSkill(skillKey: string): EmbeddedSkill {
  const skill = SKILLS.find((one) => `${PREFIX}/${one.name}` === skillKey);
  if (skill === undefined) {
    const nearest = nearestPublicSkill(skillKey);
    throw new Error(nearest === null ? UNKNOWN : unknownHint(nearest));
  }
  return skill;
}

function bundleFiles(skill: EmbeddedSkill): readonly SkillBundleFile[] {
  return skill.files.map((file) => ({ path: file.path, bytes: Buffer.from(file.text, 'utf8') }));
}

// SKILL.md with the list of the parts, or one part, in the shape that a skill
// of the store has.
export function readPublicSkill(skillKey: string, path: string = SKILL_BODY_PATH): Readonly<Record<string, unknown>> {
  const skill = publicSkill(skillKey);
  const text = skill.files.find((file) => file.path === path)?.text;
  if (text === undefined) throw new Error(PUBLIC_SKILL_NO_PART);
  const parts = planSkillParts(bundleFiles(skill).filter((file) => file.path !== SKILL_BODY_PATH));
  const held = { skillKey, version: skill.version, contentSha256: sha256Hex(text) };
  if (path === SKILL_BODY_PATH) {
    return {
      ...held, title: skill.name, ...(skill.license === undefined ? {} : { license: skill.license }), body: text,
      parts: parts.map((part) => ({ path: part.path, partClass: part.partClass, byteLength: part.byteLength })),
    };
  }
  const partClass = parts.find((part) => part.path === path)?.partClass ?? 'executable';
  return { ...held, path, partClass, encoding: 'utf8', content: text, ...(partClass === 'executable' ? { notice: CODE_NOTICE } : {}) };
}

// The SKILL.md text alone, for a client that reads resources or prompts.
export function publicSkillBody(skillKey: string): string {
  return publicSkill(skillKey).files.find((file) => file.path === SKILL_BODY_PATH)?.text ?? '';
}

export function publicSkillBundle(skillKey: string): BuiltSkillManifest & {
  readonly archive: Buffer; readonly files: readonly SkillBundleFile[]; readonly classes: ReadonlyMap<string, SkillPartClass>;
} {
  const skill = publicSkill(skillKey);
  const files = bundleFiles(skill);
  const parts = planSkillParts(files.filter((file) => file.path !== SKILL_BODY_PATH));
  return {
    ...packSkillBundle({ name: skill.name, files, license: skill.license ?? null, upstream: null }),
    files, classes: new Map(parts.map((part) => [part.path, part.partClass])),
  };
}
