/**
 * Normalization, hashing, and sentence extraction helpers aligned with
 * WordFlow Chrome Extension (`shared/normalization.js`).
 */

export function normalizeTerm(text?: string | null): string {
  if (!text) return '';
  return text
    .trim()
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\s+/g, ' ');
}

const GENERAL_SLOT_TOKENS = new Set([
  'sb',
  'sb.',
  'sth',
  'sth.',
  'somebody',
  'something',
  'someone',
  'sb/sth',
  'sth/sb',
  '...',
  '…',
]);
const POSSESSIVE_SLOT_TOKENS = new Set(["one's", "sb's", "sb.'s", "somebody's", "someone's"]);
const REFLEXIVE_SLOT_TOKENS = new Set(['oneself']);
const PHRASE_WORD_RE = /^[a-z0-9]+(?:'[a-z0-9]+)?(?:-[a-z0-9]+)*$/i;

export type PhraseSlotKind = 'slot' | 'poss' | 'refl';

export function getPhraseSlotKind(token?: string | null): PhraseSlotKind | null {
  if (!token) return null;
  const clean = normalizeTerm(token);
  if (GENERAL_SLOT_TOKENS.has(clean)) return 'slot';
  if (POSSESSIVE_SLOT_TOKENS.has(clean)) return 'poss';
  if (REFLEXIVE_SLOT_TOKENS.has(clean)) return 'refl';
  return null;
}

export function isEnglishPhrase(text?: string | null): boolean {
  if (!text) return false;
  const normalized = normalizeTerm(text);
  if (!normalized.includes(' ')) return false;
  const words = normalized.split(/\s+/);
  if (words.length < 2 || words.length > 9) return false;
  let anchorCount = 0;
  let hasClosedSlot = false;
  for (const word of words) {
    const slotKind = getPhraseSlotKind(word);
    if (slotKind) {
      if (slotKind === 'poss' || slotKind === 'refl') hasClosedSlot = true;
      continue;
    }
    if (!PHRASE_WORD_RE.test(word)) return false;
    anchorCount += 1;
  }
  return anchorCount >= 2 || (anchorCount >= 1 && hasClosedSlot);
}

export function isEnglishWord(text?: string | null): boolean {
  if (!text) return false;
  const normalized = normalizeTerm(text);
  if (!normalized || normalized.includes(' ')) return false;
  return /^[a-z]+(?:'[a-z]+)?(?:-[a-z]+)*$/i.test(normalized);
}

export function getWordFlowSelectionTerm(text?: string | null): string {
  const term = normalizeTerm(text);
  return isEnglishWord(term) || isEnglishPhrase(term) ? term : '';
}

export function stringHash(str?: string | null): string {
  let hash = 0;
  if (!str || str.length === 0) return hash.toString(36);
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = (hash << 5) - hash + char;
    hash |= 0;
  }
  return Math.abs(hash).toString(36);
}

export function createStableId(prefix = 'wf'): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `${prefix}:${globalThis.crypto.randomUUID()}`;
  }
  return `${prefix}:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

const BLOCK_TAGS = new Set([
  'p',
  'div',
  'li',
  'blockquote',
  'section',
  'article',
  'td',
  'th',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
]);

/**
 * Extract the sentence surrounding a clicked/selected DOM node inside an EPUB chapter.
 */
export function extractSentenceFromNode(node: Node | null, targetText = ''): string {
  if (!node) return '';
  let block: Element | null =
    node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  while (block && !BLOCK_TAGS.has(block.localName) && block.parentElement) {
    if (block.parentElement.localName === 'body') break;
    block = block.parentElement;
  }
  const fullText = (block?.textContent || node.textContent || '').replace(/\s+/g, ' ').trim();
  if (!fullText) return '';
  if (fullText.length <= 260) return fullText;

  const sentences = (fullText.match(/[^.!?。！？]+[.!?。！？]*/g) || [fullText])
    .map((s) => s.trim())
    .filter(Boolean);

  if (targetText) {
    const lowerTarget = normalizeTerm(targetText);
    const matched = sentences.find((s) => normalizeTerm(s).includes(lowerTarget));
    if (matched) return matched.slice(0, 400);
  }
  return (sentences[0] || fullText).slice(0, 400);
}
