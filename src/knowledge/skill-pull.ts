// A skill bundle inside one MCP result (issue #1129, owner 2026-12-19): the
// manifest, then each file as one embedded resource with its path, sha256 and
// size (the file-by-file model of SEP-2640), or with format zip the
// deterministic archive as one blob. The bytes never leave the MCP channel.
// Pure: the caller has authorized the read and built the bundle.
import { createHash } from 'node:crypto';
import type { BuiltSkillManifest, SkillBundleFile } from './skill-archive.ts';
import { SKILL_BODY_PATH, type SkillPartClass } from './skill-bundle.ts';

export const SKILL_PULL_MAXIMUM_BYTES = 2 * 1024 * 1024;
export const SKILL_PULL_FORMATS = ['files', 'zip'] as const;
export type SkillPullFormat = typeof SKILL_PULL_FORMATS[number];
export const SKILL_PULL_TOO_LARGE = /^The skill bundle is \d{1,9} bytes, above the 2097152-byte pull limit\.$/u;

export type SkillPullResource = {
  readonly uri: string; readonly mimeType: string;
  readonly _meta: { readonly path: string; readonly sha256: string; readonly size: number; readonly partClass?: SkillPartClass };
} & ({ readonly text: string } | { readonly blob: string });

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

// The class a client acts on, as mana_skill_read and materialize show it.
// SKILL.md is the skill's text, a reference. A part with no class given is
// executable, so a missing class withholds the file (fail closed).
export const SKILL_PULL_NOTICE = 'Write SKILL.md and each reference and asset file as a regular 0644 file under a folder named name. '
  + 'Hold back each executable file (partClass executable) unless the person names it, as materialize --include-code does. '
  + 'Mana never runs a file; a script runs only when the person asks.';

function classOf(path: string, classes: ReadonlyMap<string, SkillPartClass>): SkillPartClass {
  return path === SKILL_BODY_PATH ? 'reference' : classes.get(path) ?? 'executable';
}

// A UTF-8 file is text; any other file, and the zip always, is a base64 blob.
function resource(uri: string, path: string, bytes: Uint8Array, zip = false, partClass?: SkillPartClass): SkillPullResource {
  const meta = { path, sha256: sha256(bytes), size: bytes.byteLength, ...(partClass === undefined ? {} : { partClass }) };
  const blob = { uri, mimeType: zip ? 'application/zip' : 'application/octet-stream', _meta: meta, blob: Buffer.from(bytes).toString('base64') };
  if (zip) return blob;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return { uri, mimeType: path.endsWith('.md') ? 'text/markdown' : 'text/plain', _meta: meta, text };
  } catch {
    return blob;
  }
}

// The summary and the resources of one pull. The bytes sent (the files, or
// the zip) are capped before any is encoded, and the refusal names the size.
export function skillPullResult(input: {
  readonly skillKey: string; readonly format: SkillPullFormat;
  readonly bundle: BuiltSkillManifest & {
    readonly archive: Uint8Array; readonly files: readonly SkillBundleFile[]; readonly classes: ReadonlyMap<string, SkillPartClass>;
  };
}): { readonly summary: Record<string, unknown>; readonly resources: readonly SkillPullResource[] } {
  const { manifest, digest, archive } = input.bundle;
  const sent = input.format === 'zip' ? archive.byteLength : manifest.totalSize;
  if (sent > SKILL_PULL_MAXIMUM_BYTES) {
    throw new Error(`The skill bundle is ${sent} bytes, above the ${SKILL_PULL_MAXIMUM_BYTES}-byte pull limit.`);
  }
  const base = `mana://skill-bundle/${input.skillKey}`;
  const byPath = new Map(input.bundle.files.map((file) => [file.path, file.bytes]));
  const resources = input.format === 'zip'
    ? [resource(`${base}.zip`, `${manifest.name}.zip`, archive, true)]
    : manifest.files.map((file) => resource(`${base}/${file.path}`, file.path, byPath.get(file.path) ?? new Uint8Array(), false,
      classOf(file.path, input.bundle.classes)));
  return {
    summary: {
      skillKey: input.skillKey, name: manifest.name, version: digest, format: input.format,
      license: manifest.license, upstream: manifest.upstream, totalSize: manifest.totalSize, files: manifest.files,
      // files stays the manifest, so its digest is the version; the class of
      // each file, in the same order, sits beside it.
      partClasses: manifest.files.map((file) => ({ path: file.path, partClass: classOf(file.path, input.bundle.classes) })),
      sha256sums: manifest.files.map((file) => `${file.sha256}  ${manifest.name}/${file.path}\n`).join(''),
      ...(input.format === 'zip' ? { archive: { sha256: sha256(archive), size: archive.byteLength } } : {}),
      notice: SKILL_PULL_NOTICE,
    },
    resources,
  };
}
