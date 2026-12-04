import { describe, expect, it } from 'vitest';
import * as CFI from 'foliate-js/epubcfi.js';
import type { BookDoc } from '@/libs/document';
import type { FoliateView } from '@/types/view';
import { createBookContext } from '@/services/ai/bookAssistant/bookContext';

const sections = [
  '<h1 id="one">First</h1><p>Earlier premise and examples.</p>',
  '<h1 id="two">Second</h1><p>Opening premise.</p><p id="stop">Last visible sentence.</p><p>Unseen turn.</p>',
  '<p>Continuation of second chapter across files.</p><h1 id="three">Third</h1><p>Final revelation.</p>',
];

const fixture = (protectedReading = false) => {
  const book = {
    sections: sections.map((html) => ({
      linear: 'yes',
      createDocument: async () => new DOMParser().parseFromString(html, 'text/html'),
    })),
    toc: [
      { label: '第一章', href: '0#one' },
      { label: '第二章', href: '1#two' },
      { label: '第三章：秘密', href: '2#three' },
    ],
    rendition: { layout: 'reflowable' },
  } as unknown as BookDoc;
  const view = {
    resolveNavigation: (href: string) => {
      const [index, id] = href.split('#');
      return { index: Number(index), anchor: (doc: Document) => doc.getElementById(id!) };
    },
    getCFI: (index: number, range: Range) =>
      CFI.joinIndir(CFI.fake.fromIndex(index), CFI.fromRange(range)),
  } as unknown as FoliateView;
  return createBookContext({
    book,
    view,
    currentHref: '1#two',
    currentIndex: 1,
    spoilerProtection: protectedReading,
    readingEnd: (doc) => {
      const range = doc.createRange();
      range.selectNodeContents(doc.getElementById('stop')!);
      range.collapse(false);
      return range;
    },
  });
};

describe('book assistant context', () => {
  it('reads a logical chapter across spine files and stops at the next chapter anchor', async () => {
    const context = fixture();
    const chapters = await context.contents(0, '');
    expect(chapters.entries.map(({ title }) => title)).toEqual([
      '第一章',
      '第二章',
      '第三章：秘密',
    ]);
    const first = await context.readChapter();
    const result = await context.readChapter(undefined, first.next!);
    expect(result.passages.map(({ text }) => text).join(' ')).toContain(
      'Continuation of second chapter',
    );
    expect(result.passages.map(({ text }) => text).join(' ')).not.toContain('Final revelation');
    expect(result.passages.every(({ cfi }) => CFI.isCFI.test(cfi))).toBe(true);
    const third = await context.contents(0, '第三章');
    const specified = await context.readChapter(third.entries[0]?.id);
    expect(specified.passages[0]?.text).toContain('Final revelation');
  });

  it('returns a resumable cursor when a single chapter exceeds a tool response', async () => {
    const characters = '读'.repeat(4300);
    const tail = 'The last paragraph is reachable.';
    const book = {
      sections: [
        {
          linear: 'yes',
          createDocument: async () =>
            new DOMParser().parseFromString(`<p>${characters}</p><p>${tail}</p>`, 'text/html'),
        },
      ],
      rendition: { layout: 'reflowable' },
    } as unknown as BookDoc;
    const view = {
      resolveNavigation: () => ({ index: 0 }),
      getCFI: (index: number, range?: Range) =>
        range
          ? CFI.joinIndir(CFI.fake.fromIndex(index), CFI.fromRange(range))
          : CFI.fake.fromIndex(index),
    };
    const context = createBookContext({ book, view, currentIndex: 0, spoilerProtection: false });
    const page1 = await context.readChapter();
    const firstPageText = page1.passages.map(({ text }) => text).join('');
    expect(firstPageText.length).toBeLessThan(characters.length);
    expect(page1.next).toBeTruthy();
    const page2 = await context.readChapter(undefined, page1.next!);
    const allText = firstPageText + page2.passages.map(({ text }) => text).join('');
    expect(allText.replace(/\s/g, '')).toBe((characters + tail).replace(/\s/g, ''));
    expect(page2.next).toBeNull();
  });

  it('hides future titles, text and search results when spoiler protection is active', async () => {
    const context = fixture(true);
    expect((await context.contents(0, '')).entries.map(({ title }) => title)).toEqual([
      '第一章',
      '第二章',
    ]);
    expect((await context.readChapter('chapter-3')).passages).toEqual([]);
    const current = await context.readChapter();
    expect(current.passages[0]?.text).toContain('Last visible sentence.');
    expect(current.passages[0]?.text).not.toContain('Unseen turn');
    expect(
      (await context.search('Unseen', undefined, new AbortController().signal)).passages,
    ).toEqual([]);
    const match = (await context.search('premise', undefined, new AbortController().signal))
      .passages;
    expect(match).toHaveLength(2);
    expect(match[0]?.cfi).not.toBe(match[1]?.cfi);
  });
});
