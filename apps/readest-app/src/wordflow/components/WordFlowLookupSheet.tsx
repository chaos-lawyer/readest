'use client';

import {
  Check,
  ImagePlus,
  Loader2,
  Pencil,
  Pin,
  RotateCw,
  Square,
  Trash2,
  Volume2,
  X,
} from 'lucide-react';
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
import { resolveCanonicalLemma } from '../lemmatizer';
import {
  backfillEntryDictionary,
  getContextsForEntry,
  getEntryByTerm,
  isPureInflectionDict,
  updateEntryAnkiSenses,
} from '../storage';
import { useWordFlowStore } from '../store';
import {
  allocationToEntrySenses,
  deleteEntryMedia,
  fetchEntryMedia,
  getCachedEntryMedia,
  toggleAnkiSenseMastered,
  uploadEntryMedia,
  type AnkiAllocation,
  type EntryMediaItem,
} from '../syncServer';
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
  type WordFlowAnkiSense,
  type WordFlowColors,
  type WordFlowContext,
  type WordFlowEntry,
  type WordFlowStatus,
} from '../types';

interface MorphPair {
  surface: string;
  surfaceDisplay: string;
  surfaceStatus: WordFlowStatus;
  lemma: string;
  lemmaStatus: WordFlowStatus;
}

interface LookupViewTarget {
  term: string;
  displayForm: string;
  morphPair: MorphPair | null;
  exactOnlyLookup: boolean;
  preloadedDict?: DictionaryLookupResult | null;
}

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
  const refreshEntries = useWordFlowStore((s) => s.refreshEntries);
  const closeLookup = useWordFlowStore((s) => s.closeLookup);
  const setLookupPinned = useWordFlowStore((s) => s.setLookupPinned);
  const setLookupHovered = useWordFlowStore((s) => s.setLookupHovered);
  const saveWord = useWordFlowStore((s) => s.saveWord);

  const [loading, setLoading] = useState(false);
  const [entry, setEntry] = useState<WordFlowEntry | null>(null);
  const [viewTarget, setViewTarget] = useState<LookupViewTarget | null>(null);
  const [morphPair, setMorphPair] = useState<MorphPair | null>(null);
  const [navStack, setNavStack] = useState<LookupViewTarget[]>([]);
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
  const [mediaItems, setMediaItems] = useState<EntryMediaItem[]>([]);
  const [mediaBusy, setMediaBusy] = useState(false);
  const [mediaError, setMediaError] = useState('');
  const [lightboxSrc, setLightboxSrc] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const replaceMediaIdRef = useRef<string | null>(null);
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

  // Reset navigation stack and viewTarget whenever a new word is clicked/hovered in the book
  useEffect(() => {
    stopReadestExampleTts();
    setTtsPlaybackKey(null);
    setTtsPlaybackState('idle');
    setTtsErrorMsg('');
    if (!activeLookup) {
      setViewTarget(null);
      setMorphPair(null);
      setNavStack([]);
      return;
    }
    if (appService?.isMobileApp) {
      clearSystemUITimers();
      if (useReaderStore.getState().hoveredBookKey) {
        useReaderStore.getState().setHoveredBookKey(null);
      }
    }
    setNavStack([]);
    setMorphPair(null);
    setViewTarget({
      term: activeLookup.term,
      displayForm: activeLookup.displayForm,
      morphPair: null,
      exactOnlyLookup: false,
    });
  }, [activeLookup, appService?.isMobileApp, clearSystemUITimers]);

  // Load exact entry & dictionary for current viewTarget (with Plan A smart routing on initial open)
  useEffect(() => {
    if (!activeLookup || !viewTarget) {
      if (!activeLookup) {
        stopReadestExampleTts();
        setTtsPlaybackKey(null);
        setTtsPlaybackState('idle');
        setTtsErrorMsg('');
      }
      return;
    }
    let cancelled = false;
    setLoading(true);
    setEntry(null);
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

    const lemmaEnabled = settings.lemmaMatchingEnabled !== false && !viewTarget.term.includes(' ');

    const applyExactEntry = async (existing: WordFlowEntry | null) => {
      if (cancelled) return;
      setEntry(existing);
      if (existing) {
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
      const exactSurface = await getEntryByTerm(viewTarget.term);
      if (cancelled) return;
      const localHasInfo = hasEntryDictionaryInfo(exactSurface);
      if (
        exactSurface?.status === WF_STATUS.IGNORED &&
        localHasInfo &&
        viewTarget.exactOnlyLookup
      ) {
        setMorphPair(viewTarget.morphPair);
        await applyExactEntry(exactSurface);
        if (!cancelled) setLoading(false);
        return;
      }

      const lookupPromise = viewTarget.preloadedDict
        ? Promise.resolve(viewTarget.preloadedDict)
        : lookupDictionary(viewTarget.term, settings, { lemmaFallback: false });

      if (viewTarget.exactOnlyLookup) {
        setMorphPair(viewTarget.morphPair);
        await applyExactEntry(exactSurface);
        if (cancelled) return;
        if (localHasInfo) setLoading(false);

        const result = await lookupPromise;
        if (cancelled) return;
        setDictResult(result);
        if (
          exactSurface &&
          !hasEntryDictionaryInfo(exactSurface) &&
          (result.translation || result.definitions.length > 0)
        ) {
          const backfilled = await backfillEntryDictionary(exactSurface.stableId, result);
          if (!cancelled && backfilled) setEntry(backfilled);
        }
        if (!cancelled) setLoading(false);
        return;
      }

      // Initial open from text: check surface + lemma for Plan A smart routing
      const surfaceDict = await lookupPromise;
      if (cancelled) return;

      const suggestedLemma = lemmaEnabled
        ? resolveCanonicalLemma(viewTarget.term, surfaceDict.lemma || '')
        : '';
      let nextMorph: MorphPair | null = null;
      let resolvedEntry = exactSurface;
      let resolvedDict = surfaceDict;

      if (lemmaEnabled && suggestedLemma && suggestedLemma !== viewTarget.term) {
        const lemmaEntry = await getEntryByTerm(suggestedLemma);
        if (cancelled) return;
        nextMorph = {
          surface: viewTarget.term,
          surfaceDisplay: viewTarget.displayForm,
          surfaceStatus: (exactSurface?.status ?? WF_STATUS.UNSAVED_NEW) as WordFlowStatus,
          lemma: suggestedLemma,
          lemmaStatus: (lemmaEntry?.status ?? WF_STATUS.UNSAVED_NEW) as WordFlowStatus,
        };
        setMorphPair(nextMorph);

        if (!exactSurface && isPureInflectionDict(surfaceDict, viewTarget.term, suggestedLemma)) {
          // Auto-route pure inflection to lemma panel
          const lemmaDict = await lookupDictionary(suggestedLemma, settings, {
            lemmaFallback: false,
          });
          if (cancelled) return;
          resolvedEntry = lemmaEntry;
          resolvedDict = lemmaDict;
          setViewTarget({
            term: suggestedLemma,
            displayForm: lemmaEntry?.displayForm || suggestedLemma,
            morphPair: nextMorph,
            exactOnlyLookup: true,
            preloadedDict: lemmaDict,
          });
          return;
        }
      } else {
        setMorphPair(null);
      }

      setDictResult(resolvedDict);
      await applyExactEntry(resolvedEntry);
      if (cancelled) return;
      if (
        resolvedEntry &&
        !hasEntryDictionaryInfo(resolvedEntry) &&
        (resolvedDict.translation || resolvedDict.definitions.length > 0)
      ) {
        const backfilled = await backfillEntryDictionary(resolvedEntry.stableId, resolvedDict);
        if (!cancelled && backfilled) setEntry(backfilled);
      }
      if (!cancelled) setLoading(false);
    })();

    return () => {
      cancelled = true;
    };
  }, [activeLookup, viewTarget, settings]);

  // Refresh collocations for current single-word view (including ignored base words like take/get/on)
  useEffect(() => {
    const activeTerm = viewTarget?.term || activeLookup?.term || '';
    if (!activeLookup || !activeTerm || activeTerm.includes(' ') || editing) {
      setCollocations([]);
      return;
    }
    const activeSentence = (activeLookup.sentence || sentence || '').trim();
    if (!activeSentence || !settings.syncServerEnabled || !settings.syncServerUrl?.trim()) {
      setCollocations([]);
      return;
    }
    const focusTerm = morphPair?.surface || activeTerm;
    let cancelled = false;
    void (async () => {
      const items = await detectSentenceCollocations(activeSentence, focusTerm, settings, 2);
      if (cancelled || !items.length) {
        if (!cancelled) setCollocations([]);
        return;
      }
      const enriched: Array<CollocationSuggestion & { savedEntry?: WordFlowEntry | null }> = [];
      for (const item of items) {
        const dotless = item.normalizedTerm.replace(/\b(sb|sth)\./g, '$1');
        const existing =
          (await getEntryByTerm(item.normalizedTerm)) ||
          (dotless !== item.normalizedTerm ? await getEntryByTerm(dotless) : null);
        enriched.push({ ...item, savedEntry: existing });
      }
      if (!cancelled) setCollocations(enriched);
    })();
    return () => {
      cancelled = true;
    };
  }, [
    activeLookup,
    viewTarget?.term,
    morphPair?.surface,
    sentence,
    settings,
    entry?.status,
    editing,
    entriesVersion,
  ]);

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

  // Fetch entry media from Sync Server when viewing a saved, non-ignored entry
  useEffect(() => {
    const entryId = entry?.stableId;
    if (
      !entryId ||
      entry?.status === WF_STATUS.IGNORED ||
      !settings.syncServerEnabled ||
      !settings.syncServerUrl?.trim()
    ) {
      setMediaItems([]);
      setMediaError('');
      return;
    }
    const cached = getCachedEntryMedia(entryId);
    if (cached) {
      setMediaItems(cached);
    } else {
      setMediaItems([]);
    }
    setMediaError('');
    let cancelled = false;
    void (async () => {
      const res = await fetchEntryMedia(settings, entryId);
      if (!cancelled && res.ok) {
        setMediaItems(res.items);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [entry?.stableId, entry?.status, settings]);

  const readFileAsBase64 = (file: File): Promise<string> =>
    new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const raw = String(reader.result || '');
        const comma = raw.indexOf(',');
        resolve(comma >= 0 ? raw.slice(comma + 1) : raw);
      };
      reader.onerror = () => reject(new Error('读取图片失败'));
      reader.readAsDataURL(file);
    });

  const handleUploadImageFile = useCallback(
    async (file: File, replaceMediaId?: string | null) => {
      if (!activeLookup || !viewTarget || mediaBusy) return;
      if (!settings.syncServerEnabled || !settings.syncServerUrl?.trim()) {
        setMediaError('请先在设置中启用 WordFlow Sync');
        return;
      }
      const allowedTypes = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
      const mimeType = allowedTypes.includes(file.type) ? file.type : 'image/jpeg';
      if (file.size > 8 * 1024 * 1024) {
        setMediaError('图片不能超过 8MB');
        return;
      }
      if (activeLookup.trigger === 'hover' && activeLookup.anchorRect) {
        setLookupPinned(true);
      }
      setMediaBusy(true);
      setMediaError('');
      try {
        let targetEntry = entry;
        if (!targetEntry?.stableId) {
          targetEntry = await saveWord({
            term: viewTarget.term,
            displayForm: viewTarget.displayForm,
            status: WF_STATUS.LEARNING,
            customDefinition: customDef,
            dictionary: dictResult,
            sentence: sentence || activeLookup.sentence,
            bookTitle: activeLookup.bookTitle,
            bookKey: activeLookup.bookKey,
            dictLemmaHint: dictResult?.lemma || '',
          });
          setEntry(targetEntry);
        }
        const dataBase64 = await readFileAsBase64(file);
        const filename = (file.name || `${viewTarget.term}.jpg`).slice(0, 120);
        const uploaded = await uploadEntryMedia(settings, targetEntry.stableId, {
          mimeType,
          filename,
          dataBase64,
        });
        if (!uploaded.ok || !uploaded.media) {
          setMediaError(uploaded.message || '上传配图失败');
          return;
        }
        if (replaceMediaId && replaceMediaId !== uploaded.media.stableId) {
          await deleteEntryMedia(settings, targetEntry.stableId, replaceMediaId).catch(
            () => undefined,
          );
        }
        setMediaItems((prev) => [
          uploaded.media!,
          ...prev.filter(
            (m) => m.stableId !== uploaded.media!.stableId && m.stableId !== replaceMediaId,
          ),
        ]);
        setSavedNotice(replaceMediaId ? '已替换配图' : '已上传配图');
      } catch (err) {
        setMediaError(err instanceof Error ? err.message : '上传配图失败');
      } finally {
        setMediaBusy(false);
        replaceMediaIdRef.current = null;
      }
    },
    [
      activeLookup,
      viewTarget,
      mediaBusy,
      settings,
      entry,
      saveWord,
      customDef,
      dictResult,
      sentence,
      setLookupPinned,
    ],
  );

  const handleDeleteMedia = useCallback(
    async (mediaStableId: string) => {
      if (!entry?.stableId || mediaBusy) return;
      setMediaBusy(true);
      setMediaError('');
      try {
        const res = await deleteEntryMedia(settings, entry.stableId, mediaStableId);
        if (!res.ok) {
          setMediaError(res.message || '删除配图失败');
          return;
        }
        setMediaItems((prev) => prev.filter((m) => m.stableId !== mediaStableId));
        setSavedNotice('已删除配图');
      } finally {
        setMediaBusy(false);
      }
    },
    [entry?.stableId, mediaBusy, settings],
  );

  const triggerImagePicker = useCallback(
    (replaceMediaId: string | null = null) => {
      if (activeLookup?.trigger === 'hover' && activeLookup.anchorRect) {
        setLookupPinned(true);
      }
      replaceMediaIdRef.current = replaceMediaId;
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
        fileInputRef.current.click();
      }
    },
    [activeLookup, setLookupPinned],
  );

  const handleNavigateBack = useCallback(() => {
    if (navStack.length === 0) return;
    const prev = navStack[navStack.length - 1];
    setNavStack((stack) => stack.slice(0, -1));
    if (prev) {
      setViewTarget({ ...prev, exactOnlyLookup: true, preloadedDict: null });
    }
  }, [navStack]);

  const handleSwitchMorph = useCallback(
    (targetTerm: string) => {
      if (!activeLookup || !morphPair || !viewTarget || viewTarget.term === targetTerm || saving) {
        return;
      }
      if (activeLookup.trigger === 'hover' && activeLookup.anchorRect) {
        setLookupPinned(true);
      }
      const nextDisplay =
        targetTerm === morphPair.surface ? morphPair.surfaceDisplay || targetTerm : targetTerm;
      setViewTarget({
        term: targetTerm,
        displayForm: nextDisplay,
        morphPair,
        exactOnlyLookup: true,
        preloadedDict: null,
      });
    },
    [activeLookup, morphPair, viewTarget, saving, setLookupPinned],
  );

  const handleSave = useCallback(
    async (targetStatus: WordFlowStatus) => {
      if (!activeLookup || !viewTarget || saving) return;
      setSaving(true);
      try {
        const ignored = targetStatus === WF_STATUS.IGNORED;
        if (ignored) {
          stopReadestExampleTts();
          window.speechSynthesis?.cancel();
        }
        const updated = await saveWord({
          term: viewTarget.term,
          displayForm: viewTarget.displayForm,
          status: targetStatus,
          customDefinition: customDef,
          dictionary: dictResult,
          sentence: ignored ? undefined : sentence,
          bookTitle: activeLookup.bookTitle,
          bookKey: activeLookup.bookKey,
          dictLemmaHint: dictResult?.lemma || '',
        });
        setEntry(updated);
        if (ignored) {
          setSavedContexts([]);
          setSentenceTranslation('');
        }
        setMorphPair((prev) => {
          if (!prev) return prev;
          const next = { ...prev };
          if (next.lemma === viewTarget.term) next.lemmaStatus = targetStatus;
          if (next.surface === viewTarget.term) next.surfaceStatus = targetStatus;
          return next;
        });
        setEditing(false);
        setSavedNotice(
          `已将「${viewTarget.displayForm}」标记为「${WF_STATUS_LABELS[targetStatus]}」`,
        );
      } finally {
        setSaving(false);
      }
    },
    [activeLookup, viewTarget, customDef, dictResult, saveWord, saving, sentence],
  );

  // Android Back button: exit edit mode -> pop lookup stack -> close lookup sheet
  useEffect(() => {
    if (!activeLookup) return;
    const handleNativeKeyDown = (event: CustomEvent) => {
      if (event.detail?.keyName !== 'Back') return false;
      (document.activeElement as HTMLElement | null)?.blur?.();
      if (editing) {
        setEditing(false);
        restoreMobileSystemUI(false);
      } else if (navStack.length > 0) {
        handleNavigateBack();
      } else {
        handleCloseLookup();
      }
      return true;
    };
    eventDispatcher.onSync('native-key-down', handleNativeKeyDown);
    return () => {
      eventDispatcher.offSync('native-key-down', handleNativeKeyDown);
    };
  }, [
    activeLookup,
    editing,
    navStack.length,
    handleNavigateBack,
    handleCloseLookup,
    restoreMobileSystemUI,
  ]);

  // Desktop keyboard shortcuts: 1-4 for status, Space for ignore, Backspace/Escape to go back or close.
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
        if (lightboxSrc) {
          setLightboxSrc(null);
        } else if (navStack.length > 0) {
          handleNavigateBack();
        } else {
          handleCloseLookup();
        }
        return true;
      }
      if (e.key === 'Backspace' && navStack.length > 0) {
        e.preventDefault();
        e.stopImmediatePropagation();
        handleNavigateBack();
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
  }, [
    activeLookup,
    lightboxSrc,
    navStack.length,
    handleNavigateBack,
    handleCloseLookup,
    handleSave,
  ]);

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

  const handleSelectCollocation = (
    item: CollocationSuggestion & { savedEntry?: WordFlowEntry | null },
  ) => {
    if (!activeLookup || !viewTarget || saving) return;
    if (activeLookup.trigger === 'hover' && activeLookup.anchorRect) {
      setLookupPinned(true);
    }
    setNavStack((stack) => [
      ...stack,
      {
        term: viewTarget.term,
        displayForm: viewTarget.displayForm,
        morphPair: morphPair ? { ...morphPair } : null,
        exactOnlyLookup: true,
      },
    ]);
    setMorphPair(null);
    setViewTarget({
      term: item.savedEntry?.normalizedTerm || item.normalizedTerm,
      displayForm: item.savedEntry?.displayForm || item.canonicalTerm,
      morphPair: null,
      exactOnlyLookup: true,
      preloadedDict: item.dictionary || null,
    });
  };

  const handleRetryDictionary = async () => {
    if (!activeLookup || !viewTarget || loading) return;
    setLoading(true);
    try {
      const result = await lookupDictionary(viewTarget.term, settings, { lemmaFallback: false });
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
      const utter = new SpeechSynthesisUtterance(
        viewTarget?.displayForm ||
          viewTarget?.term ||
          activeLookup.displayForm ||
          activeLookup.term,
      );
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
      onPaste={(e) => {
        if (ignored || !settings.syncServerEnabled || !settings.syncServerUrl?.trim()) return;
        const items = e.clipboardData?.items;
        if (!items) return;
        for (const item of Array.from(items)) {
          if (item.type.startsWith('image/')) {
            const file = item.getAsFile();
            if (file) {
              e.preventDefault();
              void handleUploadImageFile(file, null);
              return;
            }
          }
        }
      }}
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
        {navStack.length > 0 && (
          <button type='button' className='wf-lookup-back-btn' onClick={handleNavigateBack}>
            ← 返回{' '}
            {navStack[navStack.length - 1]?.displayForm || navStack[navStack.length - 1]?.term}
          </button>
        )}
        {morphPair &&
          morphPair.lemma &&
          morphPair.surface &&
          morphPair.lemma !== morphPair.surface && (
            <div className='wf-lookup-morph-tabs' role='tablist' aria-label='词形切换'>
              <button
                type='button'
                role='tab'
                aria-selected={viewTarget?.term === morphPair.lemma}
                className={`wf-lookup-morph-tab ${viewTarget?.term === morphPair.lemma ? 'is-active' : ''}`}
                onClick={() => handleSwitchMorph(morphPair.lemma)}
              >
                <span className='wf-lookup-morph-tab-text'>原型 · {morphPair.lemma}</span>
                {morphPair.lemmaStatus !== WF_STATUS.UNSAVED_NEW && (
                  <span
                    className='wf-lookup-status-dot'
                    data-dot-status={String(morphPair.lemmaStatus)}
                    title={WF_STATUS_LABELS[morphPair.lemmaStatus]}
                  />
                )}
              </button>
              <button
                type='button'
                role='tab'
                aria-selected={viewTarget?.term === morphPair.surface}
                className={`wf-lookup-morph-tab ${viewTarget?.term === morphPair.surface ? 'is-active' : ''}`}
                onClick={() => handleSwitchMorph(morphPair.surface)}
              >
                <span className='wf-lookup-morph-tab-text'>
                  文中词形 · {morphPair.surfaceDisplay || morphPair.surface}
                </span>
                {morphPair.surfaceStatus !== WF_STATUS.UNSAVED_NEW && (
                  <span
                    className='wf-lookup-status-dot'
                    data-dot-status={String(morphPair.surfaceStatus)}
                    title={WF_STATUS_LABELS[morphPair.surfaceStatus]}
                  />
                )}
              </button>
            </div>
          )}
        {/* Header */}
        <div className='wf-lookup-header'>
          <div className='wf-lookup-title-wrap'>
            <div className='wf-lookup-title-row'>
              <h3 className='wf-lookup-word'>
                {viewTarget?.displayForm || activeLookup.displayForm}
              </h3>
              <span className='wf-lookup-status-badge'>{WF_STATUS_LABELS[currentStatus]}</span>
            </div>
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
            {!ignored && settings.syncServerEnabled && settings.syncServerUrl?.trim() && (
              <button
                type='button'
                disabled={mediaBusy}
                className='wf-lookup-icon-btn is-quiet'
                onClick={() => triggerImagePicker(null)}
                title='添加配图（也支持直接粘贴图片）'
                aria-label='添加配图'
              >
                {mediaBusy ? (
                  <Loader2 size={14} className='animate-spin' />
                ) : (
                  <ImagePlus size={14} />
                )}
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

        {/* Hidden image file input */}
        <input
          ref={fileInputRef}
          type='file'
          accept='image/png,image/jpeg,image/webp,image/gif'
          hidden
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) {
              void handleUploadImageFile(file, replaceMediaIdRef.current);
            }
          }}
        />

        {/* Entry media images */}
        {!ignored && !editing && (mediaItems.length > 0 || mediaError) && (
          <div className='wf-lookup-media-section'>
            {mediaItems.length > 0 && (
              <div className='wf-lookup-media-grid'>
                {mediaItems.map((m) => {
                  const src = `data:${m.mimeType};base64,${m.dataBase64}`;
                  return (
                    <div key={m.stableId} className='wf-lookup-media-card'>
                      <img
                        src={src}
                        alt={m.filename || viewTarget?.displayForm || '词条配图'}
                        className='wf-lookup-media-img'
                        onClick={() => setLightboxSrc(src)}
                      />
                      {settings.syncServerEnabled && settings.syncServerUrl?.trim() && (
                        <div className='wf-lookup-media-overlay'>
                          <button
                            type='button'
                            disabled={mediaBusy}
                            className='wf-lookup-media-btn'
                            title='替换配图'
                            onClick={() => triggerImagePicker(m.stableId)}
                          >
                            替换
                          </button>
                          <button
                            type='button'
                            disabled={mediaBusy}
                            className='wf-lookup-media-btn is-danger'
                            title='删除配图'
                            aria-label='删除配图'
                            onClick={() => void handleDeleteMedia(m.stableId)}
                          >
                            <Trash2 size={11} />
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
            {mediaError && <div className='wf-lookup-media-error'>{mediaError}</div>}
          </div>
        )}

        {/* Contextual collocation recommendations */}
        {!editing && collocations.length > 0 && (
          <div className='wf-lookup-collocations'>
            {collocations.map((item) => {
              const savedStatus = item.savedEntry?.status;
              const hasSavedStatus =
                savedStatus !== undefined && savedStatus !== WF_STATUS.UNSAVED_NEW;
              return (
                <button
                  key={item.normalizedTerm}
                  type='button'
                  disabled={saving}
                  className='wf-lookup-colloc-item'
                  title='跳转到该搭配的独立查词面板'
                  onClick={() => handleSelectCollocation(item)}
                >
                  <div className='wf-lookup-colloc-main'>
                    <span className='wf-lookup-colloc-badge'>句中搭配</span>
                    <strong className='wf-lookup-colloc-term'>{item.canonicalTerm}</strong>
                    {item.meaning && (
                      <span className='wf-lookup-colloc-meaning' title={item.meaning}>
                        {item.meaning}
                      </span>
                    )}
                  </div>
                  <span className='wf-lookup-colloc-action'>
                    {hasSavedStatus ? (
                      <>
                        <span
                          className='wf-lookup-status-dot'
                          data-dot-status={String(savedStatus)}
                        />
                        <span>{WF_STATUS_LABELS[savedStatus]}</span>
                      </>
                    ) : (
                      <span>查看 →</span>
                    )}
                  </span>
                </button>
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
                  className={`wf-lookup-sense-chip ${
                    sense.paused ? 'is-paused' : sense.mastered ? 'is-mastered' : ''
                  }`}
                  title={
                    settings.syncServerEnabled && settings.syncServerUrl
                      ? sense.mastered
                        ? '已掌握 · 点击恢复学习'
                        : '学习中 · 点击标记为已掌握'
                      : sense.meaning
                  }
                  disabled={!settings.syncServerEnabled || !settings.syncServerUrl || saving}
                  onClick={async () => {
                    if (!entry?.stableId) return;
                    if (isHoverPopover) setLookupPinned(true);
                    setSaving(true);
                    try {
                      const res = await toggleAnkiSenseMastered(
                        settings,
                        entry.stableId,
                        sense.stableId,
                        !sense.mastered,
                        entry.normalizedTerm,
                      );
                      if (res.allocation) {
                        const nextSenses = allocationToEntrySenses(res.allocation);
                        await updateEntryAnkiSenses(entry.stableId, nextSenses);
                        setEntry((cur) => (cur ? { ...cur, ankiSenses: nextSenses } : cur));
                        void refreshEntries();
                        setSavedNotice(
                          !sense.mastered
                            ? `已掌握特别义项「${sense.meaning}」`
                            : `已恢复学习「${sense.meaning}」`,
                        );
                      }
                    } finally {
                      setSaving(false);
                    }
                  }}
                >
                  {sense.mastered ? '✓ ' : !sense.paused ? '● ' : ''}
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
            {!ignored && settings.syncServerEnabled && settings.syncServerUrl?.trim() && (
              <div className='wf-lookup-field'>
                <label>配图</label>
                <div className='wf-lookup-media-upload-row'>
                  <button
                    type='button'
                    disabled={mediaBusy}
                    className='wf-lookup-media-upload-btn'
                    onClick={() => triggerImagePicker(mediaItems[0]?.stableId || null)}
                  >
                    {mediaBusy ? (
                      <Loader2 size={13} className='animate-spin' />
                    ) : (
                      <ImagePlus size={13} />
                    )}
                    <span>{mediaItems.length > 0 ? '替换配图' : '上传配图'}</span>
                  </button>
                  <span className='wf-lookup-media-hint'>支持 JPG/PNG/WebP/GIF 或直接粘贴</span>
                </div>
                {mediaItems.length > 0 && (
                  <div className='wf-lookup-media-grid'>
                    {mediaItems.map((m) => {
                      const src = `data:${m.mimeType};base64,${m.dataBase64}`;
                      return (
                        <div key={m.stableId} className='wf-lookup-media-card'>
                          <img
                            src={src}
                            alt={m.filename || '词条配图'}
                            className='wf-lookup-media-img'
                            onClick={() => setLightboxSrc(src)}
                          />
                          <div className='wf-lookup-media-overlay'>
                            <button
                              type='button'
                              disabled={mediaBusy}
                              className='wf-lookup-media-btn'
                              onClick={() => triggerImagePicker(m.stableId)}
                            >
                              替换
                            </button>
                            <button
                              type='button'
                              disabled={mediaBusy}
                              className='wf-lookup-media-btn is-danger'
                              aria-label='删除配图'
                              onClick={() => void handleDeleteMedia(m.stableId)}
                            >
                              <Trash2 size={11} />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
                {mediaError && <div className='wf-lookup-media-error'>{mediaError}</div>}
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

  const lightboxNode = lightboxSrc ? (
    <div
      className='wf-lookup-lightbox'
      role='dialog'
      aria-label='配图预览'
      onClick={(e) => {
        e.stopPropagation();
        setLightboxSrc(null);
      }}
    >
      <img src={lightboxSrc} alt='词条配图预览' />
    </div>
  ) : null;

  if (isHoverPopover) {
    return (
      <>
        {cardBody}
        {lightboxNode}
      </>
    );
  }

  return (
    <>
      <div className='wf-lookup-backdrop' onClick={handleCloseLookup}>
        {cardBody}
      </div>
      {lightboxNode}
    </>
  );
};
