import { getInitializedAppService } from '@/services/environment';
import { coverPreviewBase64 } from '@/services/localsend/preview';
import type { Book } from '@/types/book';
import { getCoverFilename } from '@/utils/book';
import { partialMD5 } from '@/utils/md5';

export interface ReadingCoverRequest {
  bookId: string;
  coverHash: string;
}

const legacyCoverHashes = new WeakMap<Book, string>();

export async function discoverLegacyReadingCovers(
  books: Book[],
  ids: Set<string>,
): Promise<Map<string, string>> {
  const hashes = new Map<string, string>();
  const appService = getInitializedAppService();
  if (!appService) return hashes;
  for (const book of books) {
    if (!ids.has(book.hash)) continue;
    try {
      const hash = legacyCoverHashes.get(book) ?? (await appService.computeCoverHash(book));
      if (hash) {
        legacyCoverHashes.set(book, hash);
        hashes.set(book.hash, hash);
      }
    } catch {
      // A local cover may be unavailable on this device.
    }
  }
  return hashes;
}

export async function uploadRequestedReadingCovers(
  requests: ReadingCoverRequest[],
  books: Book[],
  upload: (request: ReadingCoverRequest, dataBase64: string) => Promise<unknown>,
): Promise<void> {
  const appService = getInitializedAppService();
  if (!appService) return;
  const byId = new Map(books.map((book) => [book.hash, book]));
  const uploads = [];
  for (const request of requests) {
    const book = byId.get(request.bookId);
    if (!book || book.deletedAt) continue;
    try {
      const path = getCoverFilename(book);
      if (!(await appService.exists(path, 'Books'))) continue;
      const bytes = await appService.readFile(path, 'Books', 'binary');
      if (typeof bytes === 'string') continue;
      const actualHash = await partialMD5(new File([bytes], 'cover.png'));
      if (actualHash !== request.coverHash) continue;
      const preview = await coverPreviewBase64(bytes);
      if (!preview) continue;
      uploads.push(upload(request, preview).catch(() => undefined));
      if (uploads.length === 4) break;
    } catch {
      // Keep syncing progress if the local cover was removed or is unavailable.
    }
  }
  await Promise.all(uploads);
}
