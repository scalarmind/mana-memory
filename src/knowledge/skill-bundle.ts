// A skill is a bundle (Moves 187 and 188): SKILL.md is its body, and the
// files beside it are its parts, each with its path inside the bundle, its
// class, its bytes, and its own hash. Pure: the caller walks the directory and
// stores the bytes; this module decides what each file is and what the
// version's digest is.
//
// Any safe relative path is a part, as in the Agent Skills layout (issue
// #1129). An unsafe path fails the plan with its path, so a part is never
// dropped in silence. An executable part is stored and named as code;
// nothing in Mana runs it.
import { sha256Hex } from './artifact-identity.ts';

export const SKILL_PART_CLASSES = ['reference', 'executable', 'asset'] as const;
export type SkillPartClass = typeof SKILL_PART_CLASSES[number];

export const SKILL_BODY_PATH = 'SKILL.md';
// The limits follow SEP-2640: one skill holds 512 files with its body, and
// its parts hold at most 16 MiB, 8 MiB in one part.
export const SKILL_PART_MAXIMUM_BYTES = 8 * 1024 * 1024;
export const SKILL_MAXIMUM_PARTS = 511;
export const SKILL_MAXIMUM_TOTAL_BYTES = 16 * 1024 * 1024;
export const SKILL_PATH_MAXIMUM_DEPTH = 6;

export type SkillPartFile = { readonly path: string; readonly bytes: Uint8Array };

export type PlannedSkillPart = {
  readonly path: string;
  readonly partClass: SkillPartClass;
  readonly contentSha256: string;
  readonly byteLength: number;
};

const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/u;
const REFERENCE_EXTENSIONS = /\.(?:md|txt)$/iu;
// Asset types are an allow-list of data, document, image and font formats.
// Any other file, an extensionless one included, is executable, so it is
// withheld from a materialize without --include-code (review of #1131).
// html, htm, svg, xml (XHTML) and pdf are not on the list: they can carry script (#1149).
const ASSET_EXTENSIONS = /\.(?:json|jsonl|yaml|yml|toml|csv|tsv|xsd|css|png|jpe?g|gif|webp|ico|bmp|docx?|xlsx?|pptx?|odt|ods|odp|rtf|ttf|otf|woff2?)$/iu;

// A relative path of safe names inside one skill folder: no absolute path,
// no empty, hidden, '.' or '..' segment, at most six deep and 500 characters.
export function isSafeSkillPath(path: string): boolean {
  const segments = path.split('/');
  return path.length <= 500 && segments.length <= SKILL_PATH_MAXIMUM_DEPTH
    && segments.every((segment) => SEGMENT.test(segment));
}

// The class of one file by its path, or null when the path is not a part:
// scripts/ is executable, md or txt is a reference, an
// allow-listed data type is an asset, and any other file is executable.
// Extensions match in any case, under assets/ too (#1149). Every path 049
// accepted stays accepted; only an executable-looking one changes class.
export function skillPartClass(path: string): SkillPartClass | null {
  if (path === SKILL_BODY_PATH || !isSafeSkillPath(path)) return null;
  const [top] = path.split('/');
  if (top === 'scripts' && path.includes('/')) return 'executable';
  if (REFERENCE_EXTENSIONS.test(path)) return 'reference';
  if (ASSET_EXTENSIONS.test(path)) return 'asset';
  return 'executable';
}

// The class a materialize acts on: the stricter of the stored class and the
// class the current rule gives the path, so a part stored under an older,
// laxer rule is still withheld without --include-code. Pure.
export function effectiveSkillPartClass(path: string, stored: SkillPartClass): SkillPartClass {
  return stored === 'executable' || skillPartClass(path) === 'executable' ? 'executable' : stored;
}

export function isSkillPartClass(value: string): value is SkillPartClass {
  return SKILL_PART_CLASSES.includes(value as SkillPartClass);
}

// Every file of the bundle except the body, classified and hashed, in path
// order. Refuses the whole plan on the first file it does not recognise, and
// on two paths that differ only in case, as the bundle manifest does.
export function planSkillParts(files: readonly SkillPartFile[]): readonly PlannedSkillPart[] {
  const parts: PlannedSkillPart[] = [];
  const folded = new Map<string, string>([[SKILL_BODY_PATH.toLowerCase(), SKILL_BODY_PATH]]);
  let total = 0;
  // localeCompare is not byte order; the v1 digest keeps it so stored
  // digests do not move. The bundle manifest (skill-archive.ts) sorts by bytes.
  for (const file of [...files].sort((left, right) => left.path.localeCompare(right.path))) {
    if (file.path === SKILL_BODY_PATH) continue;
    const partClass = skillPartClass(file.path);
    if (partClass === null) {
      throw new Error(
        `The skill file ${file.path} is not a recognised part: a part is a relative path of names in A-Z, a-z, 0-9, '.', '_' and '-', at most 6 deep.`,
      );
    }
    const key = file.path.normalize('NFC').toLowerCase();
    const other = folded.get(key);
    if (other !== undefined) {
      throw new Error(`The skill file ${file.path} is not a recognised part: it differs from ${other} only in case.`);
    }
    folded.set(key, file.path);
    if (file.bytes.byteLength > SKILL_PART_MAXIMUM_BYTES) throw new Error(`The skill part ${file.path} exceeds 8 MiB.`);
    total += file.bytes.byteLength;
    parts.push({ path: file.path, partClass, contentSha256: sha256Hex(file.bytes), byteLength: file.bytes.byteLength });
  }
  if (parts.length > SKILL_MAXIMUM_PARTS) throw new Error(`A skill holds at most ${SKILL_MAXIMUM_PARTS} parts.`);
  if (total > SKILL_MAXIMUM_TOTAL_BYTES) throw new Error('The skill parts exceed 16 MiB.');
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
