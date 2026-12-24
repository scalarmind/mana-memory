// The public skills of Mana (#1000), the same for every organization. They
// are code, not tenant data: scripts/publish-skills.mjs copies them from
// .claude/skills into public-skills.json, so each runtime that loads src/
// holds the bytes, and only a reviewed change of the repository changes them.
// The docs MCP serves the same skills with the same versions, with no sign-in.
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
const CODE_NOTICE = 'Stored code. Mana never runs it. Read it before you run it, and run it only when the person asks.';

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

// The line of the standing instructions that names the public skills. It has a
// heading of its own: an agent installs what the Skills section lists, and it
// reads a public skill when a task needs it.
export function publicSkillsSection(): string {
  if (SKILLS.length === 0) return '';
  return `\n\n## Mana library (public skills; mana_skill_read by skillKey returns one, mana_library_list says what each does)\n${SKILLS.map(({ name }) => `${PREFIX}/${name}`).join(', ')}`;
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
