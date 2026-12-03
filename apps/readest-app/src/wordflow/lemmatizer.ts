/**
 * Lightweight offline English lemmatizer & inflection expander for Readest WordFlow.
 * Mirrors WordFlow Chrome Extension (`shared/lemmatizer.js`) for consistent cross-device behavior.
 */

import {
  AMBIGUOUS_INDEPENDENT_FORMS,
  CONTRACTION_KEEP_SET,
  IRREGULAR_ADJ_TO_BASE,
  IRREGULAR_ADJECTIVES,
  IRREGULAR_NOUN_TO_BASE,
  IRREGULAR_NOUNS,
  IRREGULAR_VERB_TO_BASE,
  IRREGULAR_VERBS,
  NON_INFLECTED_BASE_WORDS,
  SILENT_E_BASES,
} from './morphologyData';
import { normalizeTerm } from './normalization';

export type LemmaConfidence = 'high' | 'medium' | 'low';

export interface LemmaCandidate {
  lemma: string;
  formType: string;
  confidence: LemmaConfidence;
}

const VOWELS = new Set(['a', 'e', 'i', 'o', 'u']);
const DOUBLEABLE_CONSONANTS = new Set(['b', 'd', 'g', 'l', 'm', 'n', 'p', 'r', 't', 'z']);
const CACHE_LIMIT = 5000;
const candidateCache = new Map<string, LemmaCandidate[]>();

function isSingleEnglishWord(term: string): boolean {
  return Boolean(
    term && term.length >= 2 && term.length <= 48 && /^[a-z]+(?:'[a-z]+)?(?:-[a-z]+)*$/.test(term),
  );
}

function isVowel(ch: string): boolean {
  return VOWELS.has(ch);
}

function isConsonant(ch: string): boolean {
  return ch >= 'a' && ch <= 'z' && !VOWELS.has(ch);
}

export function stripPossessive(term: string): string {
  const norm = normalizeTerm(term);
  if (!norm || norm.includes(' ') || CONTRACTION_KEEP_SET.has(norm)) return norm;
  if (norm.endsWith("'s") && norm.length > 3) {
    const stem = norm.slice(0, -2);
    if (/^[a-z]+(?:-[a-z]+)*$/.test(stem)) return stem;
  }
  if (norm.endsWith("'") && norm.length > 3 && norm.endsWith("s'")) {
    const stem = norm.slice(0, -1);
    if (/^[a-z]+(?:-[a-z]+)*$/.test(stem)) return stem;
  }
  return norm;
}

export function getLemmaCandidates(rawTerm: string): LemmaCandidate[] {
  const normalized = normalizeTerm(rawTerm);
  if (!normalized || normalized.includes(' ') || !isSingleEnglishWord(normalized)) {
    return [];
  }

  const cached = candidateCache.get(normalized);
  if (cached) return cached;

  const results = computeLemmaCandidates(normalized);
  if (candidateCache.size >= CACHE_LIMIT) {
    candidateCache.clear();
  }
  candidateCache.set(normalized, results);
  return results;
}

function computeLemmaCandidates(normalized: string): LemmaCandidate[] {
  const candidates: LemmaCandidate[] = [];
  const seen = new Set<string>([normalized]);
  const isAmbiguous = AMBIGUOUS_INDEPENDENT_FORMS.has(normalized);

  const push = (lemma: string, formType: string, rawConfidence: LemmaConfidence = 'high') => {
    if (!lemma || lemma.length < 2 || seen.has(lemma)) return;
    if (!/^[a-z]+(?:-[a-z]+)*$/.test(lemma)) return;
    seen.add(lemma);
    const confidence: LemmaConfidence = isAmbiguous ? 'low' : rawConfidence;
    candidates.push({ lemma, formType, confidence });
  };

  // 0. Possessive stripping (e.g. "children's" -> "child" -> "children")
  const stripped = stripPossessive(normalized);
  if (stripped !== normalized) {
    for (const nested of computeLemmaCandidates(stripped)) {
      push(nested.lemma, `possessive_${nested.formType}`, nested.confidence);
    }
    push(stripped, 'possessive', 'high');
    return candidates;
  }

  if (normalized.includes("'")) return candidates;

  // 1. Irregular tables
  for (const hit of IRREGULAR_VERB_TO_BASE.get(normalized) || []) {
    push(hit.lemma, hit.formType, 'high');
  }
  for (const hit of IRREGULAR_NOUN_TO_BASE.get(normalized) || []) {
    push(hit.lemma, hit.formType, 'high');
  }
  for (const hit of IRREGULAR_ADJ_TO_BASE.get(normalized) || []) {
    push(hit.lemma, hit.formType, 'high');
  }

  if (NON_INFLECTED_BASE_WORDS.has(normalized)) {
    return candidates;
  }

  // 2a. -ies -> -y
  if (normalized.length > 4 && normalized.endsWith('ies')) {
    const stem = normalized.slice(0, -3);
    if (stem.length >= 2 && isConsonant(stem[stem.length - 1] || '')) {
      push(`${stem}y`, 'plural_or_3sg', 'high');
    } else if (stem.length >= 1) {
      push(`${stem}ie`, 'plural_or_3sg', 'medium');
    }
  }

  // 2b. -ves -> -f / -fe
  if (normalized.length > 4 && normalized.endsWith('ves')) {
    const stem = normalized.slice(0, -3);
    const withVe = `${stem}ve`;
    if (SILENT_E_BASES.has(withVe)) {
      push(withVe, 'plural_or_3sg', 'high');
    }
    push(`${stem}f`, 'plural_ves', 'medium');
    push(`${stem}fe`, 'plural_ves', 'medium');
  }

  // 2c. -es / -s
  if (normalized.length > 3 && normalized.endsWith('es')) {
    const stemEs = normalized.slice(0, -2);
    const stemS = normalized.slice(0, -1);
    if (/(?:ch|sh|x|z|ss|o)$/.test(stemEs)) {
      push(stemEs, 'plural_or_3sg', 'high');
      if (SILENT_E_BASES.has(stemS)) {
        push(stemS, 'plural_or_3sg', 'medium');
      }
    } else if (SILENT_E_BASES.has(stemS) || stemS.length >= 2) {
      push(stemS, 'plural_or_3sg', 'high');
    }
  } else if (
    normalized.length > 3 &&
    normalized.endsWith('s') &&
    !normalized.endsWith('ss') &&
    !normalized.endsWith('us') &&
    !normalized.endsWith('is') &&
    !normalized.endsWith('os')
  ) {
    push(normalized.slice(0, -1), 'plural_or_3sg', 'high');
  }

  // 2d. -ied -> -y
  if (normalized.length > 4 && normalized.endsWith('ied')) {
    const stem = normalized.slice(0, -3);
    if (stem.length >= 2 && isConsonant(stem[stem.length - 1] || '')) {
      push(`${stem}y`, 'verb_past', 'high');
    } else {
      push(`${stem}ie`, 'verb_past', 'medium');
    }
  }

  // 2e. -ed
  if (normalized.length > 4 && normalized.endsWith('ed') && !normalized.endsWith('ied')) {
    addSuffixedCandidates(normalized.slice(0, -2), normalized.slice(0, -1), 'verb_past', push);
  }

  // 2f. -ying -> -ie / -y
  if (normalized.length > 4 && normalized.endsWith('ying')) {
    const stem = normalized.slice(0, -4);
    const withIe = `${stem}ie`;
    const withY = `${stem}y`;
    if (SILENT_E_BASES.has(withIe)) {
      push(withIe, 'verb_ing', 'high');
      push(withY, 'verb_ing', 'medium');
    } else {
      push(withY, 'verb_ing', 'high');
      if (stem.length >= 1 && stem.length <= 3) {
        push(withIe, 'verb_ing', 'medium');
      }
    }
  }

  // 2g. -ing
  if (normalized.length > 4 && normalized.endsWith('ing') && !normalized.endsWith('ying')) {
    const stemIng = normalized.slice(0, -3);
    addSuffixedCandidates(stemIng, `${stemIng}e`, 'verb_ing', push);
  }

  // 2h. -ier / -iest -> -y
  if (normalized.length > 4 && normalized.endsWith('ier')) {
    const stem = normalized.slice(0, -3);
    if (stem.length >= 2 && isConsonant(stem[stem.length - 1] || '')) {
      push(`${stem}y`, 'adj_comp', 'high');
    }
  }
  if (normalized.length > 5 && normalized.endsWith('iest')) {
    const stem = normalized.slice(0, -4);
    if (stem.length >= 2 && isConsonant(stem[stem.length - 1] || '')) {
      push(`${stem}y`, 'adj_sup', 'high');
    }
  }

  // 2i. -er / -est
  if (normalized.length > 4 && normalized.endsWith('er') && !normalized.endsWith('ier')) {
    const stemEr = normalized.slice(0, -2);
    addComparativeCandidates(stemEr, `${stemEr}e`, 'adj_comp', push);
  }
  if (normalized.length > 5 && normalized.endsWith('est') && !normalized.endsWith('iest')) {
    const stemEst = normalized.slice(0, -3);
    addSuffixedCandidates(stemEst, `${stemEst}e`, 'adj_sup', push);
  }

  return candidates;
}

function addSuffixedCandidates(
  bareStem: string,
  eStem: string,
  formType: string,
  push: (lemma: string, formType: string, confidence?: LemmaConfidence) => void,
): void {
  if (bareStem.length < 2) return;

  if (hasDoubledTrailingConsonant(bareStem)) {
    push(bareStem.slice(0, -1), formType, 'high');
    push(bareStem, formType, 'medium');
    return;
  }

  if (SILENT_E_BASES.has(eStem)) {
    push(eStem, formType, 'high');
    push(bareStem, formType, 'medium');
    return;
  }

  if (prefersSilentE(bareStem)) {
    push(eStem, formType, 'high');
    push(bareStem, formType, 'medium');
  } else {
    push(bareStem, formType, 'high');
    if (canTakeSilentE(bareStem)) {
      push(eStem, formType, 'medium');
    }
  }
}

function addComparativeCandidates(
  bareStem: string,
  eStem: string,
  formType: string,
  push: (lemma: string, formType: string, confidence?: LemmaConfidence) => void,
): void {
  if (bareStem.length < 2) return;
  if (hasDoubledTrailingConsonant(bareStem)) {
    push(bareStem.slice(0, -1), formType, 'high');
    push(bareStem, formType, 'low');
    return;
  }
  if (SILENT_E_BASES.has(eStem)) {
    push(eStem, formType, 'medium');
    push(bareStem, formType, 'low');
    return;
  }
  push(bareStem, formType, 'low');
  if (canTakeSilentE(bareStem)) {
    push(eStem, formType, 'low');
  }
}

function hasDoubledTrailingConsonant(stem: string): boolean {
  if (stem.length < 3) return false;
  const last = stem[stem.length - 1] || '';
  const prev = stem[stem.length - 2] || '';
  const before = stem[stem.length - 3] || '';
  if (last !== prev || !DOUBLEABLE_CONSONANTS.has(last)) return false;
  if (last === 'l' && stem.length <= 4) return false;
  return isVowel(before);
}

function prefersSilentE(stem: string): boolean {
  if (stem.length < 2) return false;
  if (/[vz]$/.test(stem)) return true;
  if (/(?:at|iz|is|uc|ud|ur|iv|ov|av|ev|nc|rc|sc|dg|bl|cl|dl|fl|gl|kl|pl|tl|zl)$/.test(stem)) {
    return true;
  }
  return false;
}

function canTakeSilentE(stem: string): boolean {
  if (stem.length < 2) return false;
  const last = stem[stem.length - 1] || '';
  if (!isConsonant(last) || last === 'w' || last === 'x' || last === 'y') return false;
  return true;
}

export function extractLemmaFromDictText(inflectionsText = '', queriedTerm = ''): string {
  const text = String(inflectionsText || '').trim();
  if (!text) return '';
  const queryNorm = normalizeTerm(queriedTerm);
  const match = text.match(/是\s*([A-Za-z][A-Za-z'-]{1,47})\s*的/);
  if (match?.[1]) {
    const candidate = normalizeTerm(match[1]);
    if (candidate && candidate !== queryNorm && isSingleEnglishWord(candidate)) {
      return candidate;
    }
  }
  return '';
}

export function resolveCanonicalLemma(rawTerm: string, dictLemmaHint = ''): string {
  const normalized = normalizeTerm(rawTerm);
  if (!normalized || normalized.includes(' ')) return normalized;

  if (AMBIGUOUS_INDEPENDENT_FORMS.has(normalized)) return normalized;

  const cleanHint = normalizeTerm(dictLemmaHint);
  if (
    cleanHint &&
    !cleanHint.includes(' ') &&
    isSingleEnglishWord(cleanHint) &&
    cleanHint !== normalized
  ) {
    return cleanHint;
  }

  const highConfidence = getLemmaCandidates(normalized).find((item) => item.confidence === 'high');
  if (highConfidence) return highConfidence.lemma;

  return normalized;
}

export function expandInflectedForms(rawLemma: string): string[] {
  const lemma = normalizeTerm(rawLemma);
  if (!lemma || lemma.includes(' ') || !isSingleEnglishWord(lemma)) return [];

  const forms = new Set<string>();
  const add = (form: string) => {
    const clean = normalizeTerm(form);
    if (clean && clean !== lemma) forms.add(clean);
  };

  for (const f of IRREGULAR_VERBS[lemma] || []) add(f);
  for (const f of IRREGULAR_NOUNS[lemma] || []) add(f);
  for (const f of IRREGULAR_ADJECTIVES[lemma] || []) add(f);

  if (/[^aeiou]y$/.test(lemma)) {
    add(`${lemma.slice(0, -1)}ies`);
  } else if (/(?:s|x|z|ch|sh|o)$/.test(lemma)) {
    add(`${lemma}es`);
  }
  add(`${lemma}s`);
  add(`${lemma}'s`);

  if (/[^aeiou]y$/.test(lemma)) {
    add(`${lemma.slice(0, -1)}ied`);
  } else if (lemma.endsWith('e')) {
    add(`${lemma}d`);
  } else {
    add(`${lemma}ed`);
    if (shouldDoubleFinalConsonant(lemma)) {
      add(`${lemma}${lemma[lemma.length - 1]}ed`);
    }
  }

  if (lemma.endsWith('ie')) {
    add(`${lemma.slice(0, -2)}ying`);
  } else if (
    lemma.endsWith('e') &&
    !lemma.endsWith('ee') &&
    !lemma.endsWith('ye') &&
    !lemma.endsWith('oe')
  ) {
    add(`${lemma.slice(0, -1)}ing`);
  } else {
    add(`${lemma}ing`);
    if (shouldDoubleFinalConsonant(lemma)) {
      add(`${lemma}${lemma[lemma.length - 1]}ing`);
    }
  }

  if (/[^aeiou]y$/.test(lemma)) {
    add(`${lemma.slice(0, -1)}ier`);
    add(`${lemma.slice(0, -1)}iest`);
  } else if (lemma.endsWith('e')) {
    add(`${lemma}r`);
    add(`${lemma}st`);
  } else {
    add(`${lemma}er`);
    add(`${lemma}est`);
    if (shouldDoubleFinalConsonant(lemma)) {
      add(`${lemma}${lemma[lemma.length - 1]}er`);
      add(`${lemma}${lemma[lemma.length - 1]}est`);
    }
  }

  return [...forms];
}

function shouldDoubleFinalConsonant(word: string): boolean {
  if (word.length < 3) return false;
  const last = word[word.length - 1] || '';
  const prev = word[word.length - 2] || '';
  const before = word[word.length - 3] || '';
  if (!DOUBLEABLE_CONSONANTS.has(last)) return false;
  return isVowel(prev) && isConsonant(before);
}

export function areSameWordFamily(termA: string, termB: string): boolean {
  const a = normalizeTerm(termA);
  const b = normalizeTerm(termB);
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.includes(' ') || b.includes(' ')) return false;

  const setA = new Set([a, ...getLemmaCandidates(a).map((c) => c.lemma)]);
  const setB = new Set([b, ...getLemmaCandidates(b).map((c) => c.lemma)]);
  for (const item of setA) {
    if (setB.has(item)) return true;
  }
  return false;
}
