import { normalizeTerm } from './normalization';
import { getPhraseWordLemma, type PhraseIndex } from './phraseIndex';

export interface PhraseMatch {
  term: string;
  start: number;
  end: number;
}

// Keep non-English letters, numbers and marks in the same token so an
// English phrase cannot start or end inside a longer word.
const TOKEN_RE = /[\p{L}\p{M}\p{N}_]+(?:['’‘-][\p{L}\p{M}\p{N}_]+)*/gu;
// A raw line or paragraph break also ends a candidate.
const SPACE_RE = /^[\t\p{Zs}]+$/u;

export function matchPhrases(
  text: string,
  index: PhraseIndex | null,
  lemmaMatchingEnabled = false,
): PhraseMatch[] {
  if (!index?.terms.size) return [];
  const tokens = Array.from(text.matchAll(TOKEN_RE), (match) => {
    const word = normalizeTerm(match[0]);
    return {
      start: match.index,
      end: match.index + match[0].length,
      word,
      lemma: lemmaMatchingEnabled ? getPhraseWordLemma(word) : word,
    };
  });
  const matches: PhraseMatch[] = [];
  for (let start = 0; start < tokens.length; start++) {
    const first = tokens[start]!;
    let exact = index.root.children.get(first.word);
    let lemma = lemmaMatchingEnabled ? index.lemmaRoot.children.get(first.lemma) : undefined;
    let longest: PhraseMatch | undefined;
    let last = start;
    for (let i = start + 1; (exact || lemma) && i < tokens.length; i++) {
      const token = tokens[i]!;
      if (!SPACE_RE.test(text.slice(tokens[i - 1]!.end, token.start))) break;
      exact = exact?.children.get(token.word);
      lemma = lemma?.children.get(token.lemma);
      const term = exact?.term ?? lemma?.term;
      if (term) {
        longest = { term, start: first.start, end: token.end };
        last = i;
      }
    }
    if (longest) matches.push(longest);
    start = last;
  }
  return matches;
}
