import { getLemmaCandidates, stripPossessive } from '@/wordflow/lemmatizer';
import { resolveTermStatus } from '@/wordflow/store';
import { WF_STATUS, type WordFlowStatus } from '@/wordflow/types';
import type { BookLemmaProfile } from './lemmaDb';
import {
  READING_DIFFICULTY_VERSION,
  getDifficultyTier,
  type BookReadingDifficulty,
  type HardWordSample,
  type PersonalCoverageStats,
} from './types';

const FREQUENCY_ASSET_URL = '/assets/en-freq-30k.txt';
const MAX_RANK = 30000;
const OOV_RANK = MAX_RANK + 1;
const MIN_ENGLISH_WORDS = 120;
const MIN_ENGLISH_CHAR_RATIO = 0.3;
const HARD_WORD_MIN_RANK = 5000;
const MAX_HARD_WORDS = 12;

const ENGLISH_TOKEN_RE = /\b[A-Za-z][A-Za-z'’-]{0,31}\b/g;
const NON_LATIN_LETTER_RE = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af\u0400-\u04ff\u0600-\u06ff]/g;

let cachedFrequencyMapPromise: Promise<Map<string, number>> | null = null;

export const parseFrequencyList = (rawText: string): Map<string, number> => {
  const map = new Map<string, number>();
  const lines = rawText.split(/\r?\n/);
  let rank = 0;
  for (const line of lines) {
    const word = line.trim().toLowerCase();
    if (!word || map.has(word)) continue;
    rank += 1;
    map.set(word, rank);
  }
  return map;
};

export const loadFrequencyMap = async (): Promise<Map<string, number>> => {
  if (!cachedFrequencyMapPromise) {
    cachedFrequencyMapPromise = fetch(FREQUENCY_ASSET_URL)
      .then((res) => {
        if (!res.ok) throw new Error(`Failed to load frequency list: HTTP ${res.status}`);
        return res.text();
      })
      .then(parseFrequencyList)
      .catch((err) => {
        cachedFrequencyMapPromise = null;
        throw err;
      });
  }
  return cachedFrequencyMapPromise;
};

const resolveBestRank = (
  word: string,
  freqMap: Map<string, number>,
  rankCache: Map<string, { lemma: string; rank: number }>,
): { lemma: string; rank: number } => {
  const cached = rankCache.get(word);
  if (cached) return cached;

  const stripped = stripPossessive(word);
  let bestLemma = stripped;
  let bestRank = freqMap.get(stripped) ?? freqMap.get(word) ?? OOV_RANK;

  const candidates = getLemmaCandidates(stripped);
  for (const candidate of candidates) {
    const candRank = freqMap.get(candidate.lemma);
    if (candRank !== undefined && candRank < bestRank) {
      bestRank = candRank;
      bestLemma = candidate.lemma;
    }
  }

  // Handle hyphenated compounds like "well-known" by taking the harder part if whole word is OOV
  if (bestRank === OOV_RANK && stripped.includes('-')) {
    const parts = stripped.split('-').filter((p) => p.length >= 2);
    if (parts.length >= 2) {
      let maxPartRank = 0;
      let allKnown = true;
      for (const part of parts) {
        const partRank = freqMap.get(part) ?? OOV_RANK;
        if (partRank === OOV_RANK) {
          allKnown = false;
          break;
        }
        if (partRank > maxPartRank) maxPartRank = partRank;
      }
      if (allKnown && maxPartRank > 0) {
        bestRank = maxPartRank;
      }
    }
  }

  const result = { lemma: bestLemma, rank: bestRank };
  if (rankCache.size < 20000) {
    rankCache.set(word, result);
  }
  return result;
};

const isSentenceStart = (text: string, index: number): boolean => {
  let i = index - 1;
  while (i >= 0 && /[\s"'“”‘’([{\-—]/.test(text[i]!)) {
    i -= 1;
  }
  if (i < 0) return true;
  return /[.!?。！？\n\r]/.test(text[i]!);
};

const roundVocabSize = (rank: number): number => {
  if (rank <= 500) return 500;
  return Math.round(rank / 100) * 100;
};

export const analyzeTextDifficultyFull = (
  texts: string[],
  freqMap: Map<string, number>,
): { difficulty: BookReadingDifficulty; lemmaProfile: BookLemmaProfile } => {
  const now = Date.now();
  let englishCharCount = 0;
  let nonLatinCharCount = 0;

  // Track raw lowercased token counts and mid-sentence capitalization stats
  const tokenStats = new Map<
    string,
    { total: number; midSentence: number; midCapitalized: number }
  >();

  for (const chunk of texts) {
    if (!chunk) continue;
    const nonLatinMatches = chunk.match(NON_LATIN_LETTER_RE);
    if (nonLatinMatches) nonLatinCharCount += nonLatinMatches.length;

    ENGLISH_TOKEN_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = ENGLISH_TOKEN_RE.exec(chunk)) !== null) {
      const raw = match[0].replace(/’/g, "'");
      const cleaned = raw.replace(/^['-]+|['-]+$/g, '');
      if (!cleaned) continue;

      const lower = cleaned.toLowerCase();
      if (lower.length === 1 && lower !== 'a' && lower !== 'i') continue;
      if (!/^[a-z]+(?:'[a-z]+)?(?:-[a-z]+)*$/.test(lower)) continue;

      englishCharCount += lower.length;

      let stat = tokenStats.get(lower);
      if (!stat) {
        stat = { total: 0, midSentence: 0, midCapitalized: 0 };
        tokenStats.set(lower, stat);
      }
      stat.total += 1;

      if (!isSentenceStart(chunk, match.index)) {
        stat.midSentence += 1;
        const firstChar = cleaned[0]!;
        if (firstChar >= 'A' && firstChar <= 'Z') {
          stat.midCapitalized += 1;
        }
      }
    }
  }

  const totalLetters = englishCharCount + nonLatinCharCount;
  if (totalLetters === 0 || englishCharCount / totalLetters < MIN_ENGLISH_CHAR_RATIO) {
    return {
      difficulty: {
        version: READING_DIFFICULTY_VERSION,
        status: 'non-english',
        vocabSize95: 0,
        vocabSize98: 0,
        tier: 'A2',
        totalWords: 0,
        uniqueLemmas: 0,
        buckets: [0, 0, 0, 0, 0],
        analyzedAt: now,
      },
      lemmaProfile: [],
    };
  }

  const rankCache = new Map<string, { lemma: string; rank: number }>();
  const rankCounts = new Map<number, number>();
  const lemmaCounts = new Map<string, { count: number; rank: number }>();
  let totalWords = 0;

  for (const [word, stat] of tokenStats.entries()) {
    const { lemma, rank } = resolveBestRank(word, freqMap, rankCache);

    // Filter likely proper nouns (character/place names) that are rare in general English
    // so fantasy/fiction names do not artificially inflate reading difficulty.
    const isLikelyProperNoun =
      rank > 4000 && stat.midSentence >= 2 && stat.midCapitalized / stat.midSentence >= 0.85;

    if (isLikelyProperNoun) continue;

    totalWords += stat.total;
    rankCounts.set(rank, (rankCounts.get(rank) ?? 0) + stat.total);

    const existingLemma = lemmaCounts.get(lemma);
    if (existingLemma) {
      existingLemma.count += stat.total;
      if (rank < existingLemma.rank) existingLemma.rank = rank;
    } else {
      lemmaCounts.set(lemma, { count: stat.total, rank });
    }
  }

  if (totalWords < MIN_ENGLISH_WORDS) {
    return {
      difficulty: {
        version: READING_DIFFICULTY_VERSION,
        status: 'insufficient',
        vocabSize95: 0,
        vocabSize98: 0,
        tier: 'A2',
        totalWords,
        uniqueLemmas: lemmaCounts.size,
        buckets: [0, 0, 0, 0, 0],
        analyzedAt: now,
      },
      lemmaProfile: [],
    };
  }

  const sortedRanks = [...rankCounts.entries()].sort((a, b) => a[0] - b[0]);
  const target95 = totalWords * 0.95;
  const target98 = totalWords * 0.98;
  let cumulative = 0;
  let raw95 = OOV_RANK;
  let raw98 = OOV_RANK;

  let b0 = 0; // <= 3,000
  let b1 = 0; // 3,001 - 5,000
  let b2 = 0; // 5,001 - 8,000
  let b3 = 0; // 8,001 - 12,000
  let b4 = 0; // > 12,000

  for (const [rank, count] of sortedRanks) {
    cumulative += count;
    if (raw95 === OOV_RANK && cumulative >= target95) {
      raw95 = rank;
    }
    if (raw98 === OOV_RANK && cumulative >= target98) {
      raw98 = rank;
    }

    if (rank <= 3000) b0 += count;
    else if (rank <= 5000) b1 += count;
    else if (rank <= 8000) b2 += count;
    else if (rank <= 12000) b3 += count;
    else b4 += count;
  }

  const vocabSize95 = roundVocabSize(Math.min(raw95, 25000));
  const vocabSize98 = roundVocabSize(Math.min(raw98, 30000));
  const toPct = (n: number) => Math.round((n / totalWords) * 1000) / 10;

  // Representative harder words (rank > 5000, pure letters, length >= 4) sorted by frequency in book
  const topHardWords: HardWordSample[] = [...lemmaCounts.entries()]
    .filter(
      ([word, info]) => info.rank > HARD_WORD_MIN_RANK && word.length >= 4 && /^[a-z]+$/.test(word),
    )
    .sort((a, b) => b[1].count - a[1].count || b[1].rank - a[1].rank)
    .slice(0, MAX_HARD_WORDS)
    .map(([word, info]) => ({ word, count: info.count, rank: info.rank }));

  // Full deduplicated lemma frequency profile stored in IndexedDB for accurate WordFlow coverage
  const lemmaProfile: BookLemmaProfile = [...lemmaCounts.entries()]
    .sort((a, b) => b[1].count - a[1].count)
    .map(([word, info]) => [word, info.count]);

  return {
    difficulty: {
      version: READING_DIFFICULTY_VERSION,
      status: 'ok',
      vocabSize95,
      vocabSize98,
      tier: getDifficultyTier(vocabSize95),
      totalWords,
      uniqueLemmas: lemmaCounts.size,
      buckets: [toPct(b0), toPct(b1), toPct(b2), toPct(b3), toPct(b4)],
      topHardWords,
      analyzedAt: now,
    },
    lemmaProfile,
  };
};

export const analyzeTextDifficulty = (
  texts: string[],
  freqMap: Map<string, number>,
): BookReadingDifficulty => analyzeTextDifficultyFull(texts, freqMap).difficulty;

export const computePersonalCoverage = (
  lemmaProfile: BookLemmaProfile | null | undefined,
  statusMap: Map<string, WordFlowStatus>,
  lemmaStatusMap: Map<string, WordFlowStatus>,
): PersonalCoverageStats | null => {
  if (!lemmaProfile || lemmaProfile.length === 0) return null;
  if (statusMap.size === 0 && lemmaStatusMap.size === 0) return null;

  let totalTokens = 0;
  let knownTokens = 0;
  let learningTokens = 0;
  let knownLemmas = 0;
  let learningLemmas = 0;
  let unseenLemmas = 0;

  for (const [lemma, count] of lemmaProfile) {
    totalTokens += count;
    const status = resolveTermStatus(lemma, statusMap, lemmaStatusMap, true);
    if (
      status === WF_STATUS.KNOWN ||
      status === WF_STATUS.FAMILIAR ||
      status === WF_STATUS.IGNORED
    ) {
      knownTokens += count;
      knownLemmas += 1;
    } else if (status === WF_STATUS.LEARNING || status === WF_STATUS.RECOGNIZED) {
      learningTokens += count;
      learningLemmas += 1;
    } else {
      unseenLemmas += 1;
    }
  }

  if (totalTokens === 0) return null;
  const knownPct = Math.round((knownTokens / totalTokens) * 1000) / 10;
  const learningPct = Math.round((learningTokens / totalTokens) * 1000) / 10;
  const unseenPct = Math.max(0, Math.round((100 - knownPct - learningPct) * 10) / 10);

  return {
    knownPct,
    learningPct,
    unseenPct,
    knownLemmas,
    learningLemmas,
    unseenLemmas,
    totalLemmas: lemmaProfile.length,
  };
};
