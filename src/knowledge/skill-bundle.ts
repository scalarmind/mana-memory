// A skill is a bundle (Moves 187 and 188): SKILL.md is its body, and the
// files beside it are its parts, each with its path inside the bundle, its
// class, its bytes, and its own hash. Pure: the caller walks the directory and
// stores the bytes; this module decides what each file is and what the
// version's digest is.
//
// The classes are a closed set, in the layout the Anthropic skills system
// uses. A file that fits none of them makes the plan fail with its path, so a
// part is never dropped in silence. An executable part is stored and named as
// code; nothing in Mana runs it.
import { sha256Hex } from './artifact-identity.ts';

export const SKILL_PART_CLASSES = ['reference', 'executable', 'asset'] as const;
export type SkillPartClass = typeof SKILL_PART_CLASSES[number];

export const SKILL_BODY_PATH = 'SKILL.md';
export const SKILL_PART_MAXIMUM_BYTES = 1024 * 1024;
export const SKILL_MAXIMUM_PARTS = 50;

export type SkillPartFile = { readonly path: string; readonly bytes: Uint8Array };

export type PlannedSkillPart = {
  readonly path: string;
  readonly partClass: SkillPartClass;
  readonly contentSha256: string;
  readonly byteLength: number;
};

const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/u;
const REFERENCE_EXTENSIONS = /\.(?:md|txt)$/u;
const EXECUTABLE_EXTENSIONS = /\.(?:py|sh|js|mjs|cjs|ts|rb)$/u;

// The class of one file by its path, or null when the path is not a part.
export function skillPartClass(path: string): SkillPartClass | null {
  const segments = path.split('/');
  if (segments.length < 2 || segments.length > 5 || !segments.every((segment) => SEGMENT.test(segment))) return null;
  const [top] = segments;
  if (top === 'references' && REFERENCE_EXTENSIONS.test(path)) return 'reference';
  if (top === 'scripts' && EXECUTABLE_EXTENSIONS.test(path)) return 'executable';
  if (top === 'assets') return 'asset';
  return null;
}

export function isSkillPartClass(value: string): value is SkillPartClass {
  return SKILL_PART_CLASSES.includes(value as SkillPartClass);
}

// Every file of the bundle except the body, classified and hashed, in path
// order. Refuses the whole plan on the first file it does not recognise.
export function planSkillParts(files: readonly SkillPartFile[]): readonly PlannedSkillPart[] {
  const parts: PlannedSkillPart[] = [];
  for (const file of [...files].sort((left, right) => left.path.localeCompare(right.path))) {
    if (file.path === SKILL_BODY_PATH) continue;
    const partClass = skillPartClass(file.path);
    if (partClass === null) {
      throw new Error(
        `The skill file ${file.path} is not a recognised part: a part is references/*.md or *.txt, scripts/* code, or assets/*.`,
      );
    }
    if (file.bytes.byteLength > SKILL_PART_MAXIMUM_BYTES) throw new Error(`The skill part ${file.path} exceeds 1 MiB.`);
    parts.push({ path: file.path, partClass, contentSha256: sha256Hex(file.bytes), byteLength: file.bytes.byteLength });
  }
  if (parts.length > SKILL_MAXIMUM_PARTS) throw new Error(`A skill holds at most ${SKILL_MAXIMUM_PARTS} parts.`);
  return parts;
}

// The digest a version is stored under. A skill with no parts keeps the hash
// of its body, so every version stored before bundles existed still matches
// its file; a bundle's digest covers the body and every part, so changing one
// reference alone is a new version (Move 188).
export function skillManifestDigest(bodySha256: string, parts: readonly PlannedSkillPart[]): string {
  if (parts.length === 0) return bodySha256;
  const lines = [`${SKILL_BODY_PATH}\tbody\t${bodySha256}`,
    ...parts.map((part) => `${part.path}\t${part.partClass}\t${part.contentSha256}`)];
  return sha256Hex(`akh:skill-manifest:v1\n${lines.join('\n')}`);
}
