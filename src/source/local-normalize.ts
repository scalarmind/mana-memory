import { basename } from 'node:path';
import { sha256Hex } from '../knowledge/artifact-identity.ts';
import { normalizeDocument } from '../knowledge/document.ts';
import type { NormalizedArtifact } from '../ingestion/capture.ts';

export const LOCAL_MAXIMUM_BYTES = 10 * 1024 * 1024;
export const LOCAL_FILE_EXTENSIONS = ['.md', '.txt', '.json'] as const;

const secretName = /(?:^|[._-])(env|secret|secrets|token|tokens|credential|credentials|private[-_]?key|id_rsa)(?:$|[._-])/iu;
const ignoredName = /^(?:\.git|node_modules)$/u;

// Why a name is not imported (Move 201): a name that looks like a secret is
// told apart from a hidden or tool file, because a person reads the first as
// "Mana protected me" and the second as "Mana ignored clutter".
export function localPathSkipReason(name: string): 'secret_name' | 'hidden_or_ignored' | null {
  if (secretName.test(name)) return 'secret_name';
  if (name.startsWith('.') || ignoredName.test(name) || /(?:~|\.tmp|\.temp|\.swp)$/iu.test(name)) return 'hidden_or_ignored';
  return null;
}

export function localPathIsExcluded(name: string): boolean {
  return localPathSkipReason(name) !== null;
}

export function localContentType(path: string): string | null {
  const lower = path.toLocaleLowerCase();
  if (lower.endsWith('.md')) return 'text/markdown';
  if (lower.endsWith('.txt')) return 'text/plain';
  if (lower.endsWith('.json')) return 'application/json';
  return null;
}

export function localNativeId(connectionId: string, relativePath: string): string {
  return `local_${sha256Hex(`akh:local-native:v1:${connectionId}\u0000${relativePath}`).slice(0, 40)}`;
}

// One revision of one file: its path identity and the hash of its bytes. A
// source record keeps this id, so a later run finds the record of a content.
export function localRevisionNativeId(stableNativeId: string, contentSha256: string): string {
  return `${stableNativeId}:${contentSha256}`;
}

// A leading YAML front matter block in a markdown note usually carries editor
// metadata, not note content. Keep the block out of the document body and
// use its title when one exists; the original bytes keep the block.
//
// A note that is only its properties is the exception: the properties are
// the note. On a real vault of 111 notes (2026-09-23), 109 were records kept
// entirely in properties, and every one was dropped as "no text" (Move 201).
function markdownFrontMatter(text: string): { readonly title: string | null; readonly body: string } {
  if (!text.startsWith('---')) return { title: null, body: text };
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/u.exec(text);
  if (match === null) return { title: null, body: text };
  const properties = (match[1] ?? '').trim();
  const titleValue = /^title[ \t]*:[ \t]*(.+)$/mu.exec(properties)?.[1]?.trim() ?? '';
  const title = titleValue.replace(/^(["'])(.*)\1$/u, '$2').trim();
  const rest = text.slice(match[0].length).trim();
  // A title alone is a name, not knowledge, so it does not make a body.
  const onlyTitle = properties.split(/\r?\n/u).every((line) => line.trim() === '' || /^title[ \t]*:/u.test(line));
  return { title: title === '' ? null : title, body: rest !== '' ? rest : onlyTitle ? '' : properties };
}

function baseTitle(relativePath: string): string {
  return basename(relativePath).replace(/\.(?:md|txt|json)$/iu, '');
}

function titleFor(relativePath: string, text: string, contentType: string): string {
  if (contentType === 'text/markdown') {
    const heading = /^#\s+(.+)$/mu.exec(text)?.[1]?.trim();
    if (heading !== undefined && heading !== '') return heading;
  }
  if (contentType === 'application/json') {
    try {
      const value = JSON.parse(text) as unknown;
      if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
        const title = (value as Record<string, unknown>).title;
        if (typeof title === 'string' && title.trim() !== '') return title.trim();
      }
    } catch {
      throw new Error('The local JSON file is not valid JSON.');
    }
  }
  return baseTitle(relativePath);
}

function linksIn(text: string): readonly string[] {
  const links: string[] = [];
  for (const match of text.matchAll(/https?:\/\/[^\s<>"')\]]+/giu)) {
    try {
      const value = new URL(match[0]);
      value.hash = '';
      links.push(value.href);
    } catch {
      // Ignore text that only resembles a URL.
    }
    if (links.length >= 200) break;
  }
  return [...new Set(links)].sort();
}

export function normalizeLocalFile(input: {
  readonly connectionId: string;
  readonly relativePath: string;
  readonly bytes: Uint8Array;
  readonly modifiedAt: string;
}): { readonly artifact: NormalizedArtifact; readonly stableNativeId: string; readonly contentSha256: string } {
  if (input.bytes.byteLength > LOCAL_MAXIMUM_BYTES) throw new Error('The local file exceeds 10 MiB.');
  const contentType = localContentType(input.relativePath);
  if (contentType === null) throw new Error('The local file type is not supported.');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(input.bytes).normalize('NFC').trim();
  if (text === '') throw new Error('The local file has no text.');
  // The review of Move 192: U+0000 is valid UTF-8, but the database stores
  // no U+0000 in a text column, so every capture of the file fails.
  if (text.includes('\u0000')) throw new Error('The local file holds a NUL character.');
  const parts = contentType === 'text/markdown' ? markdownFrontMatter(text) : { title: null, body: text };
  if (parts.body === '') throw new Error('The local file has no text.');
  const stableNativeId = localNativeId(input.connectionId, input.relativePath);
  const contentSha256 = sha256Hex(input.bytes);
  const document = normalizeDocument({
    artifactId: 'pending',
    title: parts.title ?? titleFor(input.relativePath, parts.body, contentType),
    body: parts.body,
    sourceUrl: `akh-local://${input.connectionId}/${input.relativePath.split('/').map(encodeURIComponent).join('/')}`,
    authorId: input.connectionId,
    authorName: null,
    createdAt: input.modifiedAt,
    language: null,
    links: linksIn(text),
  });
  return {
    stableNativeId,
    contentSha256,
    artifact: {
      nativeId: localRevisionNativeId(stableNativeId, contentSha256),
      bytes: input.bytes,
      body: document.body,
      // The review of #612 (#619): the checks also read a title from the filename.
      checkedText: `${document.title}\n${text}`,
      dedupe: {
        normalizedText: document.body,
        authorId: stableNativeId,
        createdAt: '1970-01-01T00:00:00.000Z',
      },
      nativeMetadata: {
        source: 'local',
        local_native_id: stableNativeId,
        relative_path: input.relativePath,
        modified_at: input.modifiedAt,
        content_sha256: contentSha256,
        content_kind: 'local_file',
      },
      documentInput: {
        title: document.title,
        body: document.body,
        sourceUrl: document.sourceUrl,
        authorId: document.authorId,
        authorName: document.authorName,
        createdAt: document.createdAt,
        language: document.language,
        links: document.links,
      },
      role: 'captured',
      relations: [],
      nativeSensitive: false,
      contentType,
      maximumBytes: LOCAL_MAXIMUM_BYTES,
    },
  };
}
