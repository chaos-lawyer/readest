import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  analyzeTextDifficulty,
  analyzeTextDifficultyFull,
  computePersonalCoverage,
  formatVocabSize,
  getDifficultyTier,
  parseFrequencyList,
  useReadingDifficultyStore,
} from '@/services/readingDifficulty';
import { createBookSorter } from '@/app/library/utils/libraryUtils';
import { LibrarySortByType } from '@/types/settings';
import type { Book } from '@/types/book';
import { WF_STATUS, type WordFlowStatus } from '@/wordflow/types';

const FREQ_FILE_PATH = resolve(process.cwd(), 'public/assets/en-freq-30k.txt');
const freqMap = parseFrequencyList(readFileSync(FREQ_FILE_PATH, 'utf-8'));

describe('readingDifficulty', () => {
  it('loads the bundled 30K offline English frequency list', () => {
    expect(freqMap.size).toBe(30000);
    expect(freqMap.get('the')).toBeLessThan(10);
    expect(freqMap.get('book')).toBeLessThan(500);
  });

  it('classifies simple everyday English as A2 (<= 3K)', () => {
    const simplePassage = Array.from(
      { length: 20 },
      () =>
        'The boy walked to school with his friend every morning. They talked about their favorite games, books, and food while the sun was shining in the blue sky.',
    );
    const result = analyzeTextDifficulty(simplePassage, freqMap);
    expect(result.status).toBe('ok');
    expect(result.tier).toBe('A2');
    expect(result.vocabSize95).toBeLessThanOrEqual(3000);
    expect(result.totalWords).toBeGreaterThan(200);
  });

  it('classifies dense academic/literary vocabulary as higher difficulty', () => {
    const hardPassage = Array.from(
      { length: 18 },
      () =>
        'The perspicacious philosopher scrutinized the ephemeral Hegelian dichotomy, elucidating how recalcitrant epistemological paradigms obfuscate ontological verisimilitude and engender pervasive solipsism among pedantic interlocutors.',
    );
    const result = analyzeTextDifficulty(hardPassage, freqMap);
    expect(result.status).toBe('ok');
    expect(['C1', 'C2']).toContain(result.tier);
    expect(result.vocabSize95).toBeGreaterThan(8000);
  });

  it('filters mid-sentence capitalized proper nouns so fantasy names do not inflate difficulty', () => {
    const fantasyPassage = Array.from(
      { length: 20 },
      () =>
        'Every morning, young Kaelith met Vaelor near the old bridge in Thalindor. They walked home with Kaelith and Vaelor before dark and talked with friends in Thalindor.',
    );
    const result = analyzeTextDifficulty(fantasyPassage, freqMap);
    expect(result.status).toBe('ok');
    expect(result.tier).toBe('A2');
    expect(result.vocabSize95).toBeLessThanOrEqual(3000);
  });

  it('returns non-english status for Chinese text', () => {
    const chineseText = [
      '这是一本中文小说。主人公清晨走在安静的街道上，看着远处的群山与朝霞，思绪万千。'.repeat(20),
    ];
    const result = analyzeTextDifficulty(chineseText, freqMap);
    expect(result.status).toBe('non-english');
  });

  it('returns insufficient status for very short English text', () => {
    const result = analyzeTextDifficulty(['Hello world, this is too short.'], freqMap);
    expect(result.status).toBe('insufficient');
  });

  it('formats vocabulary sizes and maps tiers at boundaries', () => {
    expect(formatVocabSize(2800)).toBe('2.8K');
    expect(formatVocabSize(5000)).toBe('5K');
    expect(formatVocabSize(12400)).toBe('12K');
    expect(getDifficultyTier(3000)).toBe('A2');
    expect(getDifficultyTier(5000)).toBe('B1');
    expect(getDifficultyTier(8000)).toBe('B2');
    expect(getDifficultyTier(12000)).toBe('C1');
    expect(getDifficultyTier(12100)).toBe('C2');
  });

  it('extracts representative topHardWords and full lemmaProfile for harder passages', () => {
    const hardPassage = Array.from(
      { length: 18 },
      () =>
        'The perspicacious philosopher scrutinized the ephemeral Hegelian dichotomy, elucidating how recalcitrant epistemological paradigms obfuscate ontological verisimilitude.',
    );
    const { difficulty: result, lemmaProfile } = analyzeTextDifficultyFull(hardPassage, freqMap);
    expect(result.status).toBe('ok');
    expect(result.topHardWords && result.topHardWords.length).toBeGreaterThan(0);
    expect(result.topHardWords?.every((w) => w.rank > 5000)).toBe(true);
    expect(lemmaProfile.length).toBe(result.uniqueLemmas);
  });

  it('computes personal WordFlow coverage across full lemmaProfile and status maps', () => {
    const passage = Array.from(
      { length: 20 },
      () => 'The boy walked to school with his friend every morning and talked about books.',
    );
    const { difficulty, lemmaProfile } = analyzeTextDifficultyFull(passage, freqMap);
    const statusMap = new Map<string, WordFlowStatus>([
      ['the', WF_STATUS.KNOWN],
      ['boy', WF_STATUS.KNOWN],
      ['walk', WF_STATUS.FAMILIAR],
      ['to', WF_STATUS.KNOWN],
      ['school', WF_STATUS.LEARNING],
      ['friend', WF_STATUS.RECOGNIZED],
    ]);
    const lemmaStatusMap = new Map<string, WordFlowStatus>(statusMap);
    const coverage = computePersonalCoverage(lemmaProfile, statusMap, lemmaStatusMap);
    expect(coverage).not.toBeNull();
    expect(coverage!.knownPct).toBeGreaterThan(20);
    expect(coverage!.learningPct).toBeGreaterThan(5);
    expect(coverage!.knownLemmas + coverage!.learningLemmas + coverage!.unseenLemmas).toBe(
      difficulty.uniqueLemmas,
    );
    expect(coverage!.knownPct + coverage!.learningPct + coverage!.unseenPct).toBeCloseTo(100, 0);
  });

  it('sorts books by reading difficulty ascending and descending with unanalyzed books last', () => {
    const makeBook = (hash: string, title: string): Book => ({
      hash,
      format: 'EPUB',
      title,
      author: 'Author',
      createdAt: 1,
      updatedAt: 1,
    });
    const easy = makeBook('easy-hash', 'Easy');
    const medium = makeBook('med-hash', 'Medium');
    const hard = makeBook('hard-hash', 'Hard');
    const unanalyzed = makeBook('none-hash', 'Unanalyzed');

    const store = useReadingDifficultyStore.getState();
    store.setDifficulty(easy.hash, {
      version: 2,
      status: 'ok',
      vocabSize95: 2500,
      vocabSize98: 4000,
      tier: 'A2',
      totalWords: 1000,
      uniqueLemmas: 300,
      buckets: [96, 2, 1, 1, 0],
      analyzedAt: 1,
    });
    store.setDifficulty(medium.hash, {
      version: 2,
      status: 'ok',
      vocabSize95: 6200,
      vocabSize98: 9800,
      tier: 'B2',
      totalWords: 1000,
      uniqueLemmas: 500,
      buckets: [85, 8, 5, 1, 1],
      analyzedAt: 1,
    });
    store.setDifficulty(hard.hash, {
      version: 2,
      status: 'ok',
      vocabSize95: 13500,
      vocabSize98: 19000,
      tier: 'C2',
      totalWords: 1000,
      uniqueLemmas: 700,
      buckets: [75, 8, 6, 5, 6],
      analyzedAt: 1,
    });

    const asc = [hard, unanalyzed, easy, medium].sort(
      createBookSorter(LibrarySortByType.Difficulty, 'en', 'none', true),
    );
    expect(asc.map((b) => b.hash)).toEqual(['easy-hash', 'med-hash', 'hard-hash', 'none-hash']);

    const desc = [easy, unanalyzed, hard, medium].sort(
      createBookSorter(LibrarySortByType.Difficulty, 'en', 'none', false),
    );
    expect(desc.map((b) => b.hash)).toEqual(['hard-hash', 'med-hash', 'easy-hash', 'none-hash']);
  });
});
