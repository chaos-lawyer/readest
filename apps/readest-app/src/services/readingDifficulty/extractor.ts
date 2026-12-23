import { DocumentLoader, type BookDoc } from '@/libs/document';
import type { Book, BookFormat } from '@/types/book';
import type { AppService } from '@/types/system';
import type { ClosableFile } from '@/utils/file';
import { isAudiobook } from '@/utils/audiobook';
import { isFeedBook } from '@/services/rss/feedBookUrl';

const UNSUPPORTED_FORMATS = new Set<BookFormat>(['CBZ', 'ABS', 'OPDSAUDIO', 'BOOKORBIT']);

const MAX_SAMPLED_SECTIONS = 24;
const TARGET_SAMPLE_CHARS = 180_000; // ~30,000 English words

type ExtractableBookDoc = BookDoc & {
  destroy?: () => void | Promise<void>;
};

export const canAnalyzeBookDifficulty = (book: Book): boolean => {
  if (book.deletedAt) return false;
  if (UNSUPPORTED_FORMATS.has(book.format)) return false;
  if (isAudiobook(book) || isFeedBook(book)) return false;
  if (!book.downloadedAt && !book.filePath) return false;
  return true;
};

const pickSectionIndices = (total: number): number[] => {
  if (total <= 0) return [];
  if (total <= MAX_SAMPLED_SECTIONS) {
    return Array.from({ length: total }, (_, i) => i);
  }
  // Skip likely frontmatter/cover (first 10%) and backmatter/index (last 8%)
  const start = Math.min(Math.floor(total * 0.1), total - MAX_SAMPLED_SECTIONS);
  const end = Math.max(start + MAX_SAMPLED_SECTIONS, Math.ceil(total * 0.92));
  const span = end - start;
  const indices: number[] = [];
  for (let i = 0; i < MAX_SAMPLED_SECTIONS; i++) {
    const idx = start + Math.floor((i * span) / MAX_SAMPLED_SECTIONS);
    if (idx < total && indices[indices.length - 1] !== idx) {
      indices.push(idx);
    }
  }
  return indices;
};

const closeResources = async (bookDoc: ExtractableBookDoc | null, file: ClosableFile | null) => {
  try {
    await bookDoc?.destroy?.();
  } catch {
    // Ignore cleanup errors
  }
  try {
    await file?.close?.();
  } catch {
    // Ignore cleanup errors
  }
};

const WORD_COUNT_TOKEN_RE =
  /[A-Za-z]+(?:['’-][A-Za-z]+)*|[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g;

export const countTextWords = (text: string): number => {
  if (!text) return 0;
  const matches = text.match(WORD_COUNT_TOKEN_RE);
  return matches ? matches.length : 0;
};

export interface ExtractedBookAnalysisData {
  chunks: string[];
  bookWordCount: number;
}

export const extractBookAnalysisData = async (
  appService: Pick<AppService, 'loadBookContent' | 'resolveNativeBookFilePath'>,
  book: Book,
): Promise<ExtractedBookAnalysisData> => {
  let file: ClosableFile | null = null;
  let bookDoc: ExtractableBookDoc | null = null;

  try {
    const [content, nativeFilePath] = await Promise.all([
      appService.loadBookContent(book),
      appService.resolveNativeBookFilePath(book),
    ]);
    file = content.file as ClosableFile;
    const opened = await new DocumentLoader(content.file, {
      nativeFilePath: nativeFilePath ?? undefined,
    }).open();
    bookDoc = opened.book as ExtractableBookDoc;

    const sections = bookDoc?.sections ?? [];
    if (!sections.length) return { chunks: [], bookWordCount: 0 };

    const sampleSet = new Set(pickSectionIndices(sections.length));
    const chunks: string[] = [];
    let sampledChars = 0;
    let bookWordCount = 0;

    for (let idx = 0; idx < sections.length; idx++) {
      const section = sections[idx];
      if (!section || typeof section.createDocument !== 'function') continue;
      try {
        const doc = await section.createDocument();
        const text = doc?.body?.textContent ?? doc?.documentElement?.textContent ?? '';
        const trimmed = text.trim();
        if (!trimmed.length) continue;
        bookWordCount += countTextWords(trimmed);
        if (sampleSet.has(idx) && sampledChars < TARGET_SAMPLE_CHARS) {
          chunks.push(trimmed);
          sampledChars += trimmed.length;
        }
      } catch {
        // Skip unreadable section and continue
      }
    }

    return { chunks, bookWordCount };
  } finally {
    await closeResources(bookDoc, file);
  }
};

export const extractBookSampleTexts = async (
  appService: Pick<AppService, 'loadBookContent' | 'resolveNativeBookFilePath'>,
  book: Book,
): Promise<string[]> => {
  const { chunks } = await extractBookAnalysisData(appService, book);
  return chunks;
};
