import { normalizeTerm } from './normalization';
import { getPhraseWordLemma, type PhraseIndex, type PhraseTrieNode } from './phraseIndex';

export interface PhraseSpan {
  start: number;
  end: number;
}

export interface PhraseMatch {
  term: string;
  start: number;
  end: number;
  spans?: PhraseSpan[];
}

interface ScannedToken {
  start: number;
  end: number;
  word: string;
  lemma: string;
}

// Keep non-English letters, numbers and marks in the same token so an
// English phrase cannot start or end inside a longer word.
const TOKEN_RE = /[\p{L}\p{M}\p{N}_]+(?:['’‘-][\p{L}\p{M}\p{N}_]+)*/gu;
// A raw line or paragraph break also ends a candidate.
const SPACE_RE = /^[\t\p{Zs}]+$/u;
const SLOT_GAP_RE = /^['’]?[\t\p{Zs}]+$/u;
const MAX_SLOT_GAP = 5;

const POSSESSIVE_DETERMINERS = new Set([
  'my',
  'your',
  'his',
  'her',
  'its',
  'our',
  'their',
  "one's",
  'whose',
]);
const REFLEXIVE_PRONOUNS = new Set([
  'myself',
  'yourself',
  'yourselves',
  'himself',
  'herself',
  'itself',
  'ourselves',
  'themselves',
  'oneself',
]);

function isPossessiveSlice(
  tokens: ScannedToken[],
  text: string,
  startIdx: number,
  count: number,
  slotGapOk: Uint8Array,
): boolean {
  if (count < 1 || count > 3 || startIdx + count > tokens.length) return false;
  for (let i = startIdx + 1; i < startIdx + count; i++) {
    if (!slotGapOk[i]) return false;
  }
  const first = tokens[startIdx]!.word;
  if (count === 1) {
    if (POSSESSIVE_DETERMINERS.has(first) || first.endsWith("'s")) return true;
    const afterChar = text[tokens[startIdx]!.end] || '';
    return first.endsWith('s') && (afterChar === "'" || afterChar === '’');
  }
  if (count === 2 && POSSESSIVE_DETERMINERS.has(first) && tokens[startIdx + 1]!.word === 'own') {
    return true;
  }
  const targetIdx =
    tokens[startIdx + count - 1]!.word === 'own' ? startIdx + count - 2 : startIdx + count - 1;
  const targetWord = tokens[targetIdx]!.word;
  if (targetWord.endsWith("'s")) return true;
  const afterChar = text[tokens[targetIdx]!.end] || '';
  return targetWord.endsWith('s') && (afterChar === "'" || afterChar === '’');
}

function mergeAnchorSpans(
  tokens: ScannedToken[],
  anchorIndices: number[],
  gapOk: Uint8Array,
): PhraseSpan[] {
  const spans: PhraseSpan[] = [];
  let runStart = anchorIndices[0]!;
  let runPrev = anchorIndices[0]!;
  for (let i = 1; i < anchorIndices.length; i++) {
    const idx = anchorIndices[i]!;
    if (idx === runPrev + 1 && gapOk[idx]) {
      runPrev = idx;
    } else {
      spans.push({ start: tokens[runStart]!.start, end: tokens[runPrev]!.end });
      runStart = idx;
      runPrev = idx;
    }
  }
  spans.push({ start: tokens[runStart]!.start, end: tokens[runPrev]!.end });
  return spans;
}

export function matchPhrases(
  text: string,
  index: PhraseIndex | null,
  lemmaMatchingEnabled = false,
): PhraseMatch[] {
  if (!index?.terms.size) return [];
  const tokens: ScannedToken[] = Array.from(text.matchAll(TOKEN_RE), (match) => {
    const word = normalizeTerm(match[0]);
    return {
      start: match.index,
      end: match.index + match[0].length,
      word,
      lemma: lemmaMatchingEnabled ? getPhraseWordLemma(word) : word,
    };
  });
  if (!tokens.length) return [];

  const gapOk = new Uint8Array(tokens.length);
  const slotGapOk = new Uint8Array(tokens.length);
  for (let i = 1; i < tokens.length; i++) {
    const between = text.slice(tokens[i - 1]!.end, tokens[i]!.start);
    if (SPACE_RE.test(between)) {
      gapOk[i] = 1;
      slotGapOk[i] = 1;
    } else if (SLOT_GAP_RE.test(between)) {
      slotGapOk[i] = 1;
    }
  }

  if (!index.hasSlots) {
    const matches: PhraseMatch[] = [];
    for (let start = 0; start < tokens.length; start++) {
      const first = tokens[start]!;
      let exact = index.root.children.get(first.word);
      let lemma = lemmaMatchingEnabled ? index.lemmaRoot.children.get(first.lemma) : undefined;
      let longest: PhraseMatch | undefined;
      let last = start;
      for (let i = start + 1; (exact || lemma) && i < tokens.length; i++) {
        if (!gapOk[i]) break;
        const token = tokens[i]!;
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

  const claimed = new Uint8Array(tokens.length);
  const matches: PhraseMatch[] = [];

  for (let start = 0; start < tokens.length; start++) {
    if (claimed[start]) continue;
    let best: {
      term: string;
      anchors: number[];
      anchorLen: number;
      gapTokens: number;
      isExact: boolean;
    } | null = null;

    const consider = (
      exactNode: PhraseTrieNode | null | undefined,
      lemmaNode: PhraseTrieNode | null | undefined,
      anchors: number[],
      lastIdx: number,
    ) => {
      if (!anchors.length) return;
      const exactTerm = exactNode?.term;
      const lemmaTerm = lemmaNode?.term;
      const term = exactTerm ?? lemmaTerm;
      if (!term) return;
      const isExact = Boolean(exactTerm);
      const anchorLen = anchors.length;
      const gapTokens = lastIdx - anchors[0]! + 1 - anchorLen;
      if (
        !best ||
        anchorLen > best.anchorLen ||
        (anchorLen === best.anchorLen && isExact && !best.isExact) ||
        (anchorLen === best.anchorLen && isExact === best.isExact && gapTokens < best.gapTokens)
      ) {
        best = { term, anchors: anchors.slice(), anchorLen, gapTokens, isExact };
      }
    };

    const step = (
      exactNode: PhraseTrieNode | null | undefined,
      lemmaNode: PhraseTrieNode | null | undefined,
      tokIdx: number,
      anchors: number[],
      prevWasSlot: boolean,
    ) => {
      if (!exactNode && !lemmaNode) return;
      if (anchors.length > 0) {
        consider(exactNode, lemmaNode, anchors, tokIdx - 1);
      }
      if (tokIdx >= tokens.length) return;

      const canAdvanceWord =
        anchors.length === 0
          ? tokIdx === start
          : prevWasSlot
            ? Boolean(slotGapOk[tokIdx])
            : Boolean(gapOk[tokIdx]);
      if (canAdvanceWord && !claimed[tokIdx]) {
        const tok = tokens[tokIdx]!;
        const nextExact = exactNode?.children.get(tok.word);
        const nextLemma = lemmaMatchingEnabled ? lemmaNode?.children.get(tok.lemma) : undefined;
        if (nextExact || nextLemma) {
          anchors.push(tokIdx);
          step(nextExact, nextLemma, tokIdx + 1, anchors, false);
          anchors.pop();
        }
      }

      const nextReflExact = exactNode?.refl;
      const nextReflLemma = lemmaNode?.refl;
      if ((nextReflExact || nextReflLemma) && (anchors.length === 0 || slotGapOk[tokIdx])) {
        if (!claimed[tokIdx] && REFLEXIVE_PRONOUNS.has(tokens[tokIdx]!.word)) {
          const isTerminalTwoWord =
            anchors.length < 2 &&
            Boolean(nextReflExact?.term ?? nextReflLemma?.term) &&
            !(nextReflExact?.children.size || nextReflLemma?.children.size);
          if (isTerminalTwoWord) anchors.push(tokIdx);
          step(nextReflExact, nextReflLemma, tokIdx + 1, anchors, true);
          if (isTerminalTwoWord) anchors.pop();
        }
      }

      const nextPossExact = exactNode?.poss;
      const nextPossLemma = lemmaNode?.poss;
      if ((nextPossExact || nextPossLemma) && (anchors.length === 0 || slotGapOk[tokIdx])) {
        for (let gap = 1; gap <= 3 && tokIdx + gap <= tokens.length; gap++) {
          if (isPossessiveSlice(tokens, text, tokIdx, gap, slotGapOk)) {
            step(nextPossExact, nextPossLemma, tokIdx + gap, anchors, true);
          }
        }
      }

      const nextSlotExact = exactNode?.slot;
      const nextSlotLemma = lemmaNode?.slot;
      if (nextSlotExact || nextSlotLemma) {
        for (let gap = 0; gap <= MAX_SLOT_GAP && tokIdx + gap <= tokens.length; gap++) {
          if (gap > 0 && !slotGapOk[tokIdx + gap - 1]) break;
          step(nextSlotExact, nextSlotLemma, tokIdx + gap, anchors, true);
        }
      }
    };

    step(index.root, lemmaMatchingEnabled ? index.lemmaRoot : null, start, [], false);

    if (best && (best as { anchors: number[] }).anchors.length > 0) {
      const winner = best as { term: string; anchors: number[] };
      for (const idx of winner.anchors) claimed[idx] = 1;
      const spans = mergeAnchorSpans(tokens, winner.anchors, gapOk);
      if (spans.length === 1) {
        matches.push({ term: winner.term, start: spans[0]!.start, end: spans[0]!.end });
      } else {
        matches.push({
          term: winner.term,
          start: spans[0]!.start,
          end: spans[spans.length - 1]!.end,
          spans,
        });
      }
    }
  }

  return matches;
}
