import { expect, it, vi } from 'vitest';
import { useLibraryStore } from '@/store/libraryStore';
import type { Book } from '@/types/book';
import { syncWithServer } from '@/wordflow/syncServer';

it('publishes only the reading summary with the existing WordFlow sync', async () => {
  const fixture: Book = {
    hash: 'in-progress',
    title: 'A book in progress',
    author: 'Author',
    format: 'EPUB',
    createdAt: 10,
    updatedAt: 40,
    filePath: '/local-only/book.epub',
    progress: [62, 100],
  };
  useLibraryStore
    .getState()
    .setLibrary([
      fixture,
      { ...fixture, hash: 'finished', readingStatus: 'finished', readingStatusUpdatedAt: 30 },
      { ...fixture, hash: 'unopened', progress: undefined },
      { ...fixture, hash: 'removed', deletedAt: 45 },
      { ...fixture, hash: 'audiobook', format: 'ABS' },
    ]);
  let payload: unknown;
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (String(url).endsWith('/v1/sync/push')) {
      payload = JSON.parse(String(init?.body));
      return Response.json({ serverSeq: 0 });
    }
    if (String(url).includes('/v1/sync/pull?')) return Response.json({ hasMore: false });
    return new Response(null, { status: 404 });
  });
  try {
    await syncWithServer({ url: 'https://sync.example.test', apiToken: 'test' });
    expect(payload).toMatchObject({
      readingBooks: [
        {
          bookId: 'in-progress',
          title: 'A book in progress',
          status: 'reading',
          percent: 62,
          updatedAt: 40,
          statusUpdatedAt: 0,
        },
        {
          bookId: 'finished',
          title: 'A book in progress',
          status: 'finished',
          percent: 100,
          updatedAt: 40,
          statusUpdatedAt: 30,
        },
        {
          bookId: 'removed',
          title: '',
          status: 'hidden',
          percent: 0,
          updatedAt: 45,
          statusUpdatedAt: 45,
        },
      ],
    });
    expect(JSON.stringify(payload)).not.toContain('/local-only/');
  } finally {
    fetch.mockRestore();
  }
});
