import { resolveCanonicalLemma } from './lemmatizer';
import {
  getPhraseSlotKind,
  isEnglishPhrase,
  normalizeTerm,
  type PhraseSlotKind,
} from './normalization';
import type { WordFlowEntry } from './types';

export interface PhraseTrieNode {
  children: Map<string, PhraseTrieNode>;
  slot?: PhraseTrieNode | null;
  poss?: PhraseTrieNode | null;
  refl?: PhraseTrieNode | null;
  // null marks a lemma shared by more than one saved phrase.
  term?: string | null;
}

export interface PhraseIndex {
  terms: ReadonlySet<string>;
  exactOnly: ReadonlySet<string>;
  root: PhraseTrieNode;
  lemmaRoot: PhraseTrieNode;
  hasSlots: boolean;
  version: number;
}

type CompiledPhraseStep = { kind: 'word'; word: string; lemma: string } | { kind: PhraseSlotKind };

export function getPhraseWordLemma(word: string): string {
  // Contractions and possessives retain their literal spelling.
  return word.includes("'") ? word : resolveCanonicalLemma(word);
}

function sameTerms(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  return left.size === right.size && [...left].every((term) => right.has(term));
}

function makeNode(): PhraseTrieNode {
  return { children: new Map(), slot: null, poss: null, refl: null };
}

function compilePhraseSteps(term: string): { steps: CompiledPhraseStep[]; hasSlots: boolean } {
  const words = normalizeTerm(term).split(/\s+/).filter(Boolean);
  const steps: CompiledPhraseStep[] = [];
  for (const word of words) {
    const slotKind = getPhraseSlotKind(word);
    if (slotKind === 'slot') {
      if (!steps.length || steps[steps.length - 1]!.kind !== 'slot') {
        steps.push({ kind: 'slot' });
      }
    } else if (slotKind === 'poss' || slotKind === 'refl') {
      steps.push({ kind: slotKind });
    } else {
      steps.push({ kind: 'word', word, lemma: getPhraseWordLemma(word) });
    }
  }
  while (steps.length && steps[0]!.kind === 'slot') steps.shift();
  while (steps.length && steps[steps.length - 1]!.kind === 'slot') steps.pop();
  const hasSlots = steps.some((step) => step.kind !== 'word');
  return { steps, hasSlots };
}

function addCompiled(
  root: PhraseTrieNode,
  steps: CompiledPhraseStep[],
  term: string,
  useLemma: boolean,
): void {
  let node = root;
  for (const step of steps) {
    if (step.kind === 'word') {
      const key = useLemma ? step.lemma : step.word;
      let child = node.children.get(key);
      if (!child) {
        child = makeNode();
        node.children.set(key, child);
      }
      node = child;
    } else if (step.kind === 'slot') {
      node.slot ??= makeNode();
      node = node.slot;
    } else if (step.kind === 'poss') {
      node.poss ??= makeNode();
      node = node.poss;
    } else {
      node.refl ??= makeNode();
      node = node.refl;
    }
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

  const root = makeNode();
  const lemmaRoot = makeNode();
  let hasSlots = false;
  for (const term of terms) {
    const compiled = compilePhraseSteps(term);
    if (!compiled.steps.length) continue;
    if (compiled.hasSlots) hasSlots = true;
    addCompiled(root, compiled.steps, term, false);
    if (!exactOnly.has(term)) addCompiled(lemmaRoot, compiled.steps, term, true);
  }

  return {
    terms,
    exactOnly,
    root,
    lemmaRoot,
    hasSlots,
    version: (previous?.version ?? -1) + 1,
  };
}
