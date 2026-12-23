import clsx from 'clsx';
import React, { useEffect, useMemo } from 'react';
import { MdRefresh } from 'react-icons/md';
import type { Book } from '@/types/book';
import { useEnv } from '@/context/EnvContext';
import {
  canAnalyzeBookDifficulty,
  computePersonalCoverage,
  formatBookWordCount,
  formatVocabSize,
  getDifficultyTierMeta,
  useReadingDifficultyStore,
} from '@/services/readingDifficulty';
import { useWordFlowStore } from '@/wordflow/store';

interface BookDifficultySectionProps {
  book: Book;
}

const BUCKET_LABELS = ['≤3K', '3K–5K', '5K–8K', '8K–12K', '12K+'] as const;
const BUCKET_BAR_CLASSES = [
  'bg-emerald-500 eink:bg-base-content',
  'bg-teal-500 eink:bg-base-content/85',
  'bg-sky-500 eink:bg-base-content/70',
  'bg-amber-500 eink:bg-base-content/55',
  'bg-rose-500 eink:bg-base-content/40',
] as const;

const BookDifficultySection: React.FC<BookDifficultySectionProps> = ({ book }) => {
  const { appService } = useEnv();
  const difficulty = useReadingDifficultyStore((state) => state.byHash[book.hash]);
  const lemmaProfile = useReadingDifficultyStore((state) => state.lemmaProfilesByHash[book.hash]);
  const isAnalyzing = useReadingDifficultyStore((state) => !!state.analyzingHashes[book.hash]);
  const wfInitialized = useWordFlowStore((state) => state.initialized);
  const wfStatusMap = useWordFlowStore((state) => state.statusMap);
  const wfLemmaStatusMap = useWordFlowStore((state) => state.lemmaStatusMap);
  const wfEntriesVersion = useWordFlowStore((state) => state.entriesVersion);

  const canAnalyze = canAnalyzeBookDifficulty(book);

  useEffect(() => {
    if (!wfInitialized) {
      void useWordFlowStore.getState().init();
    }
  }, [wfInitialized]);

  const personalCoverage = useMemo(
    () =>
      difficulty?.status === 'ok'
        ? computePersonalCoverage(lemmaProfile, wfStatusMap, wfLemmaStatusMap)
        : null,
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [difficulty, lemmaProfile, wfStatusMap, wfLemmaStatusMap, wfEntriesVersion],
  );

  if (!canAnalyze && !difficulty) return null;
  if (difficulty?.status === 'non-english') return null;

  const validDifficulty = difficulty?.status === 'ok' ? difficulty : null;
  const tierMeta = validDifficulty ? getDifficultyTierMeta(validDifficulty.tier) : null;

  const handleReanalyze = () => {
    if (!appService || isAnalyzing) return;
    void useReadingDifficultyStore.getState().reanalyzeBook(book, appService);
  };

  return (
    <div className='metadata-difficulty px-4 py-3'>
      <div className='mb-2 flex items-center justify-between'>
        <span className='text-neutral-content/85 text-base font-semibold'>阅读难度</span>
        {canAnalyze && appService && (
          <button
            type='button'
            disabled={isAnalyzing}
            onClick={handleReanalyze}
            className='btn btn-ghost btn-xs text-neutral-content/70 gap-1'
            title='重新分析阅读难度'
          >
            <MdRefresh className={clsx('h-3.5 w-3.5', isAnalyzing && 'animate-spin')} />
            <span>{isAnalyzing ? '分析中…' : validDifficulty ? '重新分析' : '开始分析'}</span>
          </button>
        )}
      </div>

      {!validDifficulty ? (
        <p className='text-neutral-content/60 text-xs'>
          {isAnalyzing
            ? '正在抽样分析本书词汇难度…'
            : difficulty?.status === 'insufficient'
              ? '英文正文词数不足，暂无法评估词汇量难度。'
              : '尚未分析，点击右上角「开始分析」计算词汇量门槛。'}
        </p>
      ) : (
        <div className='space-y-3'>
          {/* Summary KPI row */}
          <div className='grid grid-cols-2 gap-2 sm:grid-cols-4'>
            <div className='eink-bordered bg-base-200/60 rounded-lg p-2.5'>
              <div className='text-neutral-content/60 text-[11px]'>难度分级</div>
              <div className='mt-1 flex items-center gap-1.5'>
                {tierMeta && (
                  <span
                    className={clsx(
                      'eink-bordered inline-flex items-center rounded-sm border px-1.5 py-0.5 text-xs font-semibold',
                      tierMeta.badgeClassName,
                    )}
                  >
                    {tierMeta.tier} · {tierMeta.label}
                  </span>
                )}
              </div>
            </div>
            <div className='eink-bordered bg-base-200/60 rounded-lg p-2.5'>
              <div className='text-neutral-content/60 text-[11px]'>全书字数</div>
              <div className='mt-1 text-sm font-semibold tabular-nums'>
                {formatBookWordCount(validDifficulty.bookWordCount || validDifficulty.totalWords) ||
                  '—'}
              </div>
            </div>
            <div className='eink-bordered bg-base-200/60 rounded-lg p-2.5'>
              <div className='text-neutral-content/60 text-[11px]'>95% 覆盖词汇量</div>
              <div className='mt-1 text-sm font-semibold tabular-nums'>
                {formatVocabSize(validDifficulty.vocabSize95)} 词
              </div>
            </div>
            <div className='eink-bordered bg-base-200/60 rounded-lg p-2.5'>
              <div className='text-neutral-content/60 text-[11px]'>98% 覆盖词汇量</div>
              <div className='mt-1 text-sm font-semibold tabular-nums'>
                {formatVocabSize(validDifficulty.vocabSize98)} 词
              </div>
            </div>
          </div>

          {/* Vocabulary frequency bucket distribution */}
          <div className='space-y-1.5'>
            <div className='flex items-center justify-between text-xs'>
              <span className='font-medium'>词频区间分布</span>
              <span className='text-neutral-content/60 tabular-nums'>
                采样 {validDifficulty.totalWords.toLocaleString()} 词 ·{' '}
                {validDifficulty.uniqueLemmas.toLocaleString()} 独立词元
              </span>
            </div>
            <div className='bg-base-300 flex h-2.5 w-full overflow-hidden rounded-full'>
              {validDifficulty.buckets.map((pct, idx) =>
                pct > 0 ? (
                  <div
                    key={BUCKET_LABELS[idx]}
                    style={{ width: `${pct}%` }}
                    className={BUCKET_BAR_CLASSES[idx]}
                    title={`${BUCKET_LABELS[idx]}: ${pct}%`}
                  />
                ) : null,
              )}
            </div>
            <div className='flex flex-wrap gap-x-3 gap-y-1 text-[11px] tabular-nums'>
              {validDifficulty.buckets.map((pct, idx) => (
                <div key={BUCKET_LABELS[idx]} className='flex items-center gap-1'>
                  <span
                    className={clsx('inline-block h-2 w-2 rounded-full', BUCKET_BAR_CLASSES[idx])}
                  />
                  <span className='text-neutral-content/75'>{BUCKET_LABELS[idx]}</span>
                  <span className='font-medium'>{pct}%</span>
                </div>
              ))}
            </div>
          </div>

          {/* WordFlow personal vocabulary coverage */}
          {personalCoverage && (
            <div className='eink-bordered bg-base-200/50 space-y-1.5 rounded-lg p-2.5'>
              <div className='flex items-center justify-between text-xs'>
                <span className='font-medium'>WordFlow 全量词库匹配</span>
                <span className='text-neutral-content/70 tabular-nums'>
                  熟词覆盖{' '}
                  <strong className='text-base-content'>{personalCoverage.knownPct}%</strong>
                  {' · '}
                  {personalCoverage.knownPct >= 98
                    ? '流畅泛读'
                    : personalCoverage.knownPct >= 95
                      ? '适合学习阅读'
                      : '生词偏多'}
                </span>
              </div>
              <div className='bg-base-300 flex h-2 w-full overflow-hidden rounded-full'>
                {personalCoverage.knownPct > 0 && (
                  <div
                    style={{ width: `${personalCoverage.knownPct}%` }}
                    className='bg-emerald-500 eink:bg-base-content'
                    title={`熟词/已知: ${personalCoverage.knownPct}%`}
                  />
                )}
                {personalCoverage.learningPct > 0 && (
                  <div
                    style={{ width: `${personalCoverage.learningPct}%` }}
                    className='bg-amber-500 eink:bg-base-content/50'
                    title={`学习中: ${personalCoverage.learningPct}%`}
                  />
                )}
              </div>
              <div className='text-neutral-content/70 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] tabular-nums'>
                <span>
                  熟词 {personalCoverage.knownPct}% ({personalCoverage.knownLemmas.toLocaleString()}{' '}
                  词元)
                </span>
                <span>
                  学习中 {personalCoverage.learningPct}% (
                  {personalCoverage.learningLemmas.toLocaleString()} 词元)
                </span>
                <span>
                  未收录 {personalCoverage.unseenPct}% (
                  {personalCoverage.unseenLemmas.toLocaleString()} 词元)
                </span>
              </div>
            </div>
          )}

          {/* Top harder words preview */}
          {validDifficulty.topHardWords && validDifficulty.topHardWords.length > 0 && (
            <div className='space-y-1.5'>
              <div className='text-xs font-medium'>高频进阶词汇预览（5K+）</div>
              <div className='flex flex-wrap gap-1.5'>
                {validDifficulty.topHardWords.map((item) => (
                  <span
                    key={item.word}
                    title={`词频排名 #${item.rank > 30000 ? '30000+' : item.rank} · 采样出现 ${item.count} 次`}
                    className='eink-bordered border-base-content/15 bg-base-200/60 inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-xs'
                  >
                    <span className='font-medium'>{item.word}</span>
                    <span className='text-neutral-content/60 text-[10px] tabular-nums'>
                      ×{item.count}
                    </span>
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default BookDifficultySection;
