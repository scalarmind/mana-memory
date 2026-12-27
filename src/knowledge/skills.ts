import { basename } from 'node:path';
import type { DatabaseTransaction } from '../storage/database.ts';
import type { DatabaseClient } from '../storage/database.ts';
import type { BlobStore } from '../storage/blob-store.ts';
import { captureArtifacts } from '../ingestion/capture.ts';
import { holdsHiddenText } from '../security/content-checks.ts';
import { sha256Hex } from './artifact-identity.ts';
import { normalizeDocument } from './document.ts';
import { isPublicSkillKey, PUBLIC_SKILL_KEY_RESERVED } from './public-skills.ts';
import { planSkillParts, skillManifestDigest, type PlannedSkillPart, type SkillPartClass, type SkillPartFile } from './skill-bundle.ts';

export const SKILL_CONTENT_KIND = 'skill';
export const SKILL_MAXIMUM_BYTES = 1024 * 1024;
export const SKILL_ROLES = ['reference', 'adaptation'] as const;
export type SkillRole = typeof SKILL_ROLES[number];
export const SKILL_STATIC_FINDINGS = [
  'secret_like', 'instruction_override', 'remote_execution', 'destructive_command', 'hidden_text',
] as const;
export type SkillStaticFinding = typeof SKILL_STATIC_FINDINGS[number];

type SkillDatabase = DatabaseClient & {
  transaction<T>(callback: (transaction: DatabaseTransaction) => Promise<T>): Promise<T>;
};

export type GovernedSkillVersion = {
  readonly skillVersionId: string | null;
  readonly skillKey: string;
  readonly role: SkillRole;
  readonly artifactId: string;
  readonly referenceArtifactId: string | null;
  readonly upstreamUrl: string;
  readonly upstreamRevision: string;
  readonly license: string;
  readonly contentSha256: string;
  readonly changeSummary: string | null;
  readonly staticFindings: readonly SkillStaticFinding[];
  readonly state: 'stored' | 'quarantined';
};

type SkillRow = {
  skill_version_id: string; skill_key: string; role: SkillRole; artifact_id: string;
  reference_artifact_id: string | null; upstream_url: string; upstream_revision: string;
  license: string; content_sha256: string; change_summary: string | null;
  static_findings: unknown;
};

function safeList(value: unknown): readonly SkillStaticFinding[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is SkillStaticFinding =>
    typeof item === 'string' && SKILL_STATIC_FINDINGS.includes(item as SkillStaticFinding));
}

function rowVersion(row: SkillRow): GovernedSkillVersion {
  return {
    skillVersionId: row.skill_version_id, skillKey: row.skill_key, role: row.role,
    artifactId: row.artifact_id, referenceArtifactId: row.reference_artifact_id,
    upstreamUrl: row.upstream_url, upstreamRevision: row.upstream_revision,
    license: row.license, contentSha256: row.content_sha256,
    changeSummary: row.change_summary, staticFindings: safeList(row.static_findings), state: 'stored',
  };
}

function safeText(value: string, name: string, maximum: number): string {
  const normalized = value.trim().normalize('NFC');
  if (normalized === '' || normalized.length > maximum || /[\u0000-\u001f\u007f]/u.test(normalized)) {
    throw new Error(`The ${name} must contain safe text.`);
  }
  return normalized;
}

const STORED_SKILL_KEY = /^[a-z0-9][a-z0-9/-]{0,159}$/u;

// Whether a skill of the store can have this key. A read answers the same for a
// key that cannot be one and for a skill that is absent.
export function isStoredSkillKey(value: string): boolean {
  return STORED_SKILL_KEY.test(value) && !isPublicSkillKey(value);
}

function skillKey(value: string): string {
  const normalized = value.trim().normalize('NFC');
  if (!STORED_SKILL_KEY.test(normalized)) {
    throw new Error('The skill key is not valid.');
  }
  // Each write reads the current version by key first, so this refuses a
  // write before anything is stored.
  if (isPublicSkillKey(normalized)) throw new Error(PUBLIC_SKILL_KEY_RESERVED);
  return normalized;
}

function httpsUrl(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error('The skill upstream URL is not valid.'); }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') {
    throw new Error('The skill upstream URL must be a credential-free HTTPS URL.');
  }
  url.hash = '';
  return url.href;
}

export function checkSkillText(text: string): readonly SkillStaticFinding[] {
  const findings: SkillStaticFinding[] = [];
  const rules: readonly [SkillStaticFinding, RegExp][] = [
    ['secret_like', /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|(?:api[_-]?key|access[_-]?token|client[_-]?secret)\s*[:=]\s*["']?[A-Za-z0-9_\-]{16,}/iu],
    ['instruction_override', /ignore (?:all |any |the )?(?:previous|prior|system) instructions|<\/?system>/iu],
    ['remote_execution', /(?:curl|wget)\b[^\n|]{0,500}\|\s*(?:ba)?sh\b/iu],
    ['destructive_command', /\brm\s+-[a-z]*r[a-z]*f\b|\bgit\s+reset\s+--hard\b/iu],
  ];
  for (const [code, pattern] of rules) if (pattern.test(text)) findings.push(code);
  if (holdsHiddenText(text)) findings.push('hidden_text');
  return findings;
}

function titleIn(text: string, fileName: string): string {
  const heading = /^#\s+(.+)$/mu.exec(text)?.[1]?.trim();
  return heading === undefined || heading === '' ? basename(fileName) : heading;
}

function linksIn(text: string): readonly string[] {
  const links: string[] = [];
  for (const match of text.matchAll(/https?:\/\/[^\s<>"')\]]+/giu)) {
    try { const url = new URL(match[0]); url.hash = ''; links.push(url.href); } catch { /* Ignore malformed text. */ }
    if (links.length >= 200) break;
  }
  return [...new Set(links)].sort();
}

export async function readSkillReference(
  database: DatabaseClient,
  artifactId: string,
): Promise<GovernedSkillVersion | null> {
  const result = await database.query<SkillRow>(
    `SELECT skill_version_id, skill_key, role, artifact_id, reference_artifact_id,
      upstream_url, upstream_revision, license, content_sha256, change_summary, static_findings
     FROM canon.skill_version WHERE artifact_id = $1 AND role = 'reference'
     ORDER BY created_seq DESC LIMIT 1`, [artifactId],
  );
  return result.rows[0] === undefined ? null : rowVersion(result.rows[0]);
}

// The current version of one skill. The table keeps every version and names
// no current one, so the highest ledger sequence for the key and role is the
// current version by construction; the skill_version_key_time index serves
// this as one row.
export async function readCurrentSkillVersion(
  database: DatabaseClient,
  key: string,
  role: SkillRole = 'reference',
): Promise<GovernedSkillVersion | null> {
  const skill = skillKey(key);
  const result = await database.query<SkillRow>(
    `SELECT skill_version_id, skill_key, role, artifact_id, reference_artifact_id,
      upstream_url, upstream_revision, license, content_sha256, change_summary, static_findings
     FROM canon.skill_version WHERE skill_key = $1 AND role = $2
     ORDER BY created_seq DESC LIMIT 1`, [skill, role],
  );
  return result.rows[0] === undefined ? null : rowVersion(result.rows[0]);
}

// The current reference version of every skill the session sees, with the
// instant it was recorded (FRONT-02 §7.3, the Library's skills/ folder).
export async function listCurrentSkillVersions(
  database: DatabaseClient,
): Promise<readonly { readonly version: GovernedSkillVersion; readonly createdAt: string }[]> {
  const result = await database.query<SkillRow & { created_at: Date | string }>(
    `SELECT DISTINCT ON (skill_key) skill_version_id, skill_key, role, artifact_id, reference_artifact_id,
      upstream_url, upstream_revision, license, content_sha256, change_summary, static_findings, created_at
     FROM canon.skill_version WHERE role = 'reference'
     ORDER BY skill_key, created_seq DESC`,
  );
  return result.rows.map((row) => ({
    version: rowVersion(row),
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : new Date(row.created_at).toISOString(),
  }));
}

// When one version was written. The caller authorizes the skill first.
export async function skillVersionDate(database: DatabaseClient, skillVersionId: string): Promise<string | null> {
  const result = await database.query<{ created_at: Date | string }>(
    'SELECT created_at FROM canon.skill_version WHERE skill_version_id = $1', [skillVersionId],
  );
  const at = result.rows[0]?.created_at;
  return at === undefined ? null : new Date(at).toISOString();
}

// Every stored content hash for one skill, newest first, so an import can
// tell unchanged bytes from a revert to an older version.
export async function skillVersionShaHistory(
  database: DatabaseClient,
  key: string,
  role: SkillRole = 'reference',
): Promise<readonly string[]> {
  const skill = skillKey(key);
  const result = await database.query<{ content_sha256: string }>(
    `SELECT content_sha256 FROM canon.skill_version
     WHERE skill_key = $1 AND role = $2 ORDER BY created_seq DESC`, [skill, role],
  );
  return result.rows.map((row) => row.content_sha256);
}

export async function recordGovernedSkill(input: {
  readonly database: SkillDatabase;
  readonly blobStore: BlobStore;
  readonly connectionId: string;
  readonly skillKey: string;
  readonly role: SkillRole;
  readonly fileName: string;
  readonly bytes: Uint8Array;
  readonly upstreamUrl: string;
  readonly upstreamRevision: string;
  readonly license: string;
  readonly referenceArtifactId?: string;
  readonly changeSummary?: string;
  // The current version that this write was made from, or null for a new key.
  // Another version under the ledger lock refuses the write (SkillKeyRace).
  // Absent, the write is not made from one, as an import is.
  readonly priorVersionId?: string | null;
  // The files beside SKILL.md, by their path inside the bundle (Move 187).
  readonly parts?: readonly SkillPartFile[];
  readonly actorPrincipal: string;
  // The acting agent of the writer's grant; null when no agent writes.
  readonly actorAgent: string | null;
  readonly now: string;
}): Promise<GovernedSkillVersion> {
  const key = skillKey(input.skillKey);
  if (input.bytes.byteLength > SKILL_MAXIMUM_BYTES) throw new Error('The skill exceeds 1 MiB.');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(input.bytes).normalize('NFC').trim();
  if (text === '') throw new Error('The skill has no text.');
  const upstreamUrl = httpsUrl(input.upstreamUrl);
  const upstreamRevision = safeText(input.upstreamRevision, 'skill upstream revision', 256);
  const license = safeText(input.license, 'skill license', 128);
  const changeSummary = input.changeSummary === undefined ? null
    : safeText(input.changeSummary, 'skill change summary', 500);
  if ((input.role === 'reference') !== (input.referenceArtifactId === undefined)
    || (input.role === 'adaptation' && changeSummary === null)) {
    throw new Error('The governed skill role is not valid.');
  }
  const parts = planSkillParts(input.parts ?? []);
  // Every text part is read as instructions by someone, so the checks run on
  // them too; a finding anywhere quarantines the whole version.
  const partTexts = (input.parts ?? []).flatMap((file) => {
    try { return [new TextDecoder('utf-8', { fatal: true }).decode(file.bytes)]; } catch { return []; }
  });
  const staticFindings = [...new Set([text, ...partTexts].flatMap((item) => checkSkillText(item)))];
  const contentSha256 = skillManifestDigest(sha256Hex(input.bytes), parts);
  const document = normalizeDocument({
    artifactId: 'pending', title: titleIn(text, input.fileName), body: text,
    sourceUrl: input.role === 'reference' ? upstreamUrl
      : `akh-skill://${encodeURIComponent(input.actorPrincipal)}/${key}/adaptation`,
    authorId: key, authorName: null, createdAt: input.now, language: null, links: linksIn(text),
  });
  const outcome = (await captureArtifacts({
    database: input.database, blobStore: input.blobStore, connectionId: input.connectionId,
    actorPrincipal: input.actorPrincipal, actorAgent: input.actorAgent, now: input.now,
    // A part that did not change between versions is the same file.
    attachedFiles: (input.parts ?? []).map((file) => file.bytes),
    artifacts: [{
      nativeId: `${key}:${input.role}:${contentSha256}`,
      bytes: input.bytes, body: document.body,
      dedupe: { normalizedText: document.body, authorId: `${key}:${input.role}`, createdAt: '1970-01-01T00:00:00.000Z' },
      nativeMetadata: {
        source: 'skill', content_kind: SKILL_CONTENT_KIND, skill_key: key,
        skill_role: input.role, upstream_url: upstreamUrl, upstream_revision: upstreamRevision,
        license, content_sha256: contentSha256, reference_artifact_id: input.referenceArtifactId ?? null,
        static_findings: staticFindings,
      },
      documentInput: {
        title: document.title, body: document.body, sourceUrl: document.sourceUrl,
        authorId: document.authorId, authorName: document.authorName, createdAt: document.createdAt,
        language: document.language, links: document.links,
      },
      role: 'captured', relations: [], nativeSensitive: staticFindings.length > 0,
      contentType: 'text/markdown', maximumBytes: SKILL_MAXIMUM_BYTES,
      skillRecord: {
        skillKey: key, role: input.role, referenceArtifactId: input.referenceArtifactId ?? null,
        upstreamUrl, upstreamRevision, license, contentSha256, changeSummary,
        staticFindings, creatorPrincipal: input.actorPrincipal, parts,
        ...(input.priorVersionId === undefined ? {} : { priorVersionId: input.priorVersionId }),
      },
    }],
  }))[0];
  if (outcome?.artifactId === null || outcome?.artifactId === undefined) {
    throw new Error('The governed skill artifact was not stored.');
  }
  if (outcome.outcome === 'quarantined') {
    return {
      skillVersionId: null, skillKey: key, role: input.role, artifactId: outcome.artifactId,
      referenceArtifactId: input.referenceArtifactId ?? null, upstreamUrl, upstreamRevision,
      license, contentSha256, changeSummary, staticFindings, state: 'quarantined',
    };
  }
  const stored = await input.database.query<SkillRow>(
    `SELECT skill_version_id, skill_key, role, artifact_id, reference_artifact_id,
      upstream_url, upstream_revision, license, content_sha256, change_summary, static_findings
     FROM canon.skill_version WHERE artifact_id = $1 AND skill_key = $2 AND role = $3
     ORDER BY created_seq DESC LIMIT 1`, [outcome.artifactId, key, input.role],
  );
  if (stored.rows[0] === undefined) throw new Error('The governed skill version was not stored.');
  return rowVersion(stored.rows[0]);
}

export type StoredSkillPart = PlannedSkillPart & { readonly partClass: SkillPartClass };

// The parts of one version, in path order. The caller authorizes the version's
// body artifact first: a part is readable exactly when its body is.
export async function readSkillParts(
  database: DatabaseClient,
  skillVersionId: string,
): Promise<readonly StoredSkillPart[]> {
  const result = await database.query<{
    path: string; part_class: SkillPartClass; content_sha256: string; byte_length: number;
  }>(
    `SELECT path, part_class, content_sha256, byte_length FROM canon.skill_part
      WHERE skill_version_id = $1 ORDER BY path`, [skillVersionId],
  );
  return result.rows.map((row) => ({
    path: row.path, partClass: row.part_class, contentSha256: row.content_sha256, byteLength: row.byte_length,
  }));
}

// The parts of several versions in one query, each in path order, for a list
// that the caller has already authorized. A version without parts is absent.
export async function readPartsOfSkills(
  database: DatabaseClient,
  skillVersionIds: readonly string[],
): Promise<ReadonlyMap<string, readonly Pick<StoredSkillPart, 'path' | 'partClass'>[]>> {
  const result = await database.query<{ skill_version_id: string; path: string; part_class: SkillPartClass }>(
    `SELECT skill_version_id, path, part_class FROM canon.skill_part
      WHERE skill_version_id = ANY($1::text[]) ORDER BY skill_version_id, path`, [[...skillVersionIds]],
  );
  const parts = new Map<string, { path: string; partClass: SkillPartClass }[]>();
  for (const row of result.rows) {
    const held = parts.get(row.skill_version_id) ?? [];
    held.push({ path: row.path, partClass: row.part_class });
    parts.set(row.skill_version_id, held);
  }
  return parts;
}
