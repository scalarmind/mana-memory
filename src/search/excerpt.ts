// The excerpt of a search hit (fixes, slice X2). Found on the dev service,
// 2026-09-30: a record matched in its second paragraph, and the excerpt was
// its first characters, so the reader and the relevance judgment both read
// text that did not hold the match. The excerpt is now the best passage of
// the hit's own text, by the same terms the lexical search uses.
//
// The candidate passages are the record's start and, for each term that the
// text holds, a passage that starts 80 characters before the term and a
// passage that starts at the term. The best candidate holds the most distinct
// terms. A tie goes to the candidate that holds more pairs of query terms next
// to each other in query order, because the search gives an adjacent phrase
// double weight. A tie that remains goes to more term occurrences, and then to
// the earliest passage. The record's start stays the excerpt when no later
// candidate is better.
//
// Pure: the caller passes the text of one authorized hit and the query. The
// function reads no other text, so an excerpt can hold only that hit's text.
import { prepareLexicalQuery } from './query.ts';

// The most characters of text in one excerpt, before the ellipsis marks.
export const SEARCH_EXCERPT_CHARACTERS = 280;
// The characters of text that a context passage shows before its term.
const LEADING_CONTEXT_CHARACTERS = 80;

type TermOccurrence = { readonly term: string; readonly start: number; readonly end: number; readonly word: number };
type Passage = { readonly start: number; readonly end: number };
type PassageScore = { readonly distinct: number; readonly adjacentPairs: number; readonly occurrences: number };

// Each word of the text that is a query term, in text order, with the index
// of the word in the text. The word pattern is the pattern that the query
// preparation uses, so a term matches the same words here as in the query.
function termOccurrences(text: string, terms: ReadonlySet<string>): readonly TermOccurrence[] {
  const found: TermOccurrence[] = [];
  if (terms.size === 0) return found;
  let word = 0;
  for (const match of text.matchAll(/[\p{L}\p{N}]+/gu)) {
    const term = match[0].toLocaleLowerCase();
    if (terms.has(term)) found.push({ term, start: match.index, end: match.index + match[0].length, word });
    word += 1;
  }
  return found;
}

// The passage that starts at start and ends at a word boundary no later than
// the bound.
function passageAt(text: string, start: number): Passage {
  const targetEnd = Math.min(text.length, start + SEARCH_EXCERPT_CHARACTERS);
  const lastSpace = targetEnd === text.length ? -1 : text.lastIndexOf(' ', targetEnd);
  const end = lastSpace <= start ? targetEnd : lastSpace;
  return { start, end };
}

// The passage that starts at the first word after the space at or after
// targetStart.
function passageFrom(text: string, targetStart: number): Passage {
  const firstSpace = targetStart === 0 ? -1 : text.indexOf(' ', targetStart);
  return passageAt(text, firstSpace < 0 ? targetStart : firstSpace + 1);
}

// The query order as pairs: "a b c" gives the pairs a-b and b-c.
function queryPairs(terms: readonly string[]): ReadonlySet<string> {
  const pairs = new Set<string>();
  for (let index = 0; index + 1 < terms.length; index += 1) pairs.add(`${terms[index]!}\u0000${terms[index + 1]!}`);
  return pairs;
}

function scorePassage(passage: Passage, occurrences: readonly TermOccurrence[], from: number, pairs: ReadonlySet<string>): PassageScore {
  const terms = new Set<string>();
  let adjacentPairs = 0;
  let count = 0;
  let previous: TermOccurrence | undefined;
  for (let index = from; index < occurrences.length; index += 1) {
    const occurrence = occurrences[index]!;
    if (occurrence.start >= passage.end) break;
    if (occurrence.start < passage.start || occurrence.end > passage.end) continue;
    terms.add(occurrence.term);
    count += 1;
    if (previous !== undefined && previous.word + 1 === occurrence.word && pairs.has(`${previous.term}\u0000${occurrence.term}`)) adjacentPairs += 1;
    previous = occurrence;
  }
  return { distinct: terms.size, adjacentPairs, occurrences: count };
}

function better(candidate: PassageScore, best: PassageScore): boolean {
  if (candidate.distinct !== best.distinct) return candidate.distinct > best.distinct;
  if (candidate.adjacentPairs !== best.adjacentPairs) return candidate.adjacentPairs > best.adjacentPairs;
  return candidate.occurrences > best.occurrences;
}

// The best candidate passage. The candidates go in text order, and a later
// candidate replaces the best one only when it is strictly better, so a tie
// goes to the earliest passage.
function bestPassage(text: string, terms: readonly string[]): Passage {
  const occurrences = termOccurrences(text, new Set(terms));
  const pairs = queryPairs(terms);
  const starts = new Set<number>([0]);
  for (const occurrence of occurrences) {
    starts.add(passageFrom(text, Math.max(0, occurrence.start - LEADING_CONTEXT_CHARACTERS)).start);
    // The term start is already a word start, so a mark before the term,
    // such as "(", does not move the passage past the term.
    starts.add(occurrence.start);
  }
  let best: Passage | undefined;
  let bestScore: PassageScore | undefined;
  let lowest = 0;
  for (const start of [...starts].sort((left, right) => left - right)) {
    const candidate = passageAt(text, start);
    while (lowest < occurrences.length && occurrences[lowest]!.start < candidate.start) lowest += 1;
    const score = scorePassage(candidate, occurrences, lowest, pairs);
    if (best === undefined || bestScore === undefined || better(score, bestScore)) {
      best = candidate;
      bestScore = score;
    }
  }
  return best ?? passageAt(text, 0);
}

export function searchExcerpt(body: string, query: string): string {
  const text = body.replace(/\s+/g, ' ').trim();
  const { start, end } = bestPassage(text, prepareLexicalQuery(query).keyTerms);
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
}
