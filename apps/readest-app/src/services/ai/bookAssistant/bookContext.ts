import * as CFI from 'foliate-js/epubcfi.js';
import type { BookDoc, TOCItem } from '@/libs/document';
import type { BookNote } from '@/types/book';
import type { FoliateView } from '@/types/view';

export interface BookPassage {
  cfi: string;
  text: string;
  title?: string;
  note?: string;
}

export interface AssistantSelection {
  text: string;
  cfi?: string;
  before: string;
  after: string;
}

type Anchor = (doc: Document) => Range | Element | number | null;
interface Position {
  index: number;
  anchor?: Anchor;
}
interface Chapter extends Position {
  id: string;
  href: string;
  title: string;
  depth: number;
}

interface BookContextOptions {
  book: BookDoc;
  view: Pick<FoliateView, 'getCFI' | 'resolveNavigation'>;
  currentHref?: string;
  currentIndex: number;
  currentCfi?: string;
  readingEnd?: Anchor;
  spoilerProtection: boolean;
  notes?: BookNote[];
}

const TEXT_BUDGET = 2600;
const PASSAGE_SIZE = 760;
const CACHE_SIZE = 6;
const SCAN_BATCH = 48;
const EMPTY = { passages: [] as BookPassage[], next: null };

const BLOCKS = 'p,li,blockquote,pre,h1,h2,h3,h4,h5,h6,div,dt,dd,td,th,figcaption,section,article';

function indexDocument(doc: Document) {
  const spans: { node: Text; start: number; end: number }[] = [];
  const root = doc.body ?? doc.documentElement;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (node.nodeType === Node.TEXT_NODE || (node as Element).localName === 'br') {
        return NodeFilter.FILTER_ACCEPT;
      }
      return (node as Element).matches(
        'script,style,template,noscript,[hidden],[aria-hidden="true"]',
      )
        ? NodeFilter.FILTER_REJECT
        : NodeFilter.FILTER_SKIP;
    },
  });
  const parts: string[] = [];
  let length = 0;
  let previousBlock: Element | null = null;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeType === Node.ELEMENT_NODE) {
      parts.push('\n');
      length++;
      continue;
    }
    const text = node as Text;
    if (!text.data) continue;
    const block = text.parentElement?.closest(BLOCKS) ?? root;
    if (block !== previousBlock && length) {
      parts.push('\n\n');
      length += 2;
    }
    previousBlock = block;
    spans.push({ node: text, start: length, end: length + text.length });
    parts.push(text.data);
    length += text.length;
  }

  // Offsets keep the DOM untouched so the viewer resolves the same CFIs.
  const offset = (anchor: Range | Element, end = false) => {
    const point = doc.createRange();
    if ('startContainer' in anchor) {
      point.setStart(
        end ? anchor.endContainer : anchor.startContainer,
        end ? anchor.endOffset : anchor.startOffset,
      );
    } else {
      point.selectNodeContents(anchor);
      point.collapse(true);
    }
    let left = 0;
    let right = spans.length;
    while (left < right) {
      const mid = (left + right) >>> 1;
      const span = spans[mid]!;
      if (point.comparePoint(span.node, span.node.length) < 0) left = mid + 1;
      else right = mid;
    }
    const span = spans[left];
    if (!span) return length;
    return span.start + (point.startContainer === span.node ? point.startOffset : 0);
  };

  const range = (start: number, end: number) => {
    const first = spans.find((span) => span.end > start);
    const last = spans.find((span) => span.end >= end);
    if (!first || !last) return null;
    const result = doc.createRange();
    result.setStart(first.node, Math.max(0, start - first.start));
    result.setEnd(last.node, Math.max(0, end - last.start));
    return result;
  };

  return { doc, text: parts.join(''), offset, range };
}

function decodeCursor(cursor: string | undefined, fallbackIndex: number) {
  const match = /^(\d+):(\d+)$/.exec(cursor ?? '');
  return match ? ([Number(match[1]), Number(match[2])] as const) : ([fallbackIndex, 0] as const);
}

function tocEntries(entries: TOCItem[], depth = 0): { item: TOCItem; depth: number }[] {
  return entries.flatMap((item) => [
    { item, depth },
    ...tocEntries(item.subitems ?? [], depth + 1),
  ]);
}

function cfiBefore(cfi: string | undefined, boundary: string) {
  try {
    return !!cfi && CFI.isCFI.test(cfi) && CFI.compare(CFI.collapse(cfi, true), boundary) <= 0;
  } catch {
    return false;
  }
}

export function createBookContext(options: BookContextOptions) {
  const { book, view, currentIndex, currentHref, spoilerProtection, readingEnd, currentCfi } =
    options;
  const lastIndex = spoilerProtection ? currentIndex : book.sections.length - 1;
  const cutoff = currentCfi && CFI.isCFI.test(currentCfi) ? CFI.collapse(currentCfi, true) : null;
  const cache = new Map<number, Promise<ReturnType<typeof indexDocument>>>();

  const load = (index: number) => {
    let result = cache.get(index);
    if (!result) {
      result = book.sections[index]!.createDocument()
        .then(indexDocument)
        .catch((error: unknown) => {
          cache.delete(index);
          throw error;
        });
      cache.set(index, result);
      if (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value!);
    }
    return result;
  };

  let toc: Promise<Chapter[]> | undefined;
  const chapters = () =>
    (toc ??= (async () => {
      const result: Chapter[] = [];
      for (const { item, depth } of tocEntries(book.toc ?? [])) {
        const position: Position | undefined = await Promise.resolve(
          view.resolveNavigation(item.href),
        ).catch(() => undefined);
        if (position && position.index >= 0 && position.index < book.sections.length) {
          result.push({
            ...position,
            id: `chapter-${result.length + 1}`,
            href: item.href,
            title: item.label,
            depth,
          });
        }
      }
      return result;
    })());

  const readableEnd = (index: number, source: Awaited<ReturnType<typeof load>>) => {
    if (!spoilerProtection || index < lastIndex || book.rendition.layout === 'pre-paginated') {
      return source.text.length;
    }
    try {
      const end = readingEnd?.(source.doc);
      return end && typeof end !== 'number' ? source.offset(end, true) : 0;
    } catch {
      return 0;
    }
  };

  const chapterVisible = async (chapter: Chapter) => {
    if (chapter.index > lastIndex) return false;
    if (!spoilerProtection || chapter.index < lastIndex) return true;
    if (!chapter.anchor) return chapter.href === currentHref;
    const source = await load(chapter.index).catch(() => null);
    if (!source) return false;
    const anchor = chapter.anchor(source.doc);
    return anchor && typeof anchor !== 'number'
      ? source.offset(anchor) < readableEnd(chapter.index, source)
      : chapter.href === currentHref;
  };

  const passage = (
    index: number,
    source: Awaited<ReturnType<typeof load>>,
    start: number,
    end: number,
    title?: string,
  ) => {
    const text = source.text.slice(start, end).trim();
    if (!text) return null;
    const range = source.range(start, end);
    return range ? { text, cfi: view.getCFI(index, range), title } : null;
  };

  return {
    async selection(value: AssistantSelection | undefined) {
      if (!value || !spoilerProtection) return value;
      if (!value.cfi) return { ...value, after: '' };
      if (!cutoff || !cfiBefore(value.cfi, cutoff)) return undefined;
      try {
        const position: Position | undefined = await view.resolveNavigation(value.cfi);
        if (!position || position.index < 0 || position.index > lastIndex) return undefined;
        const source = await load(position.index);
        const anchor = position.anchor?.(source.doc);
        if (anchor && typeof anchor !== 'number') {
          const end = source.offset(anchor, true);
          return {
            ...value,
            after: source.text
              .slice(end, Math.min(end + 500, readableEnd(position.index, source)))
              .trim(),
          };
        }
      } catch {
        // A renderer-adjusted CFI may not resolve against the unmodified spine document.
      }
      return { ...value, after: '' };
    },

    async contents(offset: number, title: string) {
      const entries = await chapters();
      const items: { id: string; title?: string; depth: number }[] = [];
      const query = title.trim().toLowerCase();
      let count = 0;
      for (const entry of entries) {
        if (!entry.title.toLowerCase().includes(query) || !(await chapterVisible(entry))) continue;
        if (count++ < offset) continue;
        if (items.length === 25) return { entries: items, next: offset + items.length };
        items.push({ id: entry.id, title: entry.title.slice(0, 96), depth: entry.depth });
      }
      // Books without a TOC can still be read and searched by spine position.
      if (!entries.length && !query) {
        for (let index = offset; index <= lastIndex && items.length < 25; index++) {
          items.push({ id: `section-${index + 1}`, depth: 0 });
        }
        if (offset + items.length <= lastIndex)
          return { entries: items, next: offset + items.length };
      }
      return { entries: items, next: null };
    },

    async readChapter(chapterId?: string, cursor?: string, signal?: AbortSignal) {
      const entries = await chapters();
      const active = chapterId
        ? entries.find((entry) => entry.id === chapterId)
        : (entries.find((entry) => entry.href === currentHref) ??
          entries.findLast((entry) => entry.index === currentIndex && !entry.anchor));
      const sectionIndex = chapterId
        ? Number(/^section-(\d+)$/.exec(chapterId)?.[1] ?? 0) - 1
        : currentIndex;
      if (
        (chapterId && !active && sectionIndex < 0) ||
        (active && !(await chapterVisible(active)))
      ) {
        return EMPTY;
      }
      const first = active?.index ?? sectionIndex;
      const nextChapter =
        active &&
        entries
          .slice(entries.indexOf(active) + 1)
          .find(
            (entry) =>
              entry.depth <= active.depth && entry.href !== active.href && entry.index >= first,
          );
      const last = Math.min(
        lastIndex,
        active ? (nextChapter?.index ?? book.sections.length - 1) : first,
      );
      const [from, offset] = decodeCursor(cursor, first);
      if (from < first || from > last) return EMPTY;
      for (let index = from; index <= last; index++) {
        signal?.throwIfAborted();
        if (index !== first && book.sections[index]?.linear === 'no') continue;
        const source = await load(index);
        signal?.throwIfAborted();
        const startAnchor = index === first ? active?.anchor?.(source.doc) : null;
        const endAnchor = index === nextChapter?.index ? nextChapter.anchor?.(source.doc) : null;
        if (index === nextChapter?.index && (!endAnchor || typeof endAnchor === 'number')) break;
        const start = Math.max(
          index === from ? offset : 0,
          startAnchor && typeof startAnchor !== 'number' ? source.offset(startAnchor) : 0,
        );
        const end = Math.min(
          readableEnd(index, source),
          endAnchor && typeof endAnchor !== 'number'
            ? source.offset(endAnchor)
            : source.text.length,
        );
        if (start >= end) continue;
        const passages: BookPassage[] = [];
        const limit = Math.min(start + TEXT_BUDGET, end);
        let position = start;
        while (position < limit) {
          let stop = Math.min(position + PASSAGE_SIZE, limit);
          if (stop < end) {
            const paragraph = source.text.lastIndexOf('\n\n', stop - 1);
            if (paragraph > position + 100) stop = paragraph;
            // Keep surrogate pairs together when cutting through a long paragraph.
            if (/[\uD800-\uDBFF]/.test(source.text[stop - 1]!)) {
              if (stop === position + 1) break;
              stop--;
            }
          }
          const result = passage(index, source, position, stop, active?.title);
          if (result) passages.push(result);
          position = stop;
        }
        if (passages.length || position < end)
          return {
            passages,
            next: position < end ? `${index}:${position}` : index < last ? `${index + 1}:0` : null,
          };
      }
      return EMPTY;
    },

    async search(query: string, cursor?: string, signal?: AbortSignal) {
      const needle = query.trim();
      if (!needle) return EMPTY;
      const phrase = needle.split(/\s+/).map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
      const pattern = new RegExp(phrase.join('\\s+'), 'giu');
      const [from, offset] = decodeCursor(cursor, 0);
      const passages: BookPassage[] = [];
      const endIndex = Math.min(from + SCAN_BATCH - 1, lastIndex);
      const entries = await chapters();
      let skippedSections = 0;
      for (let index = from; index <= endIndex; index++) {
        signal?.throwIfAborted();
        if (index % 8 === 0) await new Promise((resolve) => setTimeout(resolve, 0));
        const source = await load(index).catch(() => null);
        signal?.throwIfAborted();
        if (!source) {
          skippedSections++;
          continue;
        }
        const end = readableEnd(index, source);
        const text = source.text.slice(0, end);
        pattern.lastIndex = index === from ? offset : 0;
        for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
          const anchor = source.range(match.index, pattern.lastIndex);
          if (!anchor) continue;
          const chapter = entries.findLast((entry) => {
            if (entry.index !== index) return entry.index < index;
            const anchor = entry.anchor?.(source.doc);
            if (anchor && typeof anchor !== 'number') return source.offset(anchor) <= match!.index;
            return !spoilerProtection || entry.href === currentHref || !entry.href.includes('#');
          });
          const title = chapter?.title;
          passages.push({
            text: text
              .slice(Math.max(0, match.index - 145), Math.min(end, pattern.lastIndex + 145))
              .trim(),
            cfi: view.getCFI(index, anchor),
            title,
          });
          if (passages.length === 6)
            return { passages, next: `${index}:${pattern.lastIndex}`, skippedSections };
        }
      }
      return { passages, next: endIndex < lastIndex ? `${endIndex + 1}:0` : null, skippedSections };
    },

    highlights(offset: number) {
      const notes = (options.notes ?? []).filter(
        (note) =>
          note.type === 'annotation' &&
          !note.deletedAt &&
          (note.text || note.note) &&
          (!spoilerProtection || (cutoff && cfiBefore(note.cfi, cutoff))),
      );
      const passages = notes.slice(offset, offset + 5).map((note) => ({
        cfi: note.cfi,
        text: note.text?.slice(0, 260) ?? '',
        note: note.note?.slice(0, 230),
      }));
      return {
        passages,
        next: offset + passages.length < notes.length ? offset + passages.length : null,
      };
    },
  };
}
