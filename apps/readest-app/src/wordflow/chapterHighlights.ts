import type { PhraseIndex } from './phraseIndex';
import { normalizeTerm } from './normalization';
import { matchPhrases } from './phraseMatcher';
import { hasTermSenseHint, resolveTermStatus, useWordFlowStore } from './store';

export const WORD_CLASS = 'wf-word';
const MAX_TEXT_NODES_PER_SECTION = 4000;
const ENGLISH_WORD_RE = /[A-Za-z]+(?:['\u2019][A-Za-z]+)*/g;
const SKIP_ELEMENTS = [
  '.wf-word',
  'a',
  'script',
  'style',
  'noscript',
  'code',
  'pre',
  'kbd',
  'samp',
  'svg',
  'math',
  'ruby',
  'rt',
  'rp',
  'textarea',
  'input',
  'select',
  'button',
  '[hidden]',
  '[cfi-inert]',
  '[contenteditable]:not([contenteditable="false"])',
].join(', ');

// These tags can split a word or phrase without adding visible content.
const TRANSPARENT_INLINE = 'span, em, strong, b, i, u, s, small, mark, abbr, cite, dfn, var';

interface PhraseOccurrence {
  term: string;
  displayForm: string;
  surfaceText: string;
}

interface PhraseFragment {
  start: number;
  end: number;
  occurrence: PhraseOccurrence;
}

interface TextRun {
  nodes: ChildNode[];
  phrases: PhraseFragment[];
}

interface TextGroup {
  runs: TextRun[];
  occurrences: Map<number, PhraseOccurrence>;
}

interface ChapterHighlights {
  groups: TextGroup[] | null;
  phraseVersion: number | null;
  phraseLemmaEnabled: boolean;
  pending: boolean;
}

const chapters = new WeakMap<Document, ChapterHighlights>();
const phraseOccurrences = new WeakMap<HTMLElement, PhraseOccurrence>();

export function getPhraseOccurrence(span: HTMLElement): PhraseOccurrence | undefined {
  return phraseOccurrences.get(span);
}

function collectTextGroups(doc: Document): TextGroup[] {
  const groups: TextGroup[] = [];
  let current: TextGroup | undefined;
  let count = 0;

  const visit = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE && node.nodeValue) {
      if (!current) {
        current = { runs: [], occurrences: new Map() };
        groups.push(current);
      }
      current.runs.push({ nodes: [node as Text], phrases: [] });
      count++;
      return;
    }

    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const element = node as Element;
    const inline = element.matches(TRANSPARENT_INLINE);
    const style = inline ? doc.defaultView?.getComputedStyle(element) : undefined;
    const transparent =
      inline && (!style?.display || ['inline', 'contents'].includes(style.display));
    if (!transparent) current = undefined;
    if (
      element.matches(SKIP_ELEMENTS) ||
      style?.display === 'none' ||
      style?.visibility === 'hidden'
    ) {
      current = undefined;
      return;
    }
    for (const child of element.childNodes) {
      if (count >= MAX_TEXT_NODES_PER_SECTION) break;
      visit(child);
    }
    if (!transparent) current = undefined;
  };

  visit(doc.body);
  return groups;
}

function planGroup(
  group: TextGroup,
  index: PhraseIndex | null,
  lemmaMatchingEnabled: boolean,
  initial: boolean,
) {
  const texts = group.runs.map(({ nodes }) => {
    if (
      !nodes[0]?.isConnected ||
      nodes.some((node, i) => i > 0 && nodes[i - 1]?.nextSibling !== node)
    ) {
      return null;
    }
    return nodes.map((node) => node.textContent).join('');
  });
  // A detached or edited run breaks the original inline stream.
  const text = texts.map((part) => part ?? '\u2029').join('');
  const matches = matchPhrases(text, index, lemmaMatchingEnabled);
  const occurrences = new Map<number, PhraseOccurrence>();
  const spanTasks: Array<{ start: number; end: number; occurrence: PhraseOccurrence }> = [];
  for (const match of matches) {
    const spans = match.spans?.length ? match.spans : [{ start: match.start, end: match.end }];
    const displayForm =
      spans.length > 1
        ? spans.map((s) => text.slice(s.start, s.end)).join(' … ')
        : text.slice(match.start, match.end);
    const surfaceText = text.slice(match.start, match.end);
    const previous = group.occurrences.get(match.start);
    const occurrence =
      previous?.term === match.term &&
      previous.displayForm === displayForm &&
      previous.surfaceText === surfaceText
        ? previous
        : { term: match.term, displayForm, surfaceText };
    occurrences.set(match.start, occurrence);
    for (const sp of spans) {
      spanTasks.push({ start: sp.start, end: sp.end, occurrence });
    }
  }
  spanTasks.sort((a, b) => a.start - b.start);
  group.occurrences = occurrences;

  // Project the group offsets back into the original text nodes.
  let offset = 0;
  let taskIndex = 0;
  return group.runs.flatMap((run, i) => {
    const part = texts[i];
    const start = offset;
    offset += part?.length ?? 1;
    if (!part) return [];

    const phrases: PhraseFragment[] = [];
    while (taskIndex < spanTasks.length && spanTasks[taskIndex]!.start < offset) {
      const task = spanTasks[taskIndex]!;
      phrases.push({
        start: Math.max(0, task.start - start),
        end: Math.min(part.length, task.end - start),
        occurrence: task.occurrence,
      });
      if (task.end > offset) break;
      taskIndex++;
    }

    if (initial && !phrases.length && !/[A-Za-z]/.test(part)) return [];
    if (
      !initial &&
      phrases.length === run.phrases.length &&
      phrases.every((phrase, j) => {
        const previous = run.phrases[j]!;
        return (
          phrase.occurrence === previous.occurrence &&
          phrase.start === previous.start &&
          phrase.end === previous.end
        );
      })
    )
      return [];
    return [{ run, text: part, phrases }];
  });
}

function renderRun(doc: Document, run: TextRun, text: string, phrases: PhraseFragment[]): void {
  const fragment = doc.createDocumentFragment();
  let offset = 0;

  const appendMatch = (term: string, start: number, end: number, occurrence?: PhraseOccurrence) => {
    if (offset < start) fragment.append(text.slice(offset, start));
    const span = doc.createElementNS('http://www.w3.org/1999/xhtml', 'span') as HTMLSpanElement;
    span.className = WORD_CLASS;
    span.setAttribute('cfi-skip', '');
    span.dataset['wfTerm'] = term;
    if (occurrence) {
      span.dataset['wfPhrase'] = '1';
      phraseOccurrences.set(span, occurrence);
    }
    span.textContent = text.slice(start, end);
    fragment.append(span);
    offset = end;
  };

  const appendWordsUntil = (end: number) => {
    const start = offset;
    for (const word of text.slice(start, end).matchAll(ENGLISH_WORD_RE)) {
      appendMatch(normalizeTerm(word[0]), start + word.index, start + word.index + word[0].length);
    }
  };

  for (const phrase of phrases) {
    appendWordsUntil(phrase.start);
    appendMatch(phrase.occurrence.term, phrase.start, phrase.end, phrase.occurrence);
  }
  appendWordsUntil(text.length);
  if (offset < text.length) fragment.append(text.slice(offset));

  const nodes = [...fragment.childNodes];
  run.nodes[0]!.before(fragment);
  for (const node of run.nodes) node.remove();
  run.nodes = nodes;
  run.phrases = phrases;
}

export interface ChapterRangeHooks {
  getReadingRange?: () => Range | null | undefined;
  redrawAnnotations?: () => void;
  hasAnnotationAt?: (event: MouseEvent) => boolean;
}

const annotationRanges = new WeakMap<Document, Map<string, WeakRef<Range>>>();

export function trackWordFlowAnnotationRange(doc: Document, value: string, range: Range): void {
  let ranges = annotationRanges.get(doc);
  if (!ranges) {
    ranges = new Map();
    annotationRanges.set(doc, ranges);
  }
  ranges.set(value, new WeakRef(range));
}

// Foliate keeps live Ranges for the current position and annotation overlays.
// Record endpoints in the runs being replaced. Other endpoints track the DOM
// edits on their own, including boundaries on the original parent element.
function saveChapterRanges(doc: Document, runs: TextRun[], readingRange?: Range | null) {
  const ranges = new Set<Range>();
  if (readingRange) ranges.add(readingRange);
  const annotations = annotationRanges.get(doc);
  for (const [value, ref] of annotations ?? []) {
    const range = ref.deref();
    if (range) ranges.add(range);
    else annotations?.delete(value);
  }
  if (!ranges.size) return [];

  const boundaries = new Map<Node, { run: TextRun; offset: number; length: number }>();
  for (const run of runs) {
    let offset = 0;
    for (const node of run.nodes) {
      const length = node.textContent?.length ?? 0;
      const boundary = { run, offset, length };
      boundaries.set(node, boundary);
      if (node.firstChild) boundaries.set(node.firstChild, boundary);
      offset += length;
    }
  }

  const saveBoundary = (node: Node, offset: number) => {
    const boundary = boundaries.get(node);
    if (!boundary) return undefined;
    const localOffset =
      node.nodeType === Node.ELEMENT_NODE ? (offset ? boundary.length : 0) : offset;
    return { run: boundary.run, offset: boundary.offset + localOffset };
  };
  return [...ranges].flatMap((range) => {
    const start = saveBoundary(range.startContainer, range.startOffset);
    const end = saveBoundary(range.endContainer, range.endOffset);
    return start || end ? [{ range, start, end }] : [];
  });
}

function restoreChapterRanges(saved: ReturnType<typeof saveChapterRanges>): void {
  const resolveBoundary = ({ run, offset }: { run: TextRun; offset: number }) => {
    for (const node of run.nodes) {
      const text = (node.firstChild ?? node) as Text;
      if (offset <= text.length) return { node: text, offset };
      offset -= text.length;
    }
    return undefined;
  };
  for (const { range, start, end } of saved) {
    const startBoundary = (start && resolveBoundary(start)) ?? {
      node: range.startContainer,
      offset: range.startOffset,
    };
    const endBoundary = (end && resolveBoundary(end)) ?? {
      node: range.endContainer,
      offset: range.endOffset,
    };
    range.setStart(startBoundary.node, startBoundary.offset);
    range.setEnd(endBoundary.node, endBoundary.offset);
  }
}

export function updateChapterHighlights(doc: Document, hooks: ChapterRangeHooks): void {
  const { settings, statusMap, lemmaStatusMap, senseHintSet, lemmaSenseHintSet, phraseIndex } =
    useWordFlowStore.getState();
  if (!settings.enabled) return;

  let chapter = chapters.get(doc);
  if (!chapter) {
    chapter = { groups: null, phraseVersion: null, phraseLemmaEnabled: false, pending: false };
    chapters.set(doc, chapter);
  }
  const index = settings.phraseHighlightEnabled ? phraseIndex : null;
  const version = index?.version ?? null;
  const lemmaMatchingEnabled = settings.lemmaMatchingEnabled !== false;
  const phraseLemmaEnabled = Boolean(index && lemmaMatchingEnabled);
  if (
    !chapter.groups ||
    chapter.phraseVersion !== version ||
    chapter.phraseLemmaEnabled !== phraseLemmaEnabled
  ) {
    if (doc.getSelection()?.isCollapsed === false) {
      chapter.pending = true;
    } else {
      const initial = !chapter.groups;
      chapter.groups ??= collectTextGroups(doc);
      const changes = chapter.groups.flatMap((group) =>
        planGroup(group, index, phraseLemmaEnabled, initial),
      );
      if (changes.length) {
        const saved = saveChapterRanges(
          doc,
          changes.map(({ run }) => run),
          hooks.getReadingRange?.(),
        );
        for (const { run, text, phrases } of changes) renderRun(doc, run, text, phrases);
        restoreChapterRanges(saved);
        hooks.redrawAnnotations?.();
      }
      chapter.phraseVersion = version;
      chapter.phraseLemmaEnabled = phraseLemmaEnabled;
      chapter.pending = false;
    }
  } else {
    chapter.pending = false;
  }

  for (const group of chapter.groups ?? []) {
    for (const run of group.runs) {
      for (const node of run.nodes) {
        if (node.nodeType !== Node.ELEMENT_NODE) continue;
        const span = node as HTMLElement;
        const term = span.dataset['wfTerm']!;
        const statusNum = resolveTermStatus(
          term,
          statusMap,
          lemmaStatusMap,
          settings.lemmaMatchingEnabled !== false,
        );
        const status = String(statusNum);
        if (span.dataset['wfStatus'] !== status) span.dataset['wfStatus'] = status;
        const senseHint =
          !span.dataset['wfPhrase'] &&
          statusNum === 4 &&
          hasTermSenseHint(
            term,
            statusMap,
            senseHintSet,
            lemmaSenseHintSet,
            settings.lemmaMatchingEnabled !== false,
          )
            ? '1'
            : '';
        if (senseHint) {
          if (span.dataset['wfSenseHint'] !== '1') span.dataset['wfSenseHint'] = '1';
        } else if (span.dataset['wfSenseHint']) {
          delete span.dataset['wfSenseHint'];
        }
      }
    }
  }
}

export function hasPendingChapterHighlights(doc: Document): boolean {
  return chapters.get(doc)?.pending ?? false;
}
