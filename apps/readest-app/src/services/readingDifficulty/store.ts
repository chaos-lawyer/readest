import { create } from 'zustand';
import type { Book } from '@/types/book';
import type { AppService } from '@/types/system';
import { analyzeTextDifficultyFull, loadFrequencyMap } from './analyzer';
import { canAnalyzeBookDifficulty, extractBookAnalysisData } from './extractor';
import { loadAllLemmaProfiles, putLemmaProfile, type BookLemmaProfile } from './lemmaDb';
import { READING_DIFFICULTY_VERSION, type BookReadingDifficulty } from './types';

const STORAGE_KEY = 'readest-reading-difficulty-v1';
const IDLE_DELAY_MS = 120;

const loadPersistedMap = (): Record<string, BookReadingDifficulty> => {
  if (typeof window === 'undefined') return {};
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object') return {};
    return parsed as Record<string, BookReadingDifficulty>;
  } catch {
    return {};
  }
};

const savePersistedMap = (map: Record<string, BookReadingDifficulty>) => {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota errors
  }
};

const waitIdle = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

interface ReadingDifficultyState {
  byHash: Record<string, BookReadingDifficulty>;
  lemmaProfilesByHash: Record<string, BookLemmaProfile>;
  analyzingHashes: Record<string, boolean>;
  hydrated: boolean;
  hydrate: () => void;
  setDifficulty: (
    hash: string,
    difficulty: BookReadingDifficulty,
    lemmaProfile?: BookLemmaProfile,
  ) => void;
  enqueueBooks: (books: Book[], appService: AppService | null) => void;
  reanalyzeBook: (
    book: Book,
    appService: AppService | null,
  ) => Promise<BookReadingDifficulty | null>;
}

const pendingQueue: Book[] = [];
const queuedOrActive = new Set<string>();
const failedHashes = new Set<string>();
let isProcessing = false;
let activeAppService: AppService | null = null;
let lemmaHydrateStarted = false;

const setAnalyzing = (hash: string, active: boolean) => {
  useReadingDifficultyStore.setState((state) => {
    if (active) {
      return { analyzingHashes: { ...state.analyzingHashes, [hash]: true } };
    }
    if (!state.analyzingHashes[hash]) return state;
    const next = { ...state.analyzingHashes };
    delete next[hash];
    return { analyzingHashes: next };
  });
};

const processQueue = async () => {
  if (isProcessing) return;
  isProcessing = true;
  try {
    const freqMap = await loadFrequencyMap();

    while (pendingQueue.length > 0) {
      const book = pendingQueue.shift()!;
      const appService = activeAppService;
      if (!appService) {
        queuedOrActive.delete(book.hash);
        continue;
      }

      const existing = useReadingDifficultyStore.getState().byHash[book.hash];
      if (existing && existing.version === READING_DIFFICULTY_VERSION) {
        queuedOrActive.delete(book.hash);
        continue;
      }

      setAnalyzing(book.hash, true);
      try {
        const { chunks, bookWordCount } = await extractBookAnalysisData(appService, book);
        const { difficulty, lemmaProfile } = analyzeTextDifficultyFull(chunks, freqMap);
        const enrichedDifficulty: BookReadingDifficulty = {
          ...difficulty,
          bookWordCount: bookWordCount > 0 ? bookWordCount : difficulty.totalWords,
        };
        useReadingDifficultyStore
          .getState()
          .setDifficulty(book.hash, enrichedDifficulty, lemmaProfile);
      } catch (err) {
        failedHashes.add(book.hash);
        console.warn('[readingDifficulty] failed to analyze book', book.hash, err);
      } finally {
        setAnalyzing(book.hash, false);
        queuedOrActive.delete(book.hash);
      }

      await waitIdle(IDLE_DELAY_MS);
    }
  } catch (err) {
    console.warn('[readingDifficulty] failed to load frequency map', err);
    queuedOrActive.clear();
    pendingQueue.length = 0;
  } finally {
    isProcessing = false;
  }
};

export const useReadingDifficultyStore = create<ReadingDifficultyState>((set, get) => ({
  byHash: {},
  lemmaProfilesByHash: {},
  analyzingHashes: {},
  hydrated: false,

  hydrate: () => {
    if (!get().hydrated) {
      set({ byHash: loadPersistedMap(), hydrated: true });
    }
    if (!lemmaHydrateStarted && typeof window !== 'undefined') {
      lemmaHydrateStarted = true;
      void loadAllLemmaProfiles().then((profiles) => {
        if (Object.keys(profiles).length === 0) return;
        set((state) => ({
          lemmaProfilesByHash: { ...profiles, ...state.lemmaProfilesByHash },
        }));
      });
    }
  },

  setDifficulty: (hash, difficulty, lemmaProfile) => {
    set((state) => {
      const next = { ...state.byHash, [hash]: difficulty };
      savePersistedMap(next);
      return {
        byHash: next,
        ...(lemmaProfile
          ? { lemmaProfilesByHash: { ...state.lemmaProfilesByHash, [hash]: lemmaProfile } }
          : {}),
      };
    });
    if (lemmaProfile && lemmaProfile.length > 0) {
      void putLemmaProfile(hash, lemmaProfile);
    }
  },

  enqueueBooks: (books, appService) => {
    if (!appService || typeof window === 'undefined') return;
    if (!get().hydrated) {
      get().hydrate();
    }
    activeAppService = appService;
    const { byHash } = get();

    let added = false;
    for (const book of books) {
      if (!canAnalyzeBookDifficulty(book)) continue;
      if (failedHashes.has(book.hash)) continue;
      if (queuedOrActive.has(book.hash)) continue;
      const existing = byHash[book.hash];
      if (existing && existing.version === READING_DIFFICULTY_VERSION) continue;

      queuedOrActive.add(book.hash);
      pendingQueue.push(book);
      added = true;
    }

    if (added && !isProcessing) {
      void processQueue();
    }
  },

  reanalyzeBook: async (book, appService) => {
    if (!appService || !canAnalyzeBookDifficulty(book)) return null;
    failedHashes.delete(book.hash);
    setAnalyzing(book.hash, true);
    try {
      const [freqMap, { chunks, bookWordCount }] = await Promise.all([
        loadFrequencyMap(),
        extractBookAnalysisData(appService, book),
      ]);
      const { difficulty, lemmaProfile } = analyzeTextDifficultyFull(chunks, freqMap);
      const enrichedDifficulty: BookReadingDifficulty = {
        ...difficulty,
        bookWordCount: bookWordCount > 0 ? bookWordCount : difficulty.totalWords,
      };
      get().setDifficulty(book.hash, enrichedDifficulty, lemmaProfile);
      return enrichedDifficulty;
    } catch (err) {
      console.warn('[readingDifficulty] reanalyzeBook failed', book.hash, err);
      return null;
    } finally {
      setAnalyzing(book.hash, false);
    }
  },
}));
