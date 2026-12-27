import { sha256Hex } from './artifact-identity.ts';
import { cleanTitle } from '../security/content-checks.ts';

export type CanonicalDocument = {
  readonly documentId: string;
  readonly artifactId: string;
  readonly title: string;
  readonly body: string;
  readonly sourceUrl: string;
  readonly authorId: string;
  readonly authorName: string | null;
  readonly createdAt: string;
  readonly language: string | null;
  readonly links: readonly string[];
};

export type EvidenceBlock = {
  readonly blockId: string;
  readonly documentId: string;
  readonly ordinal: number;
  readonly kind: 'paragraph';
  readonly startOffset: number;
  readonly endOffset: number;
  readonly text: string;
  readonly contentSha256: string;
  readonly coordinateUnit: 'utf16_code_unit';
  readonly parserVersion: 'akh2-text-v1';
};

function normalizedLineEndings(value: string): string {
  return value.replace(/\r\n?/g, '\n').normalize('NFC');
}

// The title of a text that has none: its first line with content.
export function firstLineTitle(text: string): string {
  return text.split('\n').find((line) => line.trim() !== '')?.trim().slice(0, 120) ?? '';
}

export function normalizeDocument(input: Omit<CanonicalDocument, 'documentId' | 'body' | 'title' | 'links'> & {
  readonly body: string;
  readonly title?: string;
  readonly links?: readonly string[];
}): CanonicalDocument {
  const body = normalizedLineEndings(input.body);
  const title = cleanTitle(input.title ?? '') || cleanTitle(firstLineTitle(body)) || 'Untitled X post';
  const links = [...new Set((input.links ?? []).map((link) => link.trim()).filter((link) => link !== ''))].sort();
  return {
    documentId: `doc_${sha256Hex(`akh:document:v1:${input.artifactId}`).slice(0, 40)}`,
    artifactId: input.artifactId,
    title,
    body,
    sourceUrl: input.sourceUrl,
    authorId: input.authorId,
    authorName: input.authorName,
    createdAt: input.createdAt,
    language: input.language,
    links,
  };
}

function nonWhitespaceSpan(text: string, start: number, end: number): readonly [number, number] | null {
  let first = start;
  let last = end;
  while (first < last && /\s/u.test(text[first] ?? '')) first += 1;
  while (last > first && /\s/u.test(text[last - 1] ?? '')) last -= 1;
  return first === last ? null : [first, last];
}

function paragraphSpans(body: string): ReadonlyArray<readonly [number, number]> {
  const spans: Array<readonly [number, number]> = [];
  let cursor = 0;
  for (const boundary of body.matchAll(/\n[\t ]*\n+/gu)) {
    const index = boundary.index;
    const span = nonWhitespaceSpan(body, cursor, index);
    if (span !== null) spans.push(span);
    cursor = index + boundary[0].length;
  }
  const finalSpan = nonWhitespaceSpan(body, cursor, body.length);
  if (finalSpan !== null) spans.push(finalSpan);
  return spans;
}

// Move 192: the number of evidence blocks that the capture makes from this
// body, without the hashes of the blocks, so a vault note can be bounded by
// its blocks before any store work.
export function evidenceBlockCount(body: string): number {
  return paragraphSpans(normalizedLineEndings(body)).length;
}

export function evidenceBlocksForDocument(
  document: Pick<CanonicalDocument, 'documentId' | 'body'>,
): readonly EvidenceBlock[] {
  return paragraphSpans(document.body).map(([startOffset, endOffset], ordinal) => {
    const text = document.body.slice(startOffset, endOffset);
    const contentSha256 = sha256Hex(text);
    return {
      blockId: `evb_${sha256Hex(`akh:evidence-block:v1:${document.documentId}:${ordinal}:${startOffset}:${endOffset}:${contentSha256}`).slice(0, 40)}`,
      documentId: document.documentId,
      ordinal,
      kind: 'paragraph',
      startOffset,
      endOffset,
      text,
      contentSha256,
      coordinateUnit: 'utf16_code_unit',
      parserVersion: 'akh2-text-v1',
    };
  });
}
