import { fromRange, parse, toRange } from 'foliate-js/epubcfi.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { attachWordFlowToDocument, detachWordFlowFromDocument } from '@/wordflow/highlighter';
import { trackWordFlowAnnotationRange } from '@/wordflow/chapterHighlights';
import { updatePhraseIndex } from '@/wordflow/phraseIndex';
import { getAllEntries, loadWordFlowSettings, saveWordEntry } from '@/wordflow/storage';
import { syncWithServer } from '@/wordflow/syncServer';
import { useWordFlowStore } from '@/wordflow/store';
import { DEFAULT_WORDFLOW_SETTINGS, WF_STATUS, type WordFlowEntry } from '@/wordflow/types';

vi.mock('@/wordflow/storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/wordflow/storage')>()),
  getAllEntries: vi.fn(),
  saveWordEntry: vi.fn(),
}));
vi.mock('@/wordflow/syncServer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/wordflow/syncServer')>()),
  syncWithServer: vi.fn(),
}));

const makePhrase = (normalizedTerm: string): WordFlowEntry => ({
  stableId: normalizedTerm,
  normalizedTerm,
  displayForm: normalizedTerm,
  language: 'en',
  isPhrase: 1,
  status: WF_STATUS.LEARNING,
  createdAt: 1,
  updatedAt: 1,
  lastSeenAt: 1,
});

async function refreshVocabulary(...entries: WordFlowEntry[]) {
  vi.mocked(getAllEntries).mockResolvedValueOnce(entries);
  await useWordFlowStore.getState().refreshEntries();
}

const options = { bookKey: 'book-1', bookTitle: 'Demo Book' };
const spans = (doc: Document) => [...doc.querySelectorAll<HTMLElement>('.wf-word')];
const terms = (doc: Document) => spans(doc).map((span) => span.dataset['wfTerm']);
let doc: Document;
let frame: HTMLIFrameElement;

beforeEach(() => {
  frame = document.createElement('iframe');
  document.body.append(frame);
  doc = frame.contentDocument!;
  useWordFlowStore.setState({
    initialized: true,
    phraseIndex: updatePhraseIndex([]),
    settings: DEFAULT_WORDFLOW_SETTINGS,
    statusMap: new Map([['take', WF_STATUS.LEARNING]]),
    activeLookup: null,
    isLookupPinned: false,
  });
});

afterEach(() => {
  detachWordFlowFromDocument(doc);
  frame.remove();
  localStorage.removeItem('wordflow_readest_settings_v1');
});

describe('WordFlow chapter regression baseline', () => {
  it('preserves text, skips links and code, and attaches only once', () => {
    doc.body.innerHTML = '<p>Take an account. <a href="#">Take</a> <code>account</code></p>';
    const original = doc.body.textContent;
    attachWordFlowToDocument(doc, options);
    const first = spans(doc)[0];
    attachWordFlowToDocument(doc, options);

    expect(doc.body.textContent).toBe(original);
    expect(terms(doc)).toEqual(['take', 'an', 'account']);
    expect(spans(doc)[0]).toBe(first);
    expect(doc.querySelector('.wf-word .wf-word')).toBeNull();
    expect(first?.dataset['wfStatus']).toBe('1');
  });

  it('leaves active selection clicks alone and looks up selected text with Q', () => {
    doc.body.innerHTML = '<p>Take into account.</p>';
    attachWordFlowToDocument(doc, options);
    const selection = doc.getSelection()!;
    selection.selectAllChildren(doc.querySelector('p')!);
    selection.collapse(spans(doc)[0]!.firstChild!, 0);
    selection.extend(spans(doc)[2]!.firstChild!, 7);
    const click = new MouseEvent('click', { bubbles: true, cancelable: true });
    spans(doc)[0]!.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(false);
    expect(useWordFlowStore.getState().activeLookup).toBeNull();

    doc.dispatchEvent(new KeyboardEvent('keydown', { key: 'q', cancelable: true }));
    expect(useWordFlowStore.getState().activeLookup?.term).toBe('take into account');
  });
});

describe('WordFlow ignored terms', () => {
  const hoverWord = (span: HTMLElement) => {
    span.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
  };
  const delay = DEFAULT_WORDFLOW_SETTINGS.hoverDelayMs;
  const ignoreTake = () =>
    useWordFlowStore.setState((state) => ({
      statusMap: new Map([['take', WF_STATUS.IGNORED]]),
      entriesVersion: state.entriesVersion + 1,
    }));

  beforeEach(() => {
    vi.useFakeTimers();
    doc.body.innerHTML = '<p>Take a look.</p>';
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('skips hover for an ignored word and preserves click and selection lookup', () => {
    ignoreTake();
    attachWordFlowToDocument(doc, options);
    const take = spans(doc)[0]!;
    hoverWord(take);
    vi.advanceTimersByTime(delay);
    expect(useWordFlowStore.getState().activeLookup).toBeNull();

    take.click();
    expect(useWordFlowStore.getState().activeLookup).toMatchObject({
      term: 'take',
      trigger: 'click',
    });
    useWordFlowStore.getState().closeLookup();

    doc.getSelection()!.selectAllChildren(take);
    doc.dispatchEvent(new KeyboardEvent('keydown', { key: 'q', cancelable: true }));
    expect(useWordFlowStore.getState().activeLookup).toMatchObject({
      term: 'take',
      trigger: 'click',
    });
  });

  it('keeps the full-phrase hover lookup for a transparent ignored phrase', async () => {
    doc.body.innerHTML = '<p>Take into account.</p>';
    await refreshVocabulary({ ...makePhrase('take into account'), status: WF_STATUS.IGNORED });
    attachWordFlowToDocument(doc, options);
    hoverWord(spans(doc)[0]!);
    vi.advanceTimersByTime(delay);
    expect(useWordFlowStore.getState().activeLookup).toMatchObject({
      term: 'take into account',
      trigger: 'hover',
    });
  });

  it('cancels a pending hover when the status becomes ignored', () => {
    attachWordFlowToDocument(doc, options);
    hoverWord(spans(doc)[0]!);
    vi.advanceTimersByTime(delay - 1);
    ignoreTake();
    vi.advanceTimersByTime(1);
    expect(useWordFlowStore.getState().activeLookup).toBeNull();
  });

  it.each([false, true])('closes an ignored hover unless pinned (pinned=%s)', (pinned) => {
    attachWordFlowToDocument(doc, options);
    hoverWord(spans(doc)[0]!);
    vi.advanceTimersByTime(delay);
    expect(useWordFlowStore.getState().activeLookup?.trigger).toBe('hover');
    useWordFlowStore.getState().setLookupPinned(pinned);
    ignoreTake();
    expect(Boolean(useWordFlowStore.getState().activeLookup)).toBe(pinned);
  });
});

describe('WordFlow EPUB positioning', () => {
  it('resolves a CFI saved before WordFlow wrapping and serializes the same text offsets', () => {
    doc.body.innerHTML = '<p>Take into account.</p>';
    const range = doc.createRange();
    range.setStart(doc.querySelector('p')!.firstChild!, 5);
    range.setEnd(doc.querySelector('p')!.firstChild!, 17);
    const cfi = fromRange(range);
    attachWordFlowToDocument(doc, options);
    const restored = toRange(doc, parse(cfi));
    expect(restored?.toString()).toBe('into account');
    expect(fromRange(restored!)).toBe(cfi);
  });
});

describe('WordFlow phrases in a loaded chapter', () => {
  const phrase = 'take into account';

  it('looks up the full phrase by click and hover, preserving source spacing', async () => {
    vi.useFakeTimers();
    try {
      doc.body.innerHTML = '<p>Take  Into&nbsp;Account; take into.</p>';
      await refreshVocabulary(makePhrase('take into'), makePhrase(phrase));
      attachWordFlowToDocument(doc, options);
      expect(terms(doc)).toEqual([phrase, 'take into']);
      expect(doc.body.textContent).toBe('Take  Into\u00a0Account; take into.');

      const first = spans(doc)[0]!;
      first.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
      vi.advanceTimersByTime(DEFAULT_WORDFLOW_SETTINGS.hoverDelayMs);
      expect(useWordFlowStore.getState().activeLookup).toMatchObject({
        term: phrase,
        displayForm: 'Take  Into\u00a0Account',
        trigger: 'hover',
        sentence: 'Take Into Account; take into.',
      });
      first.click();
      expect(useWordFlowStore.getState().activeLookup).toMatchObject({
        term: phrase,
        trigger: 'click',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps phrase matches transparent and updates all instances without replacing spans', async () => {
    doc.body.innerHTML = '<p>Take into account.</p><p>Take Into Account.</p>';
    await refreshVocabulary(makePhrase(phrase));
    attachWordFlowToDocument(doc, options);
    const initial = spans(doc);
    const originalIndex = useWordFlowStore.getState().phraseIndex;
    expect(terms(doc)).toEqual([phrase, phrase]);

    for (const status of [WF_STATUS.KNOWN, WF_STATUS.IGNORED]) {
      await refreshVocabulary({ ...makePhrase(phrase), status });
      expect(useWordFlowStore.getState().phraseIndex).toBe(originalIndex);
      expect(spans(doc)[0]).toBe(initial[0]);
      expect(spans(doc)[1]).toBe(initial[1]);
      expect(initial.map((span) => span.dataset['wfStatus'])).toEqual([
        String(status),
        String(status),
      ]);
      expect(frame.contentWindow!.getComputedStyle(initial[0]!).backgroundColor).toBe(
        'rgba(0, 0, 0, 0)',
      );
      expect(doc.querySelector('.wf-word .wf-word')).toBeNull();
    }
  });

  it('automatically highlights a phrase after it is saved from the vocabulary flow', async () => {
    doc.body.innerHTML = '<p>Take into account.</p>';
    attachWordFlowToDocument(doc, options);
    expect(terms(doc)).toEqual(['take', 'into', 'account']);

    const entry = makePhrase(phrase);
    vi.mocked(saveWordEntry).mockResolvedValueOnce({
      entry,
      savedContext: null,
      contextNeedsTranslation: false,
    });
    vi.mocked(getAllEntries).mockResolvedValueOnce([entry]);
    await useWordFlowStore.getState().saveWord({ term: phrase, status: WF_STATUS.LEARNING });
    expect(terms(doc)).toEqual([phrase]);
  });

  it('defaults existing settings to enabled and persists the independent switch', () => {
    localStorage.setItem(
      'wordflow_readest_settings_v1',
      JSON.stringify({ highlightNewWords: false }),
    );
    expect(loadWordFlowSettings()).toMatchObject({
      phraseHighlightEnabled: true,
      highlightNewWords: false,
    });
    useWordFlowStore.getState().updateSettings({ phraseHighlightEnabled: false });
    expect(loadWordFlowSettings().phraseHighlightEnabled).toBe(false);
  });

  it('rematches after a sync and restores word matches after deletion or disabling', async () => {
    doc.body.innerHTML = '<p>Take into account.</p><p>An apple.</p>';
    attachWordFlowToDocument(doc, options);
    const apple = spans(doc).at(-1);
    const state = useWordFlowStore.getState();
    useWordFlowStore.setState({
      settings: { ...state.settings, syncServerUrl: 'https://wf.example' },
    });
    vi.mocked(syncWithServer).mockResolvedValueOnce({
      syncedAt: '2026-12-03T00:00:00Z',
      pushedEntries: 0,
      pulledEntries: 1,
      serverSeq: 1,
    });
    vi.mocked(getAllEntries).mockResolvedValueOnce([makePhrase(phrase)]);
    await state.syncServerNow();

    expect(terms(doc)).toEqual([phrase, 'an', 'apple']);
    expect(spans(doc).at(-1)).toBe(apple);
    state.updateSettings({ phraseHighlightEnabled: false });
    expect(terms(doc)).toEqual(['take', 'into', 'account', 'an', 'apple']);
    state.updateSettings({ phraseHighlightEnabled: true });
    expect(terms(doc)).toEqual([phrase, 'an', 'apple']);
    await refreshVocabulary();
    expect(terms(doc)).toEqual(['take', 'into', 'account', 'an', 'apple']);
    expect(spans(doc).at(-1)).toBe(apple);
  });

  it('preserves active selections and live annotation and reading ranges across rematching', async () => {
    doc.body.innerHTML = '<p>Take into account.</p>';
    await refreshVocabulary(makePhrase(phrase));
    const readingRange = doc.createRange();
    const redrawAnnotations = vi.fn();
    attachWordFlowToDocument(doc, {
      ...options,
      getReadingRange: () => readingRange,
      redrawAnnotations,
    });
    const node = spans(doc)[0]!.firstChild!;
    readingRange.setStart(node, 5);
    readingRange.setEnd(node, 17);
    const annotationRange = readingRange.cloneRange();
    redrawAnnotations.mockClear();
    trackWordFlowAnnotationRange(doc, 'annotation-cfi', annotationRange);

    const selection = doc.getSelection()!;
    selection.addRange(readingRange.cloneRange());
    const cfi = fromRange(readingRange);
    await refreshVocabulary();
    expect(terms(doc)).toEqual([phrase]);
    expect(selection.toString()).toBe('into account');
    expect(redrawAnnotations).not.toHaveBeenCalled();

    selection.removeAllRanges();
    doc.dispatchEvent(new Event('selectionchange'));
    expect(terms(doc)).toEqual(['take', 'into', 'account']);
    expect(annotationRange.toString()).toBe('into account');
    expect(fromRange(readingRange)).toBe(cfi);
    expect(toRange(doc, parse(cfi))?.toString()).toBe('into account');
    expect(redrawAnnotations).toHaveBeenCalledOnce();
  });

  it('keeps existing annotations clickable over a phrase', async () => {
    doc.body.innerHTML = '<p>Take into account.</p>';
    await refreshVocabulary(makePhrase(phrase));
    attachWordFlowToDocument(doc, { ...options, hasAnnotationAt: () => true });
    const onAnnotationClick = vi.fn();
    doc.addEventListener('click', onAnnotationClick);
    spans(doc)[0]!.click();
    expect(onAnnotationClick).toHaveBeenCalledOnce();
    expect(useWordFlowStore.getState().activeLookup).toBeNull();
  });

  it('can match a saved phrase of numeric tokens without adding numeric word highlights', async () => {
    doc.body.innerHTML = '<p>24 7</p>';
    attachWordFlowToDocument(doc, options);
    expect(terms(doc)).toEqual([]);
    await refreshVocabulary(makePhrase('24 7'));
    expect(terms(doc)).toEqual(['24 7']);
    useWordFlowStore.getState().updateSettings({ phraseHighlightEnabled: false });
    expect(terms(doc)).toEqual([]);
    expect(doc.body.textContent).toBe('24 7');
  });

  it('matches inline fragments as one occurrence and looks up the full authored text', async () => {
    vi.useFakeTimers();
    try {
      doc.body.innerHTML = '<p>Take <em>Into</em>&nbsp;<strong>Account</strong>.</p>';
      const original = doc.body.textContent;
      const paragraph = doc.querySelector('p')!;
      const emphasis = doc.querySelector('em')!;
      const selection = doc.createRange();
      selection.setStart(paragraph.firstChild!, 0);
      selection.setEnd(doc.querySelector('strong')!.firstChild!, 7);
      const cfi = fromRange(selection);
      await refreshVocabulary(makePhrase('take into'), makePhrase(phrase));
      attachWordFlowToDocument(doc, options);
      const parts = spans(doc);
      expect(parts.map((node) => node.textContent).join('')).toBe('Take Into\u00a0Account');
      expect(terms(doc)).toEqual(parts.map(() => phrase));
      expect(doc.querySelector('em')).toBe(emphasis);
      expect(doc.body.textContent).toBe(original);
      expect(toRange(doc, parse(cfi))?.toString()).toBe('Take Into\u00a0Account');

      const first = parts[0]!;
      const last = parts.at(-1)!;
      first.dispatchEvent(new MouseEvent('pointerover', { bubbles: true }));
      vi.advanceTimersByTime(200);
      first.dispatchEvent(new MouseEvent('pointerout', { bubbles: true, relatedTarget: last }));
      last.dispatchEvent(new MouseEvent('pointerover', { bubbles: true, relatedTarget: first }));
      vi.advanceTimersByTime(60);
      expect(useWordFlowStore.getState().activeLookup).toMatchObject({
        term: phrase,
        displayForm: 'Take Into\u00a0Account',
        trigger: 'hover',
      });
      last.click();
      expect(useWordFlowStore.getState().activeLookup).toMatchObject({
        term: phrase,
        displayForm: 'Take Into\u00a0Account',
        trigger: 'click',
      });

      useWordFlowStore.getState().updateSettings({ phraseHighlightEnabled: false });
      expect(terms(doc)).toEqual(['take', 'into', 'account']);
      expect(doc.querySelector('em')).toBe(emphasis);
      expect(toRange(doc, parse(cfi))?.toString()).toBe('Take Into\u00a0Account');
    } finally {
      vi.useRealTimers();
    }
  });

  it('joins adjacent text nodes and recognizes words split by inline formatting', async () => {
    doc.body.innerHTML =
      '<p>Ta<em>ke</em> into account</p><p id="split"></p><p>mist<em>ake</em> into account</p>';
    doc
      .getElementById('split')!
      .append(doc.createTextNode('Take into '), doc.createTextNode('account'));
    await refreshVocabulary(makePhrase(phrase));
    attachWordFlowToDocument(doc, options);

    const paragraphs = [...doc.querySelectorAll('p')];
    expect(
      paragraphs.map((p) =>
        [...p.querySelectorAll('[data-wf-phrase]')].map((node) => node.textContent).join(''),
      ),
    ).toEqual(['Take into account', 'Take into account', '']);
  });

  it('looks up the stored phrase for inline inflections and reacts to the lemma switch', async () => {
    doc.body.innerHTML = '<p>She <em>took</em> into account. They take into account.</p>';
    await refreshVocabulary(makePhrase(phrase));
    attachWordFlowToDocument(doc, options);
    const variant = doc.querySelector<HTMLElement>('em [data-wf-phrase]')!;
    expect(variant.dataset['wfTerm']).toBe(phrase);
    variant.click();
    expect(useWordFlowStore.getState().activeLookup).toMatchObject({
      term: phrase,
      displayForm: 'took into account',
      sentence: 'She took into account. They take into account.',
    });

    await refreshVocabulary({ ...makePhrase(phrase), status: WF_STATUS.KNOWN });
    expect(doc.querySelector('em [data-wf-phrase]')).toBe(variant);
    expect(variant.dataset['wfStatus']).toBe('4');

    const { updateSettings } = useWordFlowStore.getState();
    updateSettings({ lemmaMatchingEnabled: false });
    expect(doc.querySelector('em [data-wf-phrase]')).toBeNull();
    expect(doc.querySelectorAll('[data-wf-phrase]')).toHaveLength(1);
    updateSettings({ lemmaMatchingEnabled: true });
    expect(doc.querySelector<HTMLElement>('em [data-wf-phrase]')?.dataset['wfStatus']).toBe('4');
  });

  it('keeps phrases inside a paragraph and away from opaque or non-inline elements', async () => {
    doc.body.innerHTML =
      '<p>Take into</p><p>account</p>' +
      '<a href="#">Take into account</a><pre><span>Take into account</span></pre>' +
      '<p>Take into, <em>account</em>. Mistake into account.</p>' +
      '<p>Take <a href="#">link</a>into account.</p><p>Take<br> into account.</p>' +
      '<p>Take <span style="display:block">into account</span></p>' +
      '<p>Take <span style="display:none">hidden</span> into account.</p>' +
      '<p>Take <img alt=""> into account.</p>';
    const original = doc.body.textContent;
    await refreshVocabulary(makePhrase(phrase));
    attachWordFlowToDocument(doc, options);
    expect(doc.querySelector('[data-wf-phrase]')).toBeNull();

    useWordFlowStore.getState().updateSettings({ phraseHighlightEnabled: false });
    useWordFlowStore.getState().updateSettings({ phraseHighlightEnabled: true });
    expect(doc.querySelector('[data-wf-phrase]')).toBeNull();
    expect(doc.body.textContent).toBe(original);
  });
});
