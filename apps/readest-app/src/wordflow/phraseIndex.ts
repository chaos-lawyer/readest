import { resolveCanonicalLemma } from './lemmatizer';
import { isEnglishPhrase, normalizeTerm } from './normalization';
import type { WordFlowEntry } from './types';

export interface PhraseTrieNode {
  children: Map<string, PhraseTrieNode>;
  // null marks a lemma shared by more than one saved phrase.
  term?: string | null;
}

export interface PhraseIndex {
  terms: ReadonlySet<string>;
  exactOnly: ReadonlySet<string>;
  root: PhraseTrieNode;
  lemmaRoot: PhraseTrieNode;
  version: number;
}

export function getPhraseWordLemma(word: string): string {
  // Contractions and possessives retain their literal spelling.
  return word.includes("'") ? word : resolveCanonicalLemma(word);
}

function sameTerms(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  return left.size === right.size && [...left].every((term) => right.has(term));
}

function addTerm(root: PhraseTrieNode, words: string[], term: string): void {
  let node = root;
  for (const word of words) {
    let child = node.children.get(word);
    if (!child) {
      child = { children: new Map() };
      node.children.set(word, child);
    }
    node = child;
  }
  node.term = node.term === undefined ? term : null;
}

export function updatePhraseIndex(entries: WordFlowEntry[], previous?: PhraseIndex): PhraseIndex {
  const terms = new Set<string>();
  const exactOnly = new Set<string>();
  for (const entry of entries) {
    if (entry.isPhrase !== 1) continue;
    const term = normalizeTerm(entry.normalizedTerm);
    if (!isEnglishPhrase(term)) continue;
    terms.add(term);
    if (entry.exactOnly) exactOnly.add(term);
  }

  if (previous && sameTerms(terms, previous.terms) && sameTerms(exactOnly, previous.exactOnly)) {
    return previous;
  }

  const root: PhraseTrieNode = { children: new Map() };
  const lemmaRoot: PhraseTrieNode = { children: new Map() };
  for (const term of terms) {
    const words = term.split(' ');
    addTerm(root, words, term);
    if (!exactOnly.has(term)) addTerm(lemmaRoot, words.map(getPhraseWordLemma), term);
  }

  return { terms, exactOnly, root, lemmaRoot, version: (previous?.version ?? -1) + 1 };
}
