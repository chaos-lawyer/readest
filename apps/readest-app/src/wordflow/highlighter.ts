import { extractSentenceFromNode, getWordFlowSelectionTerm, normalizeTerm } from './normalization';
import {
  getPhraseOccurrence,
  hasPendingChapterHighlights,
  updateChapterHighlights,
  WORD_CLASS,
  type ChapterRangeHooks,
} from './chapterHighlights';
import { resolveTermStatus, useWordFlowStore } from './store';
import { DEFAULT_WORDFLOW_COLORS, WF_STATUS, type LookupAnchorRect } from './types';

const STYLE_ATTR = 'data-wordflow-style';
const IGNORED_STATUS = String(WF_STATUS.IGNORED);
interface AttachedDocMeta {
  bookKey: string;
  bookTitle: string;
  hooks: ChapterRangeHooks;
  frame: Element | null;
  cleanup: () => void;
}

const attachedDocs = new Map<Document, AttachedDocMeta>();
let storeSubscribed = false;

const WORDFLOW_SECTION_CSS = `
.wf-word {
  display: inline !important;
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
html[data-wf-enabled="1"] .wf-word[data-wf-status="4"][data-wf-sense-hint="1"] {
  text-decoration: underline dashed rgba(15, 118, 110, 0.58) 1.5px;
  text-underline-offset: 3px;
}
`;

function ensureStoreSubscription(): void {
  if (storeSubscribed) return;
  storeSubscribed = true;
  useWordFlowStore.subscribe((state, previous) => {
    if (
      state.settings !== previous.settings ||
      state.entriesVersion !== previous.entriesVersion ||
      state.phraseIndex !== previous.phraseIndex
    ) {
      refreshAllAttachedDocuments();
      const { activeLookup, isLookupPinned, statusMap, lemmaStatusMap, settings } = state;
      if (
        activeLookup?.trigger === 'hover' &&
        !activeLookup.term.includes(' ') &&
        !isLookupPinned &&
        resolveTermStatus(
          activeLookup.term,
          statusMap,
          lemmaStatusMap,
          settings.lemmaMatchingEnabled !== false,
        ) === WF_STATUS.IGNORED
      ) {
        state.closeLookup();
      }
    }
  });
}

function isIgnoredWord(element: HTMLElement): boolean {
  return !element.dataset['wfPhrase'] && element.dataset['wfStatus'] === IGNORED_STATUS;
}

function ensureStyleInjected(doc: Document): void {
  if (doc.head?.querySelector(`style[${STYLE_ATTR}]`)) return;
  const style = doc.createElementNS('http://www.w3.org/1999/xhtml', 'style');
  style.setAttribute(STYLE_ATTR, '1');
  style.textContent = WORDFLOW_SECTION_CSS;
  (doc.head || doc.documentElement)?.appendChild(style);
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

export function refreshAllAttachedDocuments(): void {
  for (const [doc, meta] of attachedDocs) {
    if (meta.frame && (!meta.frame.isConnected || doc.defaultView?.frameElement !== meta.frame)) {
      detachWordFlowFromDocument(doc);
      continue;
    }
    if (!doc.body?.isConnected) continue;
    syncRootAttributes(doc);
    updateChapterHighlights(doc, meta.hooks);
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
  options: { bookKey: string; bookTitle: string } & ChapterRangeHooks,
): void {
  if (!doc || !doc.body) return;
  ensureStoreSubscription();
  void useWordFlowStore.getState().init();

  if (attachedDocs.has(doc)) {
    const existing = attachedDocs.get(doc)!;
    existing.bookKey = options.bookKey;
    existing.bookTitle = options.bookTitle;
    existing.hooks = options;
    syncRootAttributes(doc);
    updateChapterHighlights(doc, options);
    return;
  }

  ensureStyleInjected(doc);
  syncRootAttributes(doc);

  updateChapterHighlights(doc, options);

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
    if (!wordEl || wordEl === hoveredWordEl || isIgnoredWord(wordEl)) return;
    const occurrence = getPhraseOccurrence(wordEl);
    if (occurrence && hoveredWordEl && occurrence === getPhraseOccurrence(hoveredWordEl)) return;

    const term = wordEl.dataset['wfTerm'] || normalizeTerm(wordEl.textContent);
    if (!term) return;

    hoveredWordEl = wordEl;
    clearHoverOpenTimer();
    cancelHoverLookupClose();

    const delay = Math.max(80, Math.min(1200, Number(wfState.settings.hoverDelayMs) || 260));
    hoverOpenTimer = setTimeout(() => {
      hoverOpenTimer = null;
      if (hoveredWordEl !== wordEl || !wordEl.isConnected || isIgnoredWord(wordEl)) return;
      if (doc.getSelection()?.isCollapsed === false) return;
      const latestState = useWordFlowStore.getState();
      if (!latestState.settings.enabled || !latestState.settings.hoverLookupEnabled) return;
      if (latestState.isLookupPinned) return;

      const meta = attachedDocs.get(doc);
      const occ = getPhraseOccurrence(wordEl);
      const displayForm = occ?.displayForm ?? (wordEl.textContent || term).trim();
      const sentence = extractSentenceFromNode(wordEl, occ?.surfaceText ?? displayForm);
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
    const relatedWord = related?.closest?.<HTMLElement>(`.${WORD_CLASS}`);
    const occurrence = getPhraseOccurrence(hoveredWordEl);
    if (occurrence && relatedWord && occurrence === getPhraseOccurrence(relatedWord)) return;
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
    if (wordEl.dataset['wfPhrase'] && attachedDocs.get(doc)?.hooks.hasAnnotationAt?.(event)) return;

    const term = wordEl.dataset['wfTerm'] || normalizeTerm(wordEl.textContent);
    if (!term) return;

    // Prevent Readest page-turn / toolbar toggle when tapping a highlighted word
    event.preventDefault();
    event.stopPropagation();
    clearHoverOpenTimer();
    cancelHoverLookupClose();

    const meta = attachedDocs.get(doc);
    const occ = getPhraseOccurrence(wordEl);
    const displayForm = occ?.displayForm ?? (wordEl.textContent || term).trim();
    const sentence = extractSentenceFromNode(wordEl, occ?.surfaceText ?? displayForm);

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
    const term = getWordFlowSelectionTerm(selectedText);
    if (!term) return;

    event.preventDefault();
    event.stopPropagation();
    const meta = attachedDocs.get(doc);
    const anchorNode = selection?.anchorNode || null;
    const sentence = extractSentenceFromNode(anchorNode, selectedText);

    wfState.openLookup({
      term,
      displayForm: selectedText,
      sentence,
      bookTitle: meta?.bookTitle || options.bookTitle,
      bookKey: meta?.bookKey || options.bookKey,
      trigger: 'click',
    });
  };

  const onSelectionChange = () => {
    const meta = attachedDocs.get(doc);
    if (meta && hasPendingChapterHighlights(doc) && doc.getSelection()?.isCollapsed !== false) {
      updateChapterHighlights(doc, meta.hooks);
    }
  };
  const onPageHide = () => detachWordFlowFromDocument(doc);
  const chapterWindow = doc.defaultView;
  chapterWindow?.addEventListener('pagehide', onPageHide);
  doc.addEventListener('selectionchange', onSelectionChange);
  doc.addEventListener('touchstart', onTouchStart, { passive: true });
  doc.addEventListener('pointerover', onPointerOver);
  doc.addEventListener('pointerout', onPointerOut);
  doc.addEventListener('click', onClickCapture, { capture: true });
  doc.addEventListener('keydown', onKeyDown);

  attachedDocs.set(doc, {
    bookKey: options.bookKey,
    bookTitle: options.bookTitle,
    hooks: options,
    frame: chapterWindow?.frameElement ?? null,
    cleanup: () => {
      if (hoveredWordEl) clearHoverOpenTimer();
      chapterWindow?.removeEventListener('pagehide', onPageHide);
      doc.removeEventListener('selectionchange', onSelectionChange);
      doc.removeEventListener('touchstart', onTouchStart);
      doc.removeEventListener('pointerover', onPointerOver);
      doc.removeEventListener('pointerout', onPointerOut);
      doc.removeEventListener('click', onClickCapture, { capture: true });
      doc.removeEventListener('keydown', onKeyDown);
    },
  });
}
