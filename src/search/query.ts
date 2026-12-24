import { translatedTerms } from './bilingual.ts';

export type QueryKind = 'keyword' | 'natural' | 'comparative';

export type PreparedLexicalQuery = {
  readonly kind: QueryKind;
  readonly words: readonly string[];
  readonly keyTerms: readonly string[];
  readonly andText: string;
  readonly orTsquery: string;
  // One tsquery for each key term: the term or a translation of it. Together they match what
  // orTsquery matches, so a search can tell which terms of the question a record holds.
  readonly termTsqueries: readonly string[];
  readonly phraseText: string;
};

const stopWords = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'how', 'in', 'is', 'it',
  'of', 'on', 'or', 'that', 'the', 'this', 'to', 'what', 'when', 'where', 'which', 'why', 'with',
]);

// French function words (issue #1126). A long query drops them only when it
// holds at least two of them, so an English query keeps its key terms.
const frenchStopWords = new Set([
  'au', 'aux', 'avec', 'ce', 'ces', 'cette', 'dans', 'de', 'des', 'du', 'elle', 'en', 'est', 'et', 'il', 'ils',
  'la', 'le', 'les', 'leur', 'mais', 'ne', 'ou', 'où', 'par', 'pas', 'pour', 'qu', 'que', 'qui', 'quoi',
  'sa', 'se', 'ses', 'son', 'sont', 'sous', 'sur', 'un', 'une', 'vers',
  // The question words: "comment" is also an English noun that many records hold.
  'combien', 'comment', 'je', 'nos', 'notre', 'nous', 'on', 'pourquoi', 'quand', 'quel', 'quelle', 'quelles', 'quels', 'vos', 'votre', 'vous',
]);

const comparativeMarkers = new Set(['vs', 'versus', 'compare', 'comparison', 'difference', 'between']);

function wordsIn(query: string): readonly string[] {
  return query.toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

export function queryKind(query: string): QueryKind {
  const words = wordsIn(query);
  if (words.some((word) => comparativeMarkers.has(word))) return 'comparative';
  return words.length <= 3 ? 'keyword' : 'natural';
}

export function searchTerms(query: string): readonly string[] {
  const words = wordsIn(query);
  if (words.length <= 3) return [...new Set(words)].slice(0, 6);
  const french = words.filter((word) => frenchStopWords.has(word)).length >= 2;
  const useful = words.filter((word) => word.length > 1 && !stopWords.has(word) && !(french && frenchStopWords.has(word)));
  const selected = useful.length >= 2 ? useful : words.slice(0, 5);
  return [...new Set(selected)].slice(0, 6);
}

function tsqueryTerm(term: string): string {
  return term.replace(/[^\p{L}\p{N}]/gu, '');
}

// Pure. The translated OR operands of the key terms (issue #1126). Only the
// broad OR query holds them, as exact words: the AND and phrase texts keep the query words.
export function translatedOperands(keyTerms: readonly string[]): readonly string[] {
  return translatedTerms(keyTerms).map(tsqueryTerm).filter((term) => term !== '');
}

export function prepareLexicalQuery(query: string): PreparedLexicalQuery {
  const words = wordsIn(query);
  const keyTerms = searchTerms(query).map(tsqueryTerm).filter((term) => term !== '');
  const translated = new Set(translatedOperands(keyTerms));
  return {
    kind: queryKind(query),
    words,
    keyTerms,
    andText: keyTerms.join(' '),
    orTsquery: [...keyTerms, ...translated].join(' | '),
    termTsqueries: keyTerms.map((term) => [term, ...translatedOperands([term]).filter((word) => translated.has(word))].join(' | ')),
    phraseText: keyTerms.join(' '),
  };
}
