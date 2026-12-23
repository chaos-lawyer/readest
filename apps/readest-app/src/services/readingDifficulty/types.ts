export type ReadingDifficultyTier = 'A2' | 'B1' | 'B2' | 'C1' | 'C2';

export type ReadingDifficultyStatus = 'ok' | 'non-english' | 'insufficient';

export const READING_DIFFICULTY_VERSION = 4;

export interface HardWordSample {
  word: string;
  count: number;
  rank: number;
}

export interface BookReadingDifficulty {
  version: number;
  status: ReadingDifficultyStatus;
  /** Estimated vocabulary size needed to cover 95% of running words */
  vocabSize95: number;
  /** Estimated vocabulary size needed to cover 98% of running words */
  vocabSize98: number;
  tier: ReadingDifficultyTier;
  totalWords: number;
  /** Full-book word count (English words + CJK characters across all sections) */
  bookWordCount?: number;
  uniqueLemmas: number;
  /** Percentage breakdown across [<=3K, 3K-5K, 5K-8K, 8K-12K, 12K+] */
  buckets: [number, number, number, number, number];
  /** Most frequent harder lemmas (rank > 5000) for book preview */
  topHardWords?: HardWordSample[];
  analyzedAt: number;
}

export interface PersonalCoverageStats {
  /** % of all sampled running words marked Familiar/Known/Ignored in WordFlow */
  knownPct: number;
  /** % of all sampled running words marked Learning/Recognized in WordFlow */
  learningPct: number;
  /** % of all sampled running words not yet in WordFlow */
  unseenPct: number;
  /** Count of distinct lemmas marked Familiar/Known/Ignored */
  knownLemmas: number;
  /** Count of distinct lemmas marked Learning/Recognized */
  learningLemmas: number;
  /** Count of distinct lemmas not yet in WordFlow */
  unseenLemmas: number;
  /** Total distinct lemmas analyzed */
  totalLemmas: number;
}

export interface DifficultyTierMeta {
  tier: ReadingDifficultyTier;
  label: string;
  shortLabel: string;
  badgeClassName: string;
  barClassName: string;
}

export const getDifficultyTier = (vocabSize95: number): ReadingDifficultyTier => {
  if (vocabSize95 <= 3000) return 'A2';
  if (vocabSize95 <= 5000) return 'B1';
  if (vocabSize95 <= 8000) return 'B2';
  if (vocabSize95 <= 12000) return 'C1';
  return 'C2';
};

export const formatVocabSize = (vocabSize: number): string => {
  if (vocabSize < 1000) return `${Math.max(100, Math.round(vocabSize / 100) * 100)}`;
  const k = vocabSize / 1000;
  return k >= 10 ? `${Math.round(k)}K` : `${k.toFixed(1).replace(/\.0$/, '')}K`;
};

export const formatBookWordCount = (wordCount: number): string => {
  if (!Number.isFinite(wordCount) || wordCount <= 0) return '';
  if (wordCount < 1000) return `${Math.round(wordCount)}字`;
  if (wordCount < 10000) {
    return `${(wordCount / 1000).toFixed(1).replace(/\.0$/, '')}千字`;
  }
  const wan = wordCount / 10000;
  return wan >= 100 ? `${Math.round(wan)}万字` : `${wan.toFixed(1).replace(/\.0$/, '')}万字`;
};

const TIER_META: Record<ReadingDifficultyTier, DifficultyTierMeta> = {
  A2: {
    tier: 'A2',
    label: '入门',
    shortLabel: 'A2',
    badgeClassName:
      'not-eink:bg-emerald-500/15 not-eink:text-emerald-700 dark:not-eink:text-emerald-300 not-eink:border-emerald-500/30',
    barClassName: 'bg-emerald-500 eink:bg-base-content',
  },
  B1: {
    tier: 'B1',
    label: '轻松',
    shortLabel: 'B1',
    badgeClassName:
      'not-eink:bg-teal-500/15 not-eink:text-teal-700 dark:not-eink:text-teal-300 not-eink:border-teal-500/30',
    barClassName: 'bg-teal-500 eink:bg-base-content',
  },
  B2: {
    tier: 'B2',
    label: '适中',
    shortLabel: 'B2',
    badgeClassName:
      'not-eink:bg-sky-500/15 not-eink:text-sky-700 dark:not-eink:text-sky-300 not-eink:border-sky-500/30',
    barClassName: 'bg-sky-500 eink:bg-base-content',
  },
  C1: {
    tier: 'C1',
    label: '进阶',
    shortLabel: 'C1',
    badgeClassName:
      'not-eink:bg-amber-500/15 not-eink:text-amber-700 dark:not-eink:text-amber-300 not-eink:border-amber-500/30',
    barClassName: 'bg-amber-500 eink:bg-base-content',
  },
  C2: {
    tier: 'C2',
    label: '挑战',
    shortLabel: 'C2',
    badgeClassName:
      'not-eink:bg-rose-500/15 not-eink:text-rose-700 dark:not-eink:text-rose-300 not-eink:border-rose-500/30',
    barClassName: 'bg-rose-500 eink:bg-base-content',
  },
};

export const getDifficultyTierMeta = (tier: ReadingDifficultyTier): DifficultyTierMeta =>
  TIER_META[tier];
