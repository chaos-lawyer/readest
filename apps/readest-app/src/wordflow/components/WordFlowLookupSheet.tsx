'use client';

import { Check, Loader2, Pencil, Pin, RotateCw, Square, Volume2, X } from 'lucide-react';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import './WordFlowLookupSheet.css';
import { WordFlowSenseEditor } from './WordFlowSenseEditor';
import { useEnv } from '@/context/EnvContext';
import { useReaderStore } from '@/store/readerStore';
import { useSettingsStore } from '@/store/settingsStore';
import { useThemeStore } from '@/store/themeStore';
import { setSystemUIVisibility } from '@/utils/bridge';
import { eventDispatcher } from '@/utils/event';
import {
  detectSentenceCollocations,
  lookupDictionary,
  normalizeDefinitionItems,
  type CollocationSuggestion,
} from '../dictionary';
import { cancelHoverLookupClose, scheduleHoverLookupClose } from '../highlighter';
import {
  backfillEntryDictionary,
  findMatchingEntry,
  getContextsForEntry,
  getEntryByTerm,
  updateEntryAnkiSenses,
} from '../storage';
import { useWordFlowStore } from '../store';
import { allocationToEntrySenses, type AnkiAllocation } from '../syncServer';
import {
  getReadestTtsPrefs,
  playReadestExampleTts,
  stopReadestExampleTts,
  type ReadestTtsState,
} from '../ttsPlayer';
import {
  DEFAULT_WORDFLOW_COLORS,
  WF_STATUS,
  WF_STATUS_LABELS,
  type DictionaryLookupResult,
  type EntryMatchResult,
  type WordFlowAnkiSense,
  type WordFlowColors,
  type WordFlowContext,
  type WordFlowEntry,
  type WordFlowStatus,
} from '../types';

const STATUS_BUTTONS: Array<{
  status: WordFlowStatus;
  keyHint: string;
  colorKey?: keyof WordFlowColors;
}> = [
  { status: WF_STATUS.LEARNING, keyHint: '1', colorKey: 'learning' },
  { status: WF_STATUS.RECOGNIZED, keyHint: '2', colorKey: 'recognized' },
  { status: WF_STATUS.FAMILIAR, keyHint: '3', colorKey: 'familiar' },
  { status: WF_STATUS.KNOWN, keyHint: '4', colorKey: 'known' },
  { status: WF_STATUS.IGNORED, keyHint: 'Space' },
];

function parseRgbFromCss(color: string | undefined): { r: number; g: number; b: number } | null {
  const m = String(color || '').match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
  if (!m) return null;
  return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]) };
}

function buildStatusButtonStyle(
  colorKey: keyof WordFlowColors | undefined,
  colors: WordFlowColors | undefined,
): React.CSSProperties | undefined {
  if (!colorKey) return undefined;
  const raw = colors?.[colorKey];
  if (!raw || raw === DEFAULT_WORDFLOW_COLORS[colorKey]) return undefined;
  const rgb = parseRgbFromCss(raw);
  if (!rgb) return undefined;
  return {
    '--wf-lv-solid': `rgb(${rgb.r}, ${rgb.g}, ${rgb.b})`,
    '--wf-lv-bg': `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, 0.16)`,
    '--wf-lv-border': `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, 0.34)`,
  } as React.CSSProperties;
}

function formatSourceLabel(sourceTitle?: string, sourceUrl?: string, maxLen = 32): string {
  let title = String(sourceTitle || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!title && sourceUrl) {
    const rawUrl = String(sourceUrl).trim();
    if (/^https?:\/\//i.test(rawUrl)) {
      try {
        title = new URL(rawUrl).hostname.replace(/^www\./i, '');
      } catch {
        // Ignore malformed URL
      }
    }
  }
  if (!title) return '';
  return title.length > maxLen ? `${title.slice(0, maxLen - 1).trimEnd()}…` : title;
}

function hasEntryDictionaryInfo(entry: WordFlowEntry | null | undefined): boolean {
  if (!entry) return false;
  return Boolean(
    String(entry.translation || '').trim() ||
      normalizeDefinitionItems(entry.definitions).length > 0,
  );
}

export const WordFlowLookupSheet: React.FC = () => {
  const { appService } = useEnv();
  const isDarkMode = useThemeStore((s) => s.isDarkMode);
  const activeLookup = useWordFlowStore((s) => s.activeLookup);
  const settings = useWordFlowStore((s) => s.settings);
  const entriesVersion = useWordFlowStore((s) => s.entriesVersion);
  const isPinned = useWordFlowStore((s) => s.isLookupPinned);
  const openLookup = useWordFlowStore((s) => s.openLookup);
  const closeLookup = useWordFlowStore((s) => s.closeLookup);
  const setLookupPinned = useWordFlowStore((s) => s.setLookupPinned);
  const setLookupHovered = useWordFlowStore((s) => s.setLookupHovered);
  const saveWord = useWordFlowStore((s) => s.saveWord);

  const [loading, setLoading] = useState(false);
  const [entry, setEntry] = useState<WordFlowEntry | null>(null);
  const [matchMeta, setMatchMeta] = useState<EntryMatchResult | null>(null);
  const [dictResult, setDictResult] = useState<DictionaryLookupResult | null>(null);
  const [customDef, setCustomDef] = useState('');
  const [sentence, setSentence] = useState('');
  const [sentenceTranslation, setSentenceTranslation] = useState('');
  const [savedContexts, setSavedContexts] = useState<WordFlowContext[]>([]);
  const [editing, setEditing] = useState(false);
  const [senseEditorOpen, setSenseEditorOpen] = useState(false);
  const [senseTargetContextId, setSenseTargetContextId] = useState<string | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState('');
  const [ttsPlaybackKey, setTtsPlaybackKey] = useState<string | null>(null);
  const [ttsPlaybackState, setTtsPlaybackState] = useState<ReadestTtsState>('idle');
  const [ttsErrorMsg, setTtsErrorMsg] = useState('');
  const [collocations, setCollocations] = useState<
    Array<CollocationSuggestion & { savedEntry?: WordFlowEntry | null }>
  >([]);
  const [savingCollocTerm, setSavingCollocTerm] = useState<string | null>(null);
  const systemUITimersRef = useRef<number[]>([]);

  const clearSystemUITimers = useCallback(() => {
    for (const timerId of systemUITimersRef.current) {
      window.clearTimeout(timerId);
    }
    systemUITimersRef.current = [];
  }, []);

  const restoreMobileSystemUI = useCallback(
    (clearHovered = false) => {
      if (!appService?.isMobileApp) return;
      clearSystemUITimers();
      const apply = () => {
        const readerState = useReaderStore.getState();
        if (clearHovered && readerState.hoveredBookKey) {
          readerState.setHoveredBookKey(null);
        }
        const { hoveredBookKey } = useReaderStore.getState();
        const { settings: appSettings } = useSettingsStore.getState();
        const { isDarkMode, systemUIAlwaysHidden, dismissSystemUI } = useThemeStore.getState();
        const systemUIVisible = !!hoveredBookKey || !!appSettings.alwaysShowStatusBar;
        const visible = Boolean(systemUIVisible && !systemUIAlwaysHidden);
        if (!visible) {
          void setSystemUIVisibility({ visible: false, darkMode: isDarkMode });
          dismissSystemUI();
        }
      };
      apply();
      systemUITimersRef.current = [window.setTimeout(apply, 180), window.setTimeout(apply, 420)];
    },
    [appService?.isMobileApp, clearSystemUITimers],
  );

  const handleCloseLookup = useCallback(() => {
    stopReadestExampleTts();
    (document.activeElement as HTMLElement | null)?.blur?.();
    window.getSelection?.()?.removeAllRanges?.();
    closeLookup();
    restoreMobileSystemUI(true);
  }, [closeLookup, restoreMobileSystemUI]);

  useEffect(() => {
    return () => {
      clearSystemUITimers();
      stopReadestExampleTts();
    };
  }, [clearSystemUITimers]);

  useEffect(() => {
    stopReadestExampleTts();
    setTtsPlaybackKey(null);
    setTtsPlaybackState('idle');
    setTtsErrorMsg('');
    if (!activeLookup) return;
    if (appService?.isMobileApp) {
      clearSystemUITimers();
      if (useReaderStore.getState().hoveredBookKey) {
        useReaderStore.getState().setHoveredBookKey(null);
      }
    }
    let cancelled = false;
    setLoading(true);
    setEntry(null);
    setMatchMeta(null);
    setDictResult(null);
    setCustomDef('');
    setSentence(activeLookup.sentence || '');
    setSentenceTranslation('');
    setSavedContexts([]);
    setEditing(false);
    setSenseEditorOpen(false);
    setSenseTargetContextId(undefined);
    setSavedNotice('');
    setCollocations([]);
    setSavingCollocTerm(null);

    const lemmaEnabled =
      settings.lemmaMatchingEnabled !== false && !activeLookup.term.includes(' ');

    const applyMatchedEntry = async (matched: EntryMatchResult) => {
      if (cancelled) return;
      setMatchMeta(matched);
      const existing = matched.entry;
      if (existing) {
        setEntry(existing);
        setCustomDef(existing.customDefinition || '');
        const contexts = await getContextsForEntry(existing.stableId);
        if (!cancelled) {
          setSavedContexts(contexts);
          if (contexts.length > 0) {
            const matchedCtx = activeLookup.sentence
              ? contexts.find((c) => c.sentence.trim() === activeLookup.sentence.trim())
              : contexts[0];
            if (!activeLookup.sentence && contexts[0]?.sentence) {
              setSentence(contexts[0].sentence);
            }
            if (matchedCtx) {
              setSentenceTranslation(
                String(matchedCtx.translation || matchedCtx.sentenceTranslation || '').trim(),
              );
            } else {
              setSentenceTranslation('');
            }
          }
        }
      }
    };

    (async () => {
      const initialMatch = await findMatchingEntry(activeLookup.term, {
        lemmaMatchingEnabled: lemmaEnabled,
      });
      if (cancelled) return;
      const localHasInfo = hasEntryDictionaryInfo(initialMatch.entry);
      if (initialMatch.entry?.status === WF_STATUS.IGNORED && localHasInfo) {
        await applyMatchedEntry(initialMatch);
        if (!cancelled) setLoading(false);
        return;
      }

      // Start network/cache dictionary lookup in parallel with local context loading
      const lookupPromise = lookupDictionary(activeLookup.term, settings);
      await applyMatchedEntry(initialMatch);
      if (cancelled) return;
      if (localHasInfo) {
        // Local entry already has definitions/translation; reveal immediately without blocking
        setLoading(false);
      }

      const result = await lookupPromise;
      if (cancelled) return;
      setDictResult(result);

      let resolvedEntry = initialMatch.entry;
      if (lemmaEnabled && result.lemma && initialMatch.matchType !== 'exact') {
        const refinedMatch = await findMatchingEntry(activeLookup.term, {
          lemmaMatchingEnabled: true,
          dictLemmaHint: result.lemma,
        });
        await applyMatchedEntry(refinedMatch);
        resolvedEntry = refinedMatch.entry;
      }

      if (
        !cancelled &&
        resolvedEntry &&
        !hasEntryDictionaryInfo(resolvedEntry) &&
        (result.translation || result.definitions.length > 0)
      ) {
        const backfilled = await backfillEntryDictionary(resolvedEntry.stableId, result);
        if (!cancelled && backfilled) setEntry(backfilled);
      }

      if (!cancelled) setLoading(false);
    })();

    return () => {
      cancelled = true;
    };
  }, [activeLookup, settings]);

  // Refresh saved contexts and sentence translation when background translation or save completes
  useEffect(() => {
    if (!activeLookup || editing || entry?.status === WF_STATUS.IGNORED) {
      setCollocations([]);
      return;
    }
    const activeSentence = (activeLookup.sentence || sentence || '').trim();
    if (!activeSentence || !settings.syncServerEnabled || !settings.syncServerUrl?.trim()) {
      setCollocations([]);
      return;
    }
    let cancelled = false;
    void (async () => {
      const items = await detectSentenceCollocations(
        activeSentence,
        activeLookup.term,
        settings,
        2,
      );
      if (cancelled || !items.length) {
        if (!cancelled) setCollocations([]);
        return;
      }
      const filtered: Array<CollocationSuggestion & { savedEntry?: WordFlowEntry | null }> = [];
      for (const item of items) {
        const dotless = item.normalizedTerm.replace(/\b(sb|sth)\./g, '$1');
        const existing =
          (await getEntryByTerm(item.normalizedTerm)) ||
          (dotless !== item.normalizedTerm ? await getEntryByTerm(dotless) : null);
        if (
          existing &&
          (existing.status === WF_STATUS.IGNORED || existing.status >= WF_STATUS.KNOWN)
        ) {
          continue;
        }
        filtered.push({ ...item, savedEntry: existing });
      }
      if (!cancelled) setCollocations(filtered);
    })();
    return () => {
      cancelled = true;
    };
  }, [activeLookup, sentence, settings, entry?.status, editing, entriesVersion]);

  useEffect(() => {
    if (!entry || editing) return;
    let cancelled = false;
    void (async () => {
      const latest = await getEntryByTerm(entry.normalizedTerm);
      if (cancelled) return;
      if (latest && latest.status !== entry.status) setEntry(latest);
      const contexts =
        latest?.status === WF_STATUS.IGNORED ? [] : await getContextsForEntry(entry.stableId);
      if (cancelled) return;
      setSavedContexts(contexts);
      if (sentence.trim()) {
        const matched = contexts.find((c) => c.sentence.trim() === sentence.trim());
        const trans = String(matched?.translation || matched?.sentenceTranslation || '').trim();
        setSentenceTranslation(trans);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [entriesVersion, entry, sentence, editing]);

  const handleSave = useCallback(
    async (targetStatus: WordFlowStatus, options?: { saveAsExactForm?: boolean }) => {
      if (!activeLookup || saving) return;
      setSaving(true);
      try {
        const ignored = targetStatus === WF_STATUS.IGNORED;
        if (ignored) {
          stopReadestExampleTts();
          window.speechSynthesis?.cancel();
        }
        const updated = await saveWord({
          term: activeLookup.term,
          displayForm: activeLookup.displayForm,
          status: targetStatus,
          customDefinition: customDef,
          dictionary: dictResult,
          sentence: ignored ? undefined : sentence,
          bookTitle: activeLookup.bookTitle,
          bookKey: activeLookup.bookKey,
          saveAsExactForm: Boolean(options?.saveAsExactForm),
          dictLemmaHint: dictResult?.lemma || '',
        });
        setEntry(updated);
        if (ignored) {
          setSavedContexts([]);
          setSentenceTranslation('');
        }
        setMatchMeta({
          entry: updated,
          matchType: updated.normalizedTerm === activeLookup.term ? 'exact' : 'lemma',
          queriedTerm: activeLookup.term,
          matchedTerm: updated.normalizedTerm,
          suggestedLemma: updated.lemma || updated.normalizedTerm,
        });
        setEditing(false);
        setSavedNotice(
          options?.saveAsExactForm
            ? `已单独收藏「${activeLookup.displayForm}」为「${WF_STATUS_LABELS[targetStatus]}」`
            : `已标记为「${WF_STATUS_LABELS[targetStatus]}」`,
        );
      } finally {
        setSaving(false);
      }
    },
    [activeLookup, customDef, dictResult, saveWord, saving, sentence],
  );

  // Android Back button: close lookup sheet (or exit edit mode first) instead of exiting the book
  useEffect(() => {
    if (!activeLookup) return;
    const handleNativeKeyDown = (event: CustomEvent) => {
      if (event.detail?.keyName !== 'Back') return false;
      (document.activeElement as HTMLElement | null)?.blur?.();
      if (editing) {
        setEditing(false);
        restoreMobileSystemUI(false);
      } else {
        handleCloseLookup();
      }
      return true;
    };
    eventDispatcher.onSync('native-key-down', handleNativeKeyDown);
    return () => {
      eventDispatcher.offSync('native-key-down', handleNativeKeyDown);
    };
  }, [activeLookup, editing, handleCloseLookup, restoreMobileSystemUI]);

  // Desktop keyboard shortcuts: 1-4 for status, Space for ignore, Escape to close.
  // Intercept both window keydown (capture) and book iframe keydown so Space never turns pages.
  useEffect(() => {
    if (!activeLookup) return;
    const handleLookupKey = (e: KeyboardEvent): boolean => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopImmediatePropagation();
          setEditing(false);
          return true;
        }
        return false;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return false;

      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        handleCloseLookup();
        return true;
      }
      if (e.key === ' ' || e.code === 'Space') {
        e.preventDefault();
        e.stopImmediatePropagation();
        void handleSave(WF_STATUS.IGNORED);
        return true;
      }

      let status: WordFlowStatus | null = null;
      if (e.key === '1' || e.code === 'Digit1' || e.code === 'Numpad1') {
        status = WF_STATUS.LEARNING;
      } else if (e.key === '2' || e.code === 'Digit2' || e.code === 'Numpad2') {
        status = WF_STATUS.RECOGNIZED;
      } else if (e.key === '3' || e.code === 'Digit3' || e.code === 'Numpad3') {
        status = WF_STATUS.FAMILIAR;
      } else if (e.key === '4' || e.code === 'Digit4' || e.code === 'Numpad4') {
        status = WF_STATUS.KNOWN;
      }
      if (status !== null) {
        e.preventDefault();
        e.stopImmediatePropagation();
        void handleSave(status);
        return true;
      }
      return false;
    };

    const onWindowKeyDown = (e: KeyboardEvent) => {
      handleLookupKey(e);
    };
    const onIframeKeyDown = (customEvent: CustomEvent): boolean => {
      const detail = customEvent.detail as { event?: KeyboardEvent } | undefined;
      if (!detail?.event) return false;
      return handleLookupKey(detail.event);
    };

    window.addEventListener('keydown', onWindowKeyDown, true);
    eventDispatcher.onSync('iframe-page-turn-keydown', onIframeKeyDown);
    eventDispatcher.onSync('iframe-shortcut-keydown', onIframeKeyDown);
    return () => {
      window.removeEventListener('keydown', onWindowKeyDown, true);
      eventDispatcher.offSync('iframe-page-turn-keydown', onIframeKeyDown);
      eventDispatcher.offSync('iframe-shortcut-keydown', onIframeKeyDown);
    };
  }, [activeLookup, handleCloseLookup, handleSave]);

  if (!activeLookup) return null;

  const currentStatus: WordFlowStatus = entry?.status ?? WF_STATUS.UNSAVED_NEW;
  const ignored = currentStatus === WF_STATUS.IGNORED;
  const translation = dictResult?.translation || entry?.translation || '';
  const rawDefinitions = dictResult?.definitions?.length
    ? dictResult.definitions
    : entry?.definitions || [];
  const definitions = normalizeDefinitionItems(rawDefinitions);
  const phonetic =
    dictResult?.phonetics?.us ||
    dictResult?.phonetics?.uk ||
    entry?.phonetics?.us ||
    entry?.phonetics?.uk ||
    '';

  const handleSelectCollocation = async (
    item: CollocationSuggestion & { savedEntry?: WordFlowEntry | null },
  ) => {
    if (!activeLookup || saving || savingCollocTerm) return;
    if (activeLookup.trigger === 'hover' && activeLookup.anchorRect) {
      setLookupPinned(true);
    }
    if (item.savedEntry) {
      openLookup({
        ...activeLookup,
        term: item.savedEntry.normalizedTerm,
        displayForm: item.savedEntry.displayForm || item.canonicalTerm,
        sentence: sentence || activeLookup.sentence,
        trigger: 'click',
      });
      return;
    }
    setSavingCollocTerm(item.normalizedTerm);
    try {
      const saved = await saveWord({
        term: item.canonicalTerm,
        displayForm: item.canonicalTerm,
        status: WF_STATUS.LEARNING,
        dictionary: item.dictionary,
        sentence: sentence || activeLookup.sentence,
        bookTitle: activeLookup.bookTitle,
        bookKey: activeLookup.bookKey,
      });
      openLookup({
        ...activeLookup,
        term: saved.normalizedTerm,
        displayForm: saved.displayForm || item.canonicalTerm,
        sentence: sentence || activeLookup.sentence,
        trigger: 'click',
      });
    } finally {
      setSavingCollocTerm(null);
    }
  };

  const handleRetryDictionary = async () => {
    if (!activeLookup || loading) return;
    setLoading(true);
    try {
      const result = await lookupDictionary(activeLookup.term, settings);
      setDictResult(result);
      if (
        entry &&
        !hasEntryDictionaryInfo(entry) &&
        (result.translation || result.definitions.length > 0)
      ) {
        const backfilled = await backfillEntryDictionary(entry.stableId, result);
        if (backfilled) setEntry(backfilled);
      }
    } finally {
      setLoading(false);
    }
  };

  const handleSpeak = () => {
    if (ignored) return;
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
    try {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(activeLookup.displayForm || activeLookup.term);
      utter.lang = getReadestTtsPrefs().accent;
      window.speechSynthesis.speak(utter);
    } catch {
      // Ignore speech synthesis errors on unsupported WebViews
    }
  };

  const handlePlaySentence = (key: string, targetText: string, contextStableId?: string) => {
    if (ignored) return;
    if (
      ttsPlaybackKey === key &&
      (ttsPlaybackState === 'playing' || ttsPlaybackState === 'loading')
    ) {
      stopReadestExampleTts();
      setTtsPlaybackKey(null);
      setTtsPlaybackState('idle');
      setTtsErrorMsg('');
      return;
    }
    setTtsPlaybackKey(key);
    setTtsErrorMsg('');
    const ttsPrefs = getReadestTtsPrefs();
    void playReadestExampleTts({
      text: targetText,
      contextStableId,
      settings,
      accent: ttsPrefs.accent,
      speed: ttsPrefs.speed,
      onStateChange: (nextState, errMsg) => {
        setTtsPlaybackState(nextState);
        if (nextState === 'idle') {
          setTtsPlaybackKey((cur) => (cur === key ? null : cur));
          setTtsErrorMsg('');
        } else if (nextState === 'error') {
          setTtsErrorMsg(errMsg || '例句语音生成失败');
        } else {
          setTtsErrorMsg('');
        }
      },
    });
  };

  const renderTtsPlayButton = (key: string, targetText: string, contextStableId?: string) => {
    const active = ttsPlaybackKey === key;
    const state: ReadestTtsState = active ? ttsPlaybackState : 'idle';
    return (
      <button
        type='button'
        disabled={state === 'loading'}
        onClick={(e) => {
          e.stopPropagation();
          handlePlaySentence(key, targetText, contextStableId);
        }}
        className={`wf-lookup-play-btn ${
          state === 'playing' ? 'is-playing' : state === 'error' ? 'is-error' : ''
        }`}
        title={
          state === 'loading'
            ? '语音生成中…'
            : state === 'playing'
              ? '停止朗读'
              : state === 'error'
                ? '生成失败，点击重试'
                : '朗读例句'
        }
      >
        {state === 'loading' ? (
          <Loader2 size={12} className='animate-spin' />
        ) : state === 'playing' ? (
          <Square size={11} />
        ) : state === 'error' ? (
          <RotateCw size={12} />
        ) : (
          <Volume2 size={13} />
        )}
        <span>
          {state === 'loading'
            ? '生成中'
            : state === 'playing'
              ? '停止'
              : state === 'error'
                ? '重试'
                : '朗读'}
        </span>
      </button>
    );
  };

  const isHoverPopover = Boolean(activeLookup.trigger === 'hover' && activeLookup.anchorRect);

  const computePopoverStyle = (): React.CSSProperties | undefined => {
    if (!isHoverPopover || !activeLookup.anchorRect) return undefined;
    const { left, top, bottom } = activeLookup.anchorRect;
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
    const cardWidth = Math.min(368, vw - 24);
    const clampedLeft = Math.max(12, Math.min(left, vw - cardWidth - 12));
    const spaceBelow = vh - bottom - 12;
    const placeAbove = spaceBelow < 260 && top > spaceBelow;
    return {
      position: 'fixed',
      left: `${clampedLeft}px`,
      width: `${cardWidth}px`,
      ...(placeAbove
        ? { bottom: `${Math.max(12, vh - top + 8)}px`, maxHeight: `${Math.max(200, top - 24)}px` }
        : {
            top: `${Math.min(vh - 120, bottom + 8)}px`,
            maxHeight: `${Math.max(200, spaceBelow)}px`,
          }),
    };
  };

  const customAccentStyle: React.CSSProperties | undefined = (() => {
    if (settings.accentTheme !== 'custom' || !settings.accentTokens) return undefined;
    const pal = isDarkMode ? settings.accentTokens.dark : settings.accentTokens.light;
    if (!pal) return undefined;
    return {
      '--wf-primary': pal.primary,
      '--wf-primary-hover': pal.primaryHover,
      '--wf-primary-soft': pal.primarySoft,
      '--wf-primary-border': pal.primaryBorder,
      '--wf-primary-rgb': pal.primaryRgb,
      '--wf-primary-ring': pal.primaryRing,
      '--wf-primary-ink': pal.primaryInk,
    } as React.CSSProperties;
  })();

  const cardBody = (
    <div
      data-wf-theme={isDarkMode ? 'dark' : 'light'}
      data-wf-accent={
        settings.accentTheme && settings.accentTheme !== 'teal' ? settings.accentTheme : undefined
      }
      style={{ ...computePopoverStyle(), ...customAccentStyle }}
      className={`wf-lookup-card ${
        isHoverPopover ? `is-popover ${isPinned ? 'is-pinned' : ''}` : 'is-sheet'
      }`}
      onClick={(e) => e.stopPropagation()}
      onMouseEnter={() => {
        if (!isHoverPopover) return;
        cancelHoverLookupClose();
        setLookupHovered(true);
      }}
      onMouseLeave={() => {
        if (!isHoverPopover) return;
        setLookupHovered(false);
        if (!isPinned && !editing && !senseEditorOpen) {
          scheduleHoverLookupClose(200);
        }
      }}
    >
      <div className='wf-lookup-body'>
        {/* Header */}
        <div className='wf-lookup-header'>
          <div className='wf-lookup-title-wrap'>
            <div className='wf-lookup-title-row'>
              <h3 className='wf-lookup-word'>{activeLookup.displayForm}</h3>
              <span className='wf-lookup-status-badge'>{WF_STATUS_LABELS[currentStatus]}</span>
            </div>
            {matchMeta &&
              settings.lemmaMatchingEnabled !== false &&
              ((entry &&
                matchMeta.matchedTerm &&
                matchMeta.matchedTerm !== matchMeta.queriedTerm) ||
                (!entry &&
                  matchMeta.suggestedLemma &&
                  matchMeta.suggestedLemma !== matchMeta.queriedTerm)) && (
                <div className='wf-lookup-lemma-bar'>
                  <span className='wf-lookup-lemma-pill'>
                    {entry ? `→ ${matchMeta.matchedTerm}` : `原型 → ${matchMeta.suggestedLemma}`}
                  </span>
                  <button
                    type='button'
                    disabled={saving}
                    className='wf-lookup-exact-btn'
                    onClick={() =>
                      void handleSave(
                        currentStatus === WF_STATUS.UNSAVED_NEW
                          ? WF_STATUS.LEARNING
                          : currentStatus,
                        { saveAsExactForm: true },
                      )
                    }
                  >
                    单独收藏 {activeLookup.displayForm}
                  </button>
                </div>
              )}
            {phonetic && <div className='wf-lookup-phonetic'>{phonetic}</div>}
          </div>
          <div className='wf-lookup-actions'>
            {!ignored && (
              <button
                type='button'
                className='wf-lookup-icon-btn'
                onClick={handleSpeak}
                title='朗读'
                aria-label='朗读'
              >
                <Volume2 size={15} />
              </button>
            )}
            {isHoverPopover && (
              <button
                type='button'
                className={`wf-lookup-icon-btn ${isPinned ? 'is-active' : ''}`}
                onClick={() => setLookupPinned(!isPinned)}
                title={isPinned ? '取消固定' : '固定浮层'}
                aria-label={isPinned ? '取消固定' : '固定浮层'}
              >
                <Pin size={14} />
              </button>
            )}
            <button
              type='button'
              className={`wf-lookup-icon-btn ${editing ? 'is-active' : 'is-quiet'}`}
              onClick={() => {
                setEditing((v) => {
                  const next = !v;
                  if (next) {
                    setSenseEditorOpen(false);
                    if (isHoverPopover) setLookupPinned(true);
                  }
                  return next;
                });
              }}
              title='编辑自定义释义与例句'
              aria-label='编辑自定义释义与例句'
            >
              <Pencil size={14} />
            </button>
            <button
              type='button'
              className='wf-lookup-icon-btn is-quiet'
              onClick={handleCloseLookup}
              title='关闭'
              aria-label='关闭'
            >
              <X size={15} />
            </button>
          </div>
        </div>

        {savedNotice && (
          <div className='wf-lookup-notice'>
            <Check size={13} />
            <span>{savedNotice}</span>
          </div>
        )}

        {/* Dictionary definitions */}
        <div className='wf-lookup-defs'>
          {loading && !translation && definitions.length === 0 ? (
            <div className='wf-lookup-loading'>
              <Loader2 size={14} className='animate-spin' />
              <span>正在查词…</span>
            </div>
          ) : (
            <>
              {translation && <div className='wf-lookup-translation'>{translation}</div>}
              {definitions.length > 0 && (
                <div className='wf-lookup-def-list'>
                  {definitions.map((item, idx) => (
                    <div key={`${item.partOfSpeech || 'def'}-${idx}`}>
                      {item.partOfSpeech && (
                        <span className='wf-lookup-pos'>{item.partOfSpeech}</span>
                      )}
                      {item.domain && <span className='wf-lookup-domain'>{item.domain}</span>}
                      <span>{item.texts.join(' ; ')}</span>
                    </div>
                  ))}
                </div>
              )}
              {!loading && !translation && definitions.length === 0 && !customDef && (
                <div className='wf-lookup-empty'>
                  <span>暂未查询到释义，可点击右上角铅笔图标填写自定义释义。</span>
                  <button
                    type='button'
                    className='wf-lookup-retry-dict-btn'
                    onClick={() => void handleRetryDictionary()}
                  >
                    <RotateCw size={11} />
                    <span>重新查词</span>
                  </button>
                </div>
              )}
            </>
          )}
        </div>

        {/* Custom definition */}
        {customDef && !editing && (
          <div className='wf-lookup-note'>
            <span className='wf-lookup-note-label'>自定义释义</span>
            <div>{customDef}</div>
          </div>
        )}

        {/* Contextual collocation recommendations */}
        {!ignored && !editing && collocations.length > 0 && (
          <div className='wf-lookup-collocations'>
            {collocations.map((item) => {
              const isBusy = savingCollocTerm === item.normalizedTerm;
              const isAlreadySaved = Boolean(item.savedEntry);
              return (
                <div key={item.normalizedTerm} className='wf-lookup-colloc-item'>
                  <div className='wf-lookup-colloc-main'>
                    <span className='wf-lookup-colloc-badge'>句中搭配</span>
                    <strong className='wf-lookup-colloc-term'>{item.canonicalTerm}</strong>
                    {item.meaning && (
                      <span className='wf-lookup-colloc-meaning' title={item.meaning}>
                        {item.meaning}
                      </span>
                    )}
                  </div>
                  <button
                    type='button'
                    disabled={Boolean(savingCollocTerm) || saving}
                    className='wf-lookup-colloc-btn'
                    title={
                      isAlreadySaved
                        ? '切换到已收录的搭配词条'
                        : '按规范搭配形式一键收录并绑定当前例句'
                    }
                    onClick={() => void handleSelectCollocation(item)}
                  >
                    {isBusy ? '收录中…' : isAlreadySaved ? '查看搭配' : '一键收录'}
                  </button>
                </div>
              );
            })}
          </div>
        )}

        {/* Special Anki senses (synced offline) */}
        {!ignored && !editing && !!entry?.ankiSenses?.length && (
          <div className='wf-lookup-senses'>
            <span className='wf-lookup-senses-label'>特别义项</span>
            <div className='wf-lookup-senses-list'>
              {entry.ankiSenses.map((sense) => (
                <button
                  key={sense.stableId}
                  type='button'
                  className={`wf-lookup-sense-chip ${sense.paused ? 'is-paused' : ''}`}
                  title={
                    settings.syncServerEnabled && settings.syncServerUrl
                      ? '点击调整该义项例句分配'
                      : sense.meaning
                  }
                  disabled={!settings.syncServerEnabled || !settings.syncServerUrl}
                  onClick={() => {
                    setSenseTargetContextId(sense.contextStableIds[0]);
                    setSenseEditorOpen(true);
                    if (isHoverPopover) setLookupPinned(true);
                  }}
                >
                  {sense.meaning}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Context sentence */}
        {!ignored &&
          !editing &&
          sentence &&
          (() => {
            const matchedSaved = savedContexts.find((c) => c.sentence.trim() === sentence.trim());
            const senseByContextId = new Map<string, WordFlowAnkiSense>();
            for (const sense of entry?.ankiSenses || []) {
              for (const ctxId of sense.contextStableIds || []) {
                senseByContextId.set(ctxId, sense);
              }
            }
            const currentSense = matchedSaved?.stableId
              ? senseByContextId.get(matchedSaved.stableId)
              : undefined;
            const currentSourceLabel = formatSourceLabel(
              matchedSaved?.sourceTitle || activeLookup.bookTitle,
              matchedSaved?.sourceUrl || '',
            );
            return (
              <div className='wf-lookup-context'>
                <div className='wf-lookup-section-head'>
                  <div className='wf-lookup-section-title'>
                    <span className='wf-lookup-section-label'>当前例句</span>
                    {currentSense && (
                      <button
                        type='button'
                        className={`wf-lookup-sense-badge ${currentSense.paused ? 'is-paused' : ''}`}
                        title='点击调整此例句的义项分配'
                        disabled={!settings.syncServerEnabled || !settings.syncServerUrl}
                        onClick={() => {
                          setSenseTargetContextId(matchedSaved?.stableId);
                          setSenseEditorOpen(true);
                          if (isHoverPopover) setLookupPinned(true);
                        }}
                      >
                        {currentSense.meaning}
                      </button>
                    )}
                  </div>
                  {renderTtsPlayButton('current', sentence, matchedSaved?.stableId)}
                </div>
                <div className='wf-lookup-sentence'>
                  {sentence}
                  {currentSourceLabel && (
                    <span className='wf-lookup-source'>— {currentSourceLabel}</span>
                  )}
                </div>
                {ttsPlaybackKey === 'current' && ttsErrorMsg && (
                  <div className='wf-lookup-error'>{ttsErrorMsg}</div>
                )}
                {sentenceTranslation && (
                  <div className='wf-lookup-trans'>{sentenceTranslation}</div>
                )}
              </div>
            );
          })()}

        {/* Previously saved historical contexts */}
        {!ignored &&
          !editing &&
          (() => {
            const normalizedCurrent = sentence.trim();
            const historicalContexts = savedContexts.filter(
              (ctx) => ctx.sentence.trim() && ctx.sentence.trim() !== normalizedCurrent,
            );
            if (historicalContexts.length === 0) return null;
            const senseByContextId = new Map<string, WordFlowAnkiSense>();
            for (const sense of entry?.ankiSenses || []) {
              for (const ctxId of sense.contextStableIds || []) {
                senseByContextId.set(ctxId, sense);
              }
            }
            return (
              <div className='wf-lookup-context'>
                <div className='wf-lookup-section-head'>
                  <span className='wf-lookup-section-label'>
                    已保存例句 ({historicalContexts.length})
                  </span>
                </div>
                <div className='wf-lookup-history-list'>
                  {historicalContexts.map((ctx) => {
                    const ctxTrans = String(
                      ctx.translation || ctx.sentenceTranslation || '',
                    ).trim();
                    const ctxSourceLabel = formatSourceLabel(ctx.sourceTitle, ctx.sourceUrl);
                    const ctxKey = `hist:${ctx.stableId}`;
                    const ctxSense = senseByContextId.get(ctx.stableId);
                    return (
                      <div key={ctx.stableId}>
                        <div className='wf-lookup-history-row'>
                          <div className='wf-lookup-sentence min-w-0 flex-1'>
                            {ctxSense && (
                              <button
                                type='button'
                                className={`wf-lookup-sense-badge is-inline ${ctxSense.paused ? 'is-paused' : ''}`}
                                title='点击调整此例句的义项分配'
                                disabled={!settings.syncServerEnabled || !settings.syncServerUrl}
                                onClick={() => {
                                  setSenseTargetContextId(ctx.stableId);
                                  setSenseEditorOpen(true);
                                  if (isHoverPopover) setLookupPinned(true);
                                }}
                              >
                                {ctxSense.meaning}
                              </button>
                            )}
                            {ctx.sentence}
                            {ctxSourceLabel && (
                              <span className='wf-lookup-source'>— {ctxSourceLabel}</span>
                            )}
                          </div>
                          {renderTtsPlayButton(ctxKey, ctx.sentence, ctx.stableId)}
                        </div>
                        {ttsPlaybackKey === ctxKey && ttsErrorMsg && (
                          <div className='wf-lookup-error'>{ttsErrorMsg}</div>
                        )}
                        {ctxTrans && <div className='wf-lookup-trans'>{ctxTrans}</div>}
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })()}

        {!ignored && !editing && senseEditorOpen && (
          <WordFlowSenseEditor
            key={activeLookup.term}
            open={senseEditorOpen}
            settings={settings}
            entry={entry}
            contexts={savedContexts}
            currentSentence={sentence}
            initialContextId={senseTargetContextId}
            onSaveCurrent={() => handleSave(entry?.status || WF_STATUS.LEARNING)}
            onAllocationUpdated={(allocation: AnkiAllocation) => {
              if (!entry) return;
              const nextSenses = allocationToEntrySenses(allocation);
              setEntry((prev) => (prev ? { ...prev, ankiSenses: nextSenses } : prev));
              void updateEntryAnkiSenses(entry.stableId, nextSenses);
            }}
            onClose={() => setSenseEditorOpen(false)}
          />
        )}

        {/* Inline Editor */}
        {editing && (
          <div className='wf-lookup-editor'>
            <div className='wf-lookup-field'>
              <label>自定义释义</label>
              <textarea
                rows={2}
                value={customDef}
                onChange={(e) => setCustomDef(e.target.value)}
                placeholder='输入你自己的中文释义或助记...'
                className='wf-lookup-textarea'
              />
            </div>
            {!ignored && (
              <div className='wf-lookup-field'>
                <label>例句</label>
                <textarea
                  rows={3}
                  value={sentence}
                  onChange={(e) => setSentence(e.target.value)}
                  placeholder='当前书本例句...'
                  className='wf-lookup-textarea'
                />
              </div>
            )}
            <div className='wf-lookup-editor-actions'>
              <button
                type='button'
                className='wf-lookup-btn-quiet'
                onClick={() => setEditing(false)}
              >
                取消
              </button>
              <button
                type='button'
                disabled={saving}
                className='wf-lookup-btn-primary'
                onClick={() =>
                  void handleSave(
                    currentStatus === WF_STATUS.UNSAVED_NEW ? WF_STATUS.LEARNING : currentStatus,
                  )
                }
              >
                保存修改
              </button>
            </div>
          </div>
        )}

        {(() => {
          const canAssignExamples =
            !ignored &&
            !editing &&
            settings.syncServerEnabled &&
            Boolean(settings.syncServerUrl) &&
            Boolean(entry) &&
            (savedContexts.length > 0 || Boolean(sentence));
          if (!canAssignExamples && !dictResult?.provider) return null;
          return (
            <div className='wf-lookup-footer'>
              {canAssignExamples ? (
                <button
                  type='button'
                  className={`wf-lookup-footer-action ${senseEditorOpen ? 'is-active' : ''}`}
                  onClick={() => {
                    setSenseEditorOpen((prev) => {
                      const next = !prev;
                      if (next) {
                        setSenseTargetContextId(undefined);
                        if (isHoverPopover) setLookupPinned(true);
                      }
                      return next;
                    });
                  }}
                >
                  {senseEditorOpen ? '收起分配' : '分配例句'}
                </button>
              ) : (
                <span />
              )}
              {dictResult?.provider && (
                <span className='wf-lookup-provider'>
                  词典来源：{dictResult.provider === 'nas_dict' ? 'NAS 词典' : '在线词典'}
                </span>
              )}
            </div>
          );
        })()}
      </div>

      {/* Bottom Mastery Level Bar */}
      <div className='wf-lookup-levels' role='group' aria-label='熟悉程度'>
        {STATUS_BUTTONS.map(({ status, keyHint, colorKey }) => {
          const active = currentStatus === status;
          const dynamicStyle = buildStatusButtonStyle(colorKey, settings.colors);
          return (
            <button
              key={status}
              type='button'
              data-status={status}
              aria-pressed={active}
              disabled={saving}
              onClick={() => void handleSave(status)}
              style={dynamicStyle}
              className={`wf-lookup-level-btn ${active ? 'is-active' : ''}`}
            >
              <span>{WF_STATUS_LABELS[status]}</span>
              {keyHint ? <span className='wf-lookup-key-hint'>{keyHint}</span> : null}
            </button>
          );
        })}
      </div>
    </div>
  );

  if (isHoverPopover) {
    return cardBody;
  }

  return (
    <div className='wf-lookup-backdrop' onClick={handleCloseLookup}>
      {cardBody}
    </div>
  );
};
