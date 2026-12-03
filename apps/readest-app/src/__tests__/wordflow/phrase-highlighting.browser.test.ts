import { afterEach, expect, it } from 'vitest';
import 'foliate-js/view.js';
import { Overlayer } from 'foliate-js/overlayer.js';
import { type FoliateView, wrappedFoliateView } from '@/types/view';
import { trackWordFlowAnnotationRange } from '@/wordflow/chapterHighlights';
import { attachWordFlowToDocument, detachWordFlowFromDocument } from '@/wordflow/highlighter';
import { updatePhraseIndex } from '@/wordflow/phraseIndex';
import { useWordFlowStore } from '@/wordflow/store';
import { DEFAULT_WORDFLOW_SETTINGS, WF_STATUS, type WordFlowEntry } from '@/wordflow/types';

const phrase = 'take into account';
const entry: WordFlowEntry = {
  stableId: phrase,
  normalizedTerm: phrase,
  displayForm: phrase,
  language: 'en',
  isPhrase: 1,
  status: WF_STATUS.LEARNING,
  createdAt: 1,
  updatedAt: 1,
  lastSeenAt: 1,
};

let view: FoliateView | undefined;
const docs = new Map<number, Document>();
const urls: string[] = [];

afterEach(() => {
  for (const doc of docs.values()) detachWordFlowFromDocument(doc);
  docs.clear();
  view?.close();
  view?.remove();
  view = undefined;
  for (const url of urls.splice(0)) URL.revokeObjectURL(url);
  localStorage.removeItem('wordflow_readest_settings_v1');
});

it('preserves inline phrase lookup, selection, annotations, page turns and CFI in Foliate', async () => {
  const { updateSettings } = useWordFlowStore.getState();
  useWordFlowStore.setState({
    initialized: true,
    settings: DEFAULT_WORDFLOW_SETTINGS,
    phraseIndex: updatePhraseIndex([entry]),
    statusMap: new Map([[phrase, WF_STATUS.LEARNING]]),
  });

  view = wrappedFoliateView(document.createElement('foliate-view') as FoliateView);
  Object.assign(view.style, { display: 'block', width: '700px', height: '500px' });
  document.body.append(view);
  const chapters = [
    'First chapter. Take <em>into</em> account.',
    'Second chapter. Took <strong>Into</strong> Account.',
  ];
  let cfi = '';
  let annotationRange: Range | undefined;
  view.addEventListener('draw-annotation', (event) => {
    const { annotation, doc, draw, range } = (
      event as CustomEvent<{
        annotation: { value: string };
        doc: Document;
        draw: (overlay: typeof Overlayer.highlight) => void;
        range: Range;
      }>
    ).detail;
    annotationRange = range;
    trackWordFlowAnnotationRange(doc, annotation.value, range);
    draw(Overlayer.highlight);
  });
  view.addEventListener('load', (event) => {
    const { doc, index } = (event as CustomEvent<{ doc: Document; index: number }>).detail;
    docs.set(index, doc);
    if (index === 0 && !cfi) {
      const range = doc.createRange();
      const paragraph = doc.querySelector('p')!;
      const start = paragraph.firstChild as Text;
      const end = paragraph.lastChild as Text;
      range.setStart(start, start.data.indexOf('Take'));
      range.setEnd(end, end.length - 1);
      cfi = view!.getCFI(index, range);
    }
    attachWordFlowToDocument(doc, {
      bookKey: 'browser-fixture',
      bookTitle: 'Test EPUB',
      getReadingRange: () => view?.lastLocation?.range,
      redrawAnnotations: () => {
        const overlayer = view?.renderer.getContents().find((item) => item.doc === doc)?.overlayer;
        (overlayer as Overlayer | undefined)?.redraw();
      },
    });
  });

  const xml = (text: string) =>
    `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Test</title></head><body><p>${text}</p></body></html>`;
  const sections = chapters.map((text, index) => {
    const source = xml(text);
    const url = URL.createObjectURL(new Blob([source], { type: 'application/xhtml+xml' }));
    urls.push(url);
    return {
      id: String(index),
      cfi: `epubcfi(/6/${2 * (index + 1)})`,
      size: source.length,
      linear: 'yes',
      createDocument: async () => new DOMParser().parseFromString(source, 'application/xhtml+xml'),
      load: async () => url,
    };
  });
  await view.open({
    dir: 'ltr',
    metadata: { title: 'Test EPUB', author: '', language: 'en' },
    rendition: { layout: 'reflowable' },
    sections,
    splitTOCHref: (href) => [href],
    getCover: async () => null,
  });
  await view.renderer.goTo({ index: 0 });
  const first = docs.get(0)!;
  const firstParts = [...first.querySelectorAll<HTMLElement>('[data-wf-phrase]')];
  const firstMatch = firstParts[0]!;
  expect(first.body.textContent).toBe('First chapter. Take into account.');
  expect(firstParts.map((part) => part.textContent).join('')).toBe('Take into account');
  expect(first.querySelector('em [data-wf-phrase]')?.textContent).toBe('into');
  expect(first.defaultView!.getComputedStyle(firstMatch).backgroundColor).toBe(
    'rgba(234, 179, 8, 0.3)',
  );
  firstParts[1]!.click();
  expect(useWordFlowStore.getState().activeLookup).toMatchObject({
    term: phrase,
    displayForm: 'Take into account',
    sentence: 'First chapter. Take into account.',
  });

  await view.addAnnotation({
    cfi,
    id: 'highlight',
    type: 'annotation',
    note: '',
    createdAt: 1,
    updatedAt: 1,
  });
  expect(annotationRange?.toString()).toBe('Take into account');
  expect(view.getCFI(0, annotationRange)).toBe(cfi);

  const selection = first.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(annotationRange!.cloneRange());
  expect(selection.toString()).toBe('Take into account');
  updateSettings({ phraseHighlightEnabled: false });
  expect(first.getSelection()!.toString()).toBe('Take into account');
  expect(firstMatch.isConnected).toBe(true);
  first.getSelection()!.removeAllRanges();
  await expect.poll(() => first.querySelector('[data-wf-phrase]')).toBeNull();
  expect(annotationRange?.toString()).toBe('Take into account');
  expect(view.getCFI(0, annotationRange)).toBe(cfi);

  await view.next();
  await expect.poll(() => view?.renderer.primaryIndex).toBe(1);
  updateSettings({ phraseHighlightEnabled: true });
  await expect
    .poll(() => docs.get(1)?.querySelector('strong [data-wf-phrase]')?.textContent)
    .toBe('Into');
  docs.get(1)!.querySelector<HTMLElement>('strong [data-wf-phrase]')!.click();
  expect(useWordFlowStore.getState().activeLookup).toMatchObject({
    term: phrase,
    displayForm: 'Took Into Account',
    sentence: 'Second chapter. Took Into Account.',
  });

  const { anchor } = await view.resolveNavigation(cfi);
  expect(typeof anchor).toBe('function');
  if (typeof anchor !== 'function') throw new Error('Expected a CFI range anchor');
  await view.goTo(cfi);
  const back = docs.get(0)!;
  expect(anchor(back).toString()).toBe('Take into account');
  expect(view.renderer.primaryIndex).toBe(0);
});
