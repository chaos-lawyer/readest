import { extractSentenceFromNode, isEnglishPhrase, normalizeTerm } from './normalization';
import { resolveTermStatus, useWordFlowStore } from './store';
import { DEFAULT_WORDFLOW_COLORS, type LookupAnchorRect, type WordFlowStatus } from './types';

const STYLE_ATTR = 'data-wordflow-style';
const WORD_CLASS = 'wf-word';
const MAX_TEXT_NODES_PER_SECTION = 4000;
const ENGLISH_WORD_RE = /[A-Za-z]+(?:['\u2019][A-Za-z]+)*/g;
const SKIP_TAGS = new Set([
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'CODE',
  'PRE',
  'KBD',
  'SAMP',
  'SVG',
  'MATH',
  'RUBY',
  'RT',
  'RP',
  'TEXTAREA',
  'INPUT',
  'SELECT',
  'BUTTON',
]);

interface AttachedDocMeta {
  bookKey: string;
  bookTitle: string;
  cleanup: () => void;
}

const attachedDocs = new Map<Document, AttachedDocMeta>();
let storeSubscribed = false;

const WORDFLOW_SECTION_CSS = `
.wf-word {
  border-radius: 3px;
  cursor: pointer;
  transition: background-color 120ms ease;
}
html[data-wf-enabled="0"] .wf-word {
  background-color: transparent !important;
  cursor: inherit;
}
html[data-wf-enabled="1"][data-wf-highlight-new="1"] .wf-word[data-wf-status="0"] {
  background-color: var(--wf-color-new, rgba(59, 130, 246, 0.25));
}
html[data-wf-enabled="1"] .wf-word[data-wf-status="1"] {
  background-color: var(--wf-color-learning, rgba(234, 179, 8, 0.3));
}
html[data-wf-enabled="1"] .wf-word[data-wf-status="2"] {
  background-color: var(--wf-color-recognized, rgba(249, 115, 22, 0.3));
}
html[data-wf-enabled="1"] .wf-word[data-wf-status="3"] {
  background-color: var(--wf-color-familiar, rgba(34, 197, 94, 0.25));
}
html[data-wf-enabled="1"] .wf-word[data-wf-status="4"],
html[data-wf-enabled="1"] .wf-word[data-wf-status="-1"] {
  background-color: transparent;
}
`;

function ensureStoreSubscription(): void {
  if (storeSubscribed) return;
  storeSubscribed = true;
  let lastVersion = -1;
  useWordFlowStore.subscribe((state) => {
    if (state.entriesVersion === lastVersion) return;
    lastVersion = state.entriesVersion;
    refreshAllAttachedDocuments();
  });
}

function ensureStyleInjected(doc: Document): void {
  if (doc.head?.querySelector(`style[${STYLE_ATTR}]`)) return;
  const style = doc.createElement('style');
  style.setAttribute(STYLE_ATTR, '1');
  style.textContent = WORDFLOW_SECTION_CSS;
  (doc.head || doc.documentElement)?.appendChild(style);
}

function resolveStatus(
  term: string,
  statusMap: Map<string, WordFlowStatus>,
  lemmaStatusMap: Map<string, WordFlowStatus>,
  lemmaMatchingEnabled: boolean,
): WordFlowStatus {
  return resolveTermStatus(term, statusMap, lemmaStatusMap, lemmaMatchingEnabled);
}

function syncRootAttributes(doc: Document): void {
  const { settings } = useWordFlowStore.getState();
  const root = doc.documentElement;
  if (!root) return;
  root.setAttribute('data-wf-enabled', settings.enabled ? '1' : '0');
  root.setAttribute('data-wf-highlight-new', settings.highlightNewWords ? '1' : '0');
  const colors = settings.colors || DEFAULT_WORDFLOW_COLORS;
  root.style.setProperty('--wf-color-new', colors.new || DEFAULT_WORDFLOW_COLORS.new);
  root.style.setProperty(
    '--wf-color-learning',
    colors.learning || DEFAULT_WORDFLOW_COLORS.learning,
  );
  root.style.setProperty(
    '--wf-color-recognized',
    colors.recognized || DEFAULT_WORDFLOW_COLORS.recognized,
  );
  root.style.setProperty(
    '--wf-color-familiar',
    colors.familiar || DEFAULT_WORDFLOW_COLORS.familiar,
  );
}

function wrapTextNodesInDocument(
  doc: Document,
  statusMap: Map<string, WordFlowStatus>,
  lemmaStatusMap: Map<string, WordFlowStatus>,
  lemmaMatchingEnabled: boolean,
): void {
  if (!doc.body) return;
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      if (parent.classList.contains(WORD_CLASS)) return NodeFilter.FILTER_REJECT;
      if (SKIP_TAGS.has(parent.tagName)) return NodeFilter.FILTER_REJECT;
      if (parent.closest(`.${WORD_CLASS}, a, code, pre, ruby`)) return NodeFilter.FILTER_REJECT;
      const text = node.nodeValue;
      if (!text || !/[A-Za-z]/.test(text)) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  const textNodes: Text[] = [];
  let current: Node | null = walker.nextNode();
  while (current && textNodes.length < MAX_TEXT_NODES_PER_SECTION) {
    textNodes.push(current as Text);
    current = walker.nextNode();
  }

  for (const textNode of textNodes) {
    const raw = textNode.nodeValue || '';
    ENGLISH_WORD_RE.lastIndex = 0;
    let match: RegExpExecArray | null = ENGLISH_WORD_RE.exec(raw);
    if (!match) continue;

    const fragment = doc.createDocumentFragment();
    let lastIndex = 0;
    while (match) {
      const wordText = match[0];
      const start = match.index;
      if (start > lastIndex) {
        fragment.appendChild(doc.createTextNode(raw.slice(lastIndex, start)));
      }
      const normalized = normalizeTerm(wordText);
      const span = doc.createElement('span');
      span.className = WORD_CLASS;
      span.dataset['wfTerm'] = normalized;
      span.dataset['wfStatus'] = String(
        resolveStatus(normalized, statusMap, lemmaStatusMap, lemmaMatchingEnabled),
      );
      span.textContent = wordText;
      fragment.appendChild(span);

      lastIndex = start + wordText.length;
      match = ENGLISH_WORD_RE.exec(raw);
    }
    if (lastIndex < raw.length) {
      fragment.appendChild(doc.createTextNode(raw.slice(lastIndex)));
    }
    textNode.parentNode?.replaceChild(fragment, textNode);
  }
}

function updateDocumentWordStatuses(doc: Document): void {
  syncRootAttributes(doc);
  const { settings, statusMap, lemmaStatusMap } = useWordFlowStore.getState();
  if (!settings.enabled) return;
  const lemmaMatchingEnabled = settings.lemmaMatchingEnabled !== false;

  if (!doc.body?.querySelector(`.${WORD_CLASS}`)) {
    wrapTextNodesInDocument(doc, statusMap, lemmaStatusMap, lemmaMatchingEnabled);
    return;
  }

  const spans = doc.body.querySelectorAll<HTMLElement>(`.${WORD_CLASS}`);
  for (const span of spans) {
    const term = span.dataset['wfTerm'] || '';
    if (!term) continue;
    const nextStatus = String(resolveStatus(term, statusMap, lemmaStatusMap, lemmaMatchingEnabled));
    if (span.dataset['wfStatus'] !== nextStatus) {
      span.dataset['wfStatus'] = nextStatus;
    }
  }
}

export function refreshAllAttachedDocuments(): void {
  for (const [doc] of attachedDocs) {
    if (!doc.defaultView || !doc.body?.isConnected) {
      detachWordFlowFromDocument(doc);
      continue;
    }
    updateDocumentWordStatuses(doc);
  }
}

export function detachWordFlowFromDocument(doc: Document): void {
  const meta = attachedDocs.get(doc);
  if (!meta) return;
  meta.cleanup();
  attachedDocs.delete(doc);
}

let hoverOpenTimer: ReturnType<typeof setTimeout> | null = null;
let hoverCloseTimer: ReturnType<typeof setTimeout> | null = null;

function clearHoverOpenTimer(): void {
  if (hoverOpenTimer) {
    clearTimeout(hoverOpenTimer);
    hoverOpenTimer = null;
  }
}

export function cancelHoverLookupClose(): void {
  if (hoverCloseTimer) {
    clearTimeout(hoverCloseTimer);
    hoverCloseTimer = null;
  }
}

export function scheduleHoverLookupClose(delayMs = 220): void {
  cancelHoverLookupClose();
  hoverCloseTimer = setTimeout(() => {
    hoverCloseTimer = null;
    const state = useWordFlowStore.getState();
    if (
      state.activeLookup?.trigger === 'hover' &&
      !state.isLookupPinned &&
      !state.isLookupHovered
    ) {
      state.closeLookup();
    }
  }, delayMs);
}

function computeViewportAnchorRect(doc: Document, el: HTMLElement): LookupAnchorRect {
  const rect = el.getBoundingClientRect();
  const frameEl = doc.defaultView?.frameElement as HTMLElement | null | undefined;
  const frameRect = frameEl?.getBoundingClientRect?.();
  const offsetX = frameRect ? frameRect.left : 0;
  const offsetY = frameRect ? frameRect.top : 0;
  return {
    left: rect.left + offsetX,
    top: rect.top + offsetY,
    right: rect.right + offsetX,
    bottom: rect.bottom + offsetY,
  };
}

/**
 * Attach WordFlow highlighting and tap/hover word lookup to a foliate-js chapter Document.
 * Safe to call multiple times for the same Document.
 */
export function attachWordFlowToDocument(
  doc: Document | null | undefined,
  options: { bookKey: string; bookTitle: string },
): void {
  if (!doc || !doc.body) return;
  ensureStoreSubscription();
  void useWordFlowStore.getState().init();

  if (attachedDocs.has(doc)) {
    const existing = attachedDocs.get(doc)!;
    existing.bookKey = options.bookKey;
    existing.bookTitle = options.bookTitle;
    updateDocumentWordStatuses(doc);
    return;
  }

  ensureStyleInjected(doc);
  syncRootAttributes(doc);

  const state = useWordFlowStore.getState();
  if (state.settings.enabled) {
    wrapTextNodesInDocument(
      doc,
      state.statusMap,
      state.lemmaStatusMap,
      state.settings.lemmaMatchingEnabled !== false,
    );
  }

  let hoveredWordEl: HTMLElement | null = null;
  let lastTouchAt = 0;

  const onTouchStart = () => {
    lastTouchAt = Date.now();
    clearHoverOpenTimer();
  };

  const onPointerOver = (event: PointerEvent) => {
    if (event.pointerType && event.pointerType !== 'mouse') return;
    if (Date.now() - lastTouchAt < 800) return;

    const wfState = useWordFlowStore.getState();
    if (!wfState.settings.enabled || !wfState.settings.hoverLookupEnabled) return;
    if (wfState.isLookupPinned) return;

    const selection = doc.getSelection?.();
    if (selection && !selection.isCollapsed && selection.toString().trim().length > 0) {
      return;
    }

    const target = event.target as HTMLElement | null;
    const wordEl = target?.closest?.(`.${WORD_CLASS}`) as HTMLElement | null;
    if (!wordEl || wordEl === hoveredWordEl) return;

    const term = wordEl.dataset['wfTerm'] || normalizeTerm(wordEl.textContent);
    if (!term) return;

    hoveredWordEl = wordEl;
    clearHoverOpenTimer();
    cancelHoverLookupClose();

    const delay = Math.max(80, Math.min(1200, Number(wfState.settings.hoverDelayMs) || 260));
    hoverOpenTimer = setTimeout(() => {
      hoverOpenTimer = null;
      if (hoveredWordEl !== wordEl || !wordEl.isConnected) return;
      const latestState = useWordFlowStore.getState();
      if (!latestState.settings.enabled || !latestState.settings.hoverLookupEnabled) return;
      if (latestState.isLookupPinned) return;

      const meta = attachedDocs.get(doc);
      const displayForm = (wordEl.textContent || term).trim();
      const sentence = extractSentenceFromNode(wordEl, displayForm);
      const anchorRect = computeViewportAnchorRect(doc, wordEl);

      latestState.openLookup({
        term,
        displayForm,
        sentence,
        bookTitle: meta?.bookTitle || options.bookTitle,
        bookKey: meta?.bookKey || options.bookKey,
        trigger: 'hover',
        anchorRect,
      });
    }, delay);
  };

  const onPointerOut = (event: PointerEvent) => {
    if (event.pointerType && event.pointerType !== 'mouse') return;
    if (!hoveredWordEl) return;
    const related = event.relatedTarget as HTMLElement | null;
    if (related && hoveredWordEl.contains(related)) return;
    hoveredWordEl = null;
    clearHoverOpenTimer();
    scheduleHoverLookupClose(220);
  };

  const onClickCapture = (event: MouseEvent) => {
    const wfState = useWordFlowStore.getState();
    if (!wfState.settings.enabled) return;

    // Do not intercept if the user is actively selecting text
    const selection = doc.getSelection?.();
    if (selection && !selection.isCollapsed && selection.toString().trim().length > 0) {
      return;
    }

    const target = event.target as HTMLElement | null;
    const wordEl = target?.closest?.(`.${WORD_CLASS}`) as HTMLElement | null;
    if (!wordEl) return;

    const term = wordEl.dataset['wfTerm'] || normalizeTerm(wordEl.textContent);
    if (!term) return;

    // Prevent Readest page-turn / toolbar toggle when tapping a highlighted word
    event.preventDefault();
    event.stopPropagation();
    clearHoverOpenTimer();
    cancelHoverLookupClose();

    const meta = attachedDocs.get(doc);
    const displayForm = (wordEl.textContent || term).trim();
    const sentence = extractSentenceFromNode(wordEl, displayForm);

    wfState.openLookup({
      term,
      displayForm,
      sentence,
      bookTitle: meta?.bookTitle || options.bookTitle,
      bookKey: meta?.bookKey || options.bookKey,
      trigger: 'click',
    });
  };

  // Support desktop shortcut 'Q' to lookup selected English word or 2-9 word phrase
  const onKeyDown = (event: KeyboardEvent) => {
    const wfState = useWordFlowStore.getState();
    if (!wfState.settings.enabled) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key.toLowerCase() !== 'q') return;

    const selection = doc.getSelection?.();
    const selectedText = selection?.toString().trim() || '';
    if (!selectedText) return;
    const normalized = normalizeTerm(selectedText);
    if (!isEnglishPhrase(normalized) && !/^[a-z]+(?:'[a-z]+)?(?:-[a-z]+)*$/i.test(normalized)) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    const meta = attachedDocs.get(doc);
    const anchorNode = selection?.anchorNode || null;
    const sentence = extractSentenceFromNode(anchorNode, selectedText);

    wfState.openLookup({
      term: normalized,
      displayForm: selectedText,
      sentence,
      bookTitle: meta?.bookTitle || options.bookTitle,
      bookKey: meta?.bookKey || options.bookKey,
      trigger: 'click',
    });
  };

  doc.addEventListener('touchstart', onTouchStart, { passive: true });
  doc.addEventListener('pointerover', onPointerOver);
  doc.addEventListener('pointerout', onPointerOut);
  doc.addEventListener('click', onClickCapture, { capture: true });
  doc.addEventListener('keydown', onKeyDown);

  attachedDocs.set(doc, {
    bookKey: options.bookKey,
    bookTitle: options.bookTitle,
    cleanup: () => {
      clearHoverOpenTimer();
      doc.removeEventListener('touchstart', onTouchStart);
      doc.removeEventListener('pointerover', onPointerOver);
      doc.removeEventListener('pointerout', onPointerOut);
      doc.removeEventListener('click', onClickCapture, { capture: true });
      doc.removeEventListener('keydown', onKeyDown);
    },
  });
}
