// A skill bundle for transport (issue #1129): a canonical JSON manifest and a
// deterministic zip with the skill folder at the root, the layout of a
// claude.ai upload and a .skill file. The manifest digest is the version
// identity; the zip is derived data, rebuildable from the stored parts.
// Pure: the caller reads and stores the bytes. Nothing here runs a file, and
// every entry is written and accepted as a regular 0644 file.
import { createHash } from 'node:crypto';
import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';
import { SKILL_BODY_PATH, SKILL_PART_MAXIMUM_BYTES, isSafeSkillPath } from './skill-bundle.ts';

export const SKILL_BUNDLE_FORMAT = 'mana-skill-bundle/1';
export const SKILL_BUNDLE_LIMITS = { files: 512, totalBytes: 16 * 1024 * 1024, fileBytes: SKILL_PART_MAXIMUM_BYTES, ratio: 200 } as const;

export type SkillBundleFile = { readonly path: string; readonly bytes: Uint8Array };
// license and upstream are null when not known; upstream is set for an import.
export type SkillBundleInput = {
  readonly name: string; readonly files: readonly SkillBundleFile[];
  readonly license: string | null; readonly upstream: { readonly url: string; readonly revision: string } | null;
};
export type SkillBundleManifest = Omit<SkillBundleInput, 'files'> & {
  readonly format: typeof SKILL_BUNDLE_FORMAT; readonly totalSize: number;
  readonly files: readonly { readonly path: string; readonly sha256: string; readonly size: number }[];
};
export type BuiltSkillManifest = { readonly manifest: SkillBundleManifest; readonly text: string; readonly digest: string };

// The Agent Skills name: 1-64 of [a-z0-9-], no leading, trailing or double '-'.
const SKILL_NAME = /^(?!.*--)[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/u;
const DOS_DATE_1980 = 0x0021;
const BUNDLE_COMMENT = /^mana-skill-bundle\/1 sha256:[0-9a-f]{64}$/u;
const REGULAR_FILE = 0o100644;

const sha256 = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex');
const byteOrder = (left: string, right: string): number => Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'));

// JSON with keys sorted by byte order at every level and no spaces, so a
// verifier in any language can rebuild the same bytes.
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value).sort(([left], [right]) => byteOrder(left, right));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

// The manifest of one skill folder: every file, SKILL.md included, in byte
// order of path, with its sha256 and size. Refuses an unsafe name or path, a
// case or Unicode collision, a missing SKILL.md, and any limit overrun.
export function buildSkillManifest(input: SkillBundleInput): BuiltSkillManifest {
  if (!SKILL_NAME.test(input.name)) throw new Error('The skill bundle name is not valid.');
  const files = [...input.files].sort((left, right) => byteOrder(left.path, right.path));
  if (files.length > SKILL_BUNDLE_LIMITS.files) throw new Error('The skill bundle holds too many files.');
  if (!files.some((file) => file.path === SKILL_BODY_PATH)) throw new Error('The skill bundle has no SKILL.md.');
  const folded = new Set<string>();
  let totalSize = 0;
  const entries = files.map((file) => {
    if (!isSafeSkillPath(file.path)) throw new Error(`The skill bundle path ${file.path} is not safe.`);
    const key = file.path.normalize('NFC').toLowerCase();
    if (folded.has(key)) throw new Error(`The skill bundle path ${file.path} collides with another.`);
    folded.add(key);
    if (file.bytes.byteLength > SKILL_BUNDLE_LIMITS.fileBytes) throw new Error(`The skill bundle file ${file.path} is too large.`);
    totalSize += file.bytes.byteLength;
    return { path: file.path, sha256: sha256(file.bytes), size: file.bytes.byteLength };
  });
  if (totalSize > SKILL_BUNDLE_LIMITS.totalBytes) throw new Error('The skill bundle is too large.');
  const manifest: SkillBundleManifest = {
    format: SKILL_BUNDLE_FORMAT, name: input.name, license: input.license, upstream: input.upstream, totalSize, files: entries,
  };
  const text = canonicalJson(manifest);
  return { manifest, text, digest: sha256(text) };
}

const u16 = (value: number): Buffer => { const buffer = Buffer.alloc(2); buffer.writeUInt16LE(value); return buffer; };
const u32 = (value: number): Buffer => { const buffer = Buffer.alloc(4); buffer.writeUInt32LE(value >>> 0); return buffer; };

// The archive: <name>/<path> entries in byte order, no directory entries, time
// 1980-01-01 00:00, UTF-8 names, no extra fields, mode 0100644, deflate level 9
// unless stored is smaller or deflate passes the unpack ratio cap, comment
// "<format> sha256:<manifest digest>".
export function packSkillBundle(input: SkillBundleInput): BuiltSkillManifest & { readonly archive: Buffer } {
  const built = buildSkillManifest(input);
  const byPath = new Map(input.files.map((file) => [file.path, file.bytes]));
  const [locals, centrals]: [Buffer[], Buffer[]] = [[], []];
  let offset = 0;
  for (const entry of built.manifest.files) {
    const bytes = byPath.get(entry.path) ?? new Uint8Array();
    const name = Buffer.from(`${input.name}/${entry.path}`, 'utf8');
    const deflated = deflateRawSync(bytes, { level: 9, memLevel: 8, windowBits: 15, strategy: 0 });
    const method = deflated.byteLength < bytes.byteLength
      && bytes.byteLength <= deflated.byteLength * SKILL_BUNDLE_LIMITS.ratio ? 8 : 0;
    const data = method === 8 ? deflated : Buffer.from(bytes);
    const common = [u16(method === 8 ? 20 : 10), u16(0x0800), u16(method), u16(0), u16(DOS_DATE_1980),
      u32(crc32(bytes)), u32(data.byteLength), u32(bytes.byteLength), u16(name.byteLength), u16(0)];
    const local = Buffer.concat([u32(0x04034b50), ...common, name, data]);
    centrals.push(Buffer.concat([u32(0x02014b50), u16(0x0314), ...common, u16(0), u16(0), u16(0),
      u32(REGULAR_FILE * 0x10000), u32(offset), name]));
    locals.push(local);
    offset += local.byteLength;
  }
  const central = Buffer.concat(centrals);
  const comment = Buffer.from(`${SKILL_BUNDLE_FORMAT} sha256:${built.digest}`, 'utf8');
  const end = Buffer.concat([u32(0x06054b50), u16(0), u16(0), u16(centrals.length), u16(centrals.length),
    u32(central.byteLength), u32(offset), u16(comment.byteLength), comment]);
  return { ...built, archive: Buffer.concat([...locals, central, end]) };
}

type CentralEntry = { path: string; name: Buffer; method: number; flags: number; crc: number; compressed: number; size: number; localAt: number };

// The restricted unpack (the profile SEP-2640 names): one end record, no zip64
// or encryption, methods 0 and 8, regular 0644 files only, safe paths under
// <name>/, no duplicates, sizes capped before and during inflate, CRCs checked,
// and the set equal to the manifest. Any other archive is refused whole.
export function unpackSkillBundle(archive: Uint8Array, manifest: SkillBundleManifest): readonly SkillBundleFile[] {
  if (manifest.format !== SKILL_BUNDLE_FORMAT) throw new Error('The skill bundle format is not known.');
  const files = unpackSkillArchive(archive, manifest.name);
  // The unpacked set must rebuild the given manifest byte for byte.
  const rebuilt = buildSkillManifest({ name: manifest.name, files, license: manifest.license, upstream: manifest.upstream });
  if (rebuilt.text !== canonicalJson(manifest)) throw new Error('The skill bundle differs from its manifest.');
  return files;
}

// The same restricted profile with no manifest, for an archive a client sent
// (PR C): the files under <name>/ in byte order of path; the caller builds
// the manifest from them.
export function unpackSkillArchive(archive: Uint8Array, name: string): readonly SkillBundleFile[] {
  const buffer = Buffer.from(archive.buffer, archive.byteOffset, archive.byteLength);
  const endAt = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (endAt < 0 || endAt + 22 > buffer.byteLength || endAt + 22 + buffer.readUInt16LE(endAt + 20) !== buffer.byteLength) {
    throw new Error('The skill bundle has no valid end record.');
  }
  // The comment is empty or the one packSkillBundle writes, so no bytes hide in it.
  const comment = buffer.subarray(endAt + 22).toString('latin1');
  if (comment !== '' && !BUNDLE_COMMENT.test(comment)) throw new Error('The skill bundle has no valid end record.');
  const [count, centralSize, centralAt] = [buffer.readUInt16LE(endAt + 10), buffer.readUInt32LE(endAt + 12), buffer.readUInt32LE(endAt + 16)];
  if (buffer.readUInt32LE(endAt + 4) !== 0 || buffer.readUInt16LE(endAt + 8) !== count || count === 0xffff
    || centralAt === 0xffffffff || centralAt + centralSize > endAt) {
    throw new Error('The skill bundle directory is not valid.');
  }
  if (count > SKILL_BUNDLE_LIMITS.files) throw new Error('The skill bundle holds too many files.');
  const [prefix, folded, entries] = [`${name}/`, new Set<string>(), [] as CentralEntry[]];
  let [declared, at] = [0, centralAt];
  for (let index = 0; index < count; index += 1) {
    if (at + 46 > endAt || buffer.readUInt32LE(at) !== 0x02014b50) throw new Error('The skill bundle directory is not valid.');
    const nameLength = buffer.readUInt16LE(at + 28);
    const name = buffer.subarray(at + 46, at + 46 + nameLength);
    const fullName = new TextDecoder('utf-8', { fatal: true }).decode(name);
    const [flags, method] = [buffer.readUInt16LE(at + 8), buffer.readUInt16LE(at + 10)];
    const madeByUnix = buffer.readUInt16LE(at + 4) >> 8 === 3;
    const mode = buffer.readUInt32LE(at + 38) >>> 16;
    const entry = { name, method, flags, crc: buffer.readUInt32LE(at + 16), compressed: buffer.readUInt32LE(at + 20),
      size: buffer.readUInt32LE(at + 24), localAt: buffer.readUInt32LE(at + 42) };
    at += 46 + nameLength + buffer.readUInt16LE(at + 30) + buffer.readUInt16LE(at + 32);
    if ((flags & 0x0041) !== 0) throw new Error(`The skill bundle entry ${fullName} is encrypted.`);
    if (method !== 0 && method !== 8) throw new Error(`The skill bundle entry ${fullName} uses an unknown method.`);
    if (fullName.endsWith('/')) throw new Error(`The skill bundle entry ${fullName} is a directory.`);
    if (madeByUnix && mode !== 0 && ((mode & 0o170000) !== 0o100000 || (mode & 0o7111) !== 0)) {
      throw new Error(`The skill bundle entry ${fullName} is not a regular 0644 file.`);
    }
    if (!fullName.startsWith(prefix) || !isSafeSkillPath(fullName.slice(prefix.length))) {
      throw new Error(`The skill bundle entry ${fullName} is outside ${prefix} or not safe.`);
    }
    const path = fullName.slice(prefix.length);
    const key = path.normalize('NFC').toLowerCase();
    if (folded.has(key)) throw new Error(`The skill bundle entry ${path} is a duplicate.`);
    folded.add(key);
    if (entry.size > SKILL_BUNDLE_LIMITS.fileBytes || (entry.size > 0 && entry.size > entry.compressed * SKILL_BUNDLE_LIMITS.ratio)) {
      throw new Error(`The skill bundle entry ${path} declares a size or ratio over the limit.`);
    }
    declared += entry.size;
    if (declared > SKILL_BUNDLE_LIMITS.totalBytes) throw new Error('The skill bundle declares a total over the limit.');
    entries.push({ path, ...entry });
  }
  // The directory fills its declared range up to the end record, and the
  // first local header starts at byte 0. The entries then follow back to
  // back up to the directory (checked below), so no bytes hide around or
  // between them.
  if (at !== centralAt + centralSize || at !== endAt || !entries.some((entry) => entry.localAt === 0)) {
    throw new Error('The skill bundle directory is not valid.');
  }
  const spans: [number, number][] = [];
  const files = entries.map((entry): SkillBundleFile => {
    if (entry.localAt + 30 > centralAt || buffer.readUInt32LE(entry.localAt) !== 0x04034b50
      || !buffer.subarray(entry.localAt + 30, entry.localAt + 30 + buffer.readUInt16LE(entry.localAt + 26)).equals(entry.name)) {
      throw new Error(`The skill bundle entry ${entry.path} has no matching local header.`);
    }
    const start = entry.localAt + 30 + buffer.readUInt16LE(entry.localAt + 26) + buffer.readUInt16LE(entry.localAt + 28);
    if (start + entry.compressed > centralAt) throw new Error(`The skill bundle entry ${entry.path} is out of range.`);
    spans.push([entry.localAt, start + entry.compressed + dataDescriptorLength(buffer, start + entry.compressed, entry)]);
    const data = buffer.subarray(start, start + entry.compressed);
    let bytes: Buffer;
    try { bytes = entry.method === 0 ? Buffer.from(data) : inflateRawSync(data, { maxOutputLength: Math.max(1, entry.size) }); }
    catch { throw new Error(`The skill bundle entry ${entry.path} does not inflate to its declared size.`); }
    if (bytes.byteLength !== entry.size || crc32(bytes) !== entry.crc) throw new Error(`The skill bundle entry ${entry.path} fails its size or CRC.`);
    return { path: entry.path, bytes: new Uint8Array(bytes) };
  });
  spans.sort((left, right) => left[0] - right[0]);
  let next = 0;
  for (const [from, to] of spans) {
    if (from !== next) throw new Error('The skill bundle directory is not valid.');
    next = to;
  }
  if (next !== centralAt) throw new Error('The skill bundle directory is not valid.');
  return files.sort((left, right) => byteOrder(left.path, right.path));
}

// The data descriptor after an entry with flag bit 3 (a streamed zip): 12
// bytes, or 16 with its signature, that repeat the CRC and sizes. Else none.
function dataDescriptorLength(buffer: Buffer, at: number, entry: CentralEntry): number {
  if ((entry.flags & 0x0008) === 0) return 0;
  const signed = at + 4 <= buffer.byteLength && buffer.readUInt32LE(at) === 0x08074b50 ? 4 : 0;
  const fields = at + signed;
  if (fields + 12 > buffer.byteLength || buffer.readUInt32LE(fields) !== entry.crc
    || buffer.readUInt32LE(fields + 4) !== entry.compressed || buffer.readUInt32LE(fields + 8) !== entry.size) {
    throw new Error(`The skill bundle entry ${entry.path} has no valid data descriptor.`);
  }
  return signed + 12;
}
