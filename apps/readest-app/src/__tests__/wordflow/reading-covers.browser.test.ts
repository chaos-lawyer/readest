import { expect, it, vi } from 'vitest';
import { useLibraryStore } from '@/store/libraryStore';
import type { Book } from '@/types/book';
import { syncWithServer } from '@/wordflow/syncServer';

const fingerprint = '578139c9e6ed4f0f1f8ccb178af393f7';
const coverFile = vi.hoisted(() => vi.fn());
vi.mock('@/services/environment', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/environment')>()),
  getInitializedAppService: () => ({
    exists: async () => true,
    readFile: coverFile,
    computeCoverHash: async () => fingerprint,
  }),
}));

it.each([
  true,
  false,
])('syncs the cover when the book already has a fingerprint: %s', async (hasHash) => {
  const cover =
    'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAGCAIAAABrW6giAAAAE0lEQVR4nGNkYPjPAANMcBaZHABM1wELBoB5tQAAAABJRU5ErkJggg==';
  coverFile.mockClear();
  coverFile.mockResolvedValue(Uint8Array.from(atob(cover), (char) => char.charCodeAt(0)).buffer);
  const book: Book = {
    hash: 'book-one',
    title: 'Current book',
    author: 'Author',
    format: 'EPUB',
    createdAt: 10,
    updatedAt: 40,
    progress: [62, 100],
    coverHash: hasHash ? fingerprint : undefined,
    coverUpdatedAt: hasHash ? 25 : undefined,
  };
  useLibraryStore.getState().setLibrary([book]);

  const pushes: unknown[] = [];
  const puts: unknown[] = [];
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (String(url).endsWith('/v1/sync/push')) {
      pushes.push(JSON.parse(String(init?.body)));
      const readingCoverUploads = puts.length
        ? []
        : [{ bookId: book.hash, coverHash: fingerprint }];
      return Response.json({ serverSeq: 0, readingCoverUploads });
    }
    if (String(url).includes('/v1/sync/pull?')) return Response.json({ hasMore: false });
    if (String(url).endsWith('/v1/study/reading/books/book-one/cover') && init?.method === 'PUT') {
      puts.push(JSON.parse(String(init.body)));
      return Response.json({ ok: true });
    }
    return new Response(null, { status: 404 });
  });
  try {
    const config = { url: 'https://sync.example.test', apiToken: 'test' };
    await syncWithServer(config);
    expect(pushes[0]).toMatchObject({
      readingBooks: [
        { bookId: 'book-one', coverHash: fingerprint, coverUpdatedAt: hasHash ? 25 : 0 },
      ],
    });
    expect(puts).toEqual([
      {
        coverHash: '578139c9e6ed4f0f1f8ccb178af393f7',
        dataBase64: expect.stringMatching(/^\/9j\//),
      },
    ]);
    expect(coverFile).toHaveBeenCalledWith('book-one/cover.png', 'Books', 'binary');
    await syncWithServer(config);
    expect(puts).toHaveLength(1);
    expect(coverFile).toHaveBeenCalledTimes(1);
  } finally {
    fetch.mockRestore();
  }
});
