export type QueryKind = 'keyword' | 'natural' | 'comparative';

export type PreparedLexicalQuery = {
  readonly kind: QueryKind;
  readonly words: readonly string[];
  readonly keyTerms: readonly string[];
  readonly andText: string;
  readonly orTsquery: string;
  readonly phraseText: string;
};

const stopWords = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'how', 'in', 'is', 'it',
  'of', 'on', 'or', 'that', 'the', 'this', 'to', 'what', 'when', 'where', 'which', 'why', 'with',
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
  const useful = words.filter((word) => word.length > 1 && !stopWords.has(word));
  const selected = useful.length >= 2 ? useful : words.slice(0, 5);
  return [...new Set(selected)].slice(0, 6);
}

function tsqueryTerm(term: string): string {
  return term.replace(/[^\p{L}\p{N}]/gu, '');
}

export function prepareLexicalQuery(query: string): PreparedLexicalQuery {
  const words = wordsIn(query);
  const keyTerms = searchTerms(query).map(tsqueryTerm).filter((term) => term !== '');
  return {
    kind: queryKind(query),
    words,
    keyTerms,
    andText: keyTerms.join(' '),
    orTsquery: keyTerms.join(' | '),
    phraseText: keyTerms.join(' '),
  };
}
