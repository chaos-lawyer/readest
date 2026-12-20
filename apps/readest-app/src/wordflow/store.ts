'use client';

import { create } from 'zustand';
import { getLemmaCandidates, resolveCanonicalLemma } from './lemmatizer';
import { normalizeTerm } from './normalization';
import { updatePhraseIndex, type PhraseIndex } from './phraseIndex';
import {
  exportBackupV5,
  getAllEntries,
  importBackupV5,
  loadWordFlowSettings,
  saveWordEntry,
  saveWordFlowSettings,
  updateContextTranslation,
  type ImportSummary,
  type SaveWordInput,
} from './storage';
import {
  extractSyncServerConfig,
  fetchServerColors,
  syncWithServer,
  translateSentenceViaServer,
} from './syncServer';
import {
  WF_STATUS,
  type ActiveLookupRequest,
  type WordFlowBackupV5,
  type WordFlowEntry,
  type WordFlowSettings,
  type WordFlowStatus,
} from './types';

interface WordFlowState {
  initialized: boolean;
  settings: WordFlowSettings;
  statusMap: Map<string, WordFlowStatus>;
  lemmaStatusMap: Map<string, WordFlowStatus>;
  senseHintSet: Set<string>;
  lemmaSenseHintSet: Set<string>;
  phraseIndex: PhraseIndex;
  entriesCount: number;
  entriesVersion: number;
  activeLookup: ActiveLookupRequest | null;
  isLookupPinned: boolean;
  isLookupHovered: boolean;
  isSettingsOpen: boolean;
  isSyncing: boolean;
  syncMessage: string;

  init: () => Promise<void>;
  refreshEntries: () => Promise<void>;
  updateSettings: (patch: Partial<WordFlowSettings>) => void;
  toggleEnabled: () => void;
  openLookup: (req: ActiveLookupRequest) => void;
  closeLookup: () => void;
  setLookupPinned: (pinned: boolean) => void;
  setLookupHovered: (hovered: boolean) => void;
  setSettingsOpen: (open: boolean) => void;
  saveWord: (input: SaveWordInput) => Promise<WordFlowEntry>;
  exportJsonBackup: () => Promise<WordFlowBackupV5>;
  importJsonBackup: (raw: string | WordFlowBackupV5) => Promise<ImportSummary>;
  syncServerNow: (options?: { silent?: boolean }) => Promise<{
    syncedAt: string;
    pushedEntries: number;
    pulledEntries: number;
  }>;
  triggerAutoSync: (options?: { immediate?: boolean }) => void;
  syncColorsFromServer: () => Promise<boolean>;
}

const AUTO_SYNC_DEBOUNCE_MS = 3_000;
const AUTO_SYNC_INTERVAL_MS = 5 * 60 * 1_000;
const AUTO_SYNC_FOREGROUND_THROTTLE_MS = 30_000;

let initPromise: Promise<void> | null = null;
let autoSyncTimer: ReturnType<typeof setTimeout> | null = null;
let autoSyncListenersRegistered = false;
let syncInFlight = false;
let pendingFollowUpSync = false;
let lastAutoSyncAttemptAt = 0;

function canAutoSync(settings: WordFlowSettings): boolean {
  return Boolean(settings.enabled && settings.syncServerEnabled && settings.syncServerUrl?.trim());
}

function ensureAutoSyncListeners(trigger: (opts?: { immediate?: boolean }) => void): void {
  if (autoSyncListenersRegistered || typeof window === 'undefined') return;
  autoSyncListenersRegistered = true;

  window.setInterval(() => {
    if (document.visibilityState === 'visible') {
      trigger({ immediate: true });
    }
  }, AUTO_SYNC_INTERVAL_MS);

  document.addEventListener('visibilitychange', () => {
    if (
      document.visibilityState === 'visible' &&
      Date.now() - lastAutoSyncAttemptAt >= AUTO_SYNC_FOREGROUND_THROTTLE_MS
    ) {
      trigger({ immediate: true });
    }
  });

  window.addEventListener('online', () => {
    trigger({ immediate: true });
  });
}

function pickHigherStatus(
  current: WordFlowStatus | undefined,
  incoming: WordFlowStatus,
): WordFlowStatus {
  if (current === undefined) return incoming;
  if (current === WF_STATUS.IGNORED && incoming !== WF_STATUS.IGNORED) return incoming;
  if (incoming === WF_STATUS.IGNORED && current !== WF_STATUS.IGNORED) return current;
  return incoming > current ? incoming : current;
}

function hasActiveLearningSense(entry: WordFlowEntry): boolean {
  return Boolean(
    entry.status === WF_STATUS.KNOWN &&
      Array.isArray(entry.ankiSenses) &&
      entry.ankiSenses.some((s) => !s.paused && !s.mastered && s.contextStableIds.length > 0),
  );
}

export function buildStatusMaps(entries: WordFlowEntry[]): {
  statusMap: Map<string, WordFlowStatus>;
  lemmaStatusMap: Map<string, WordFlowStatus>;
  senseHintSet: Set<string>;
  lemmaSenseHintSet: Set<string>;
} {
  const statusMap = new Map<string, WordFlowStatus>();
  const lemmaStatusMap = new Map<string, WordFlowStatus>();
  const senseHintSet = new Set<string>();
  const lemmaSenseHintSet = new Set<string>();

  for (const entry of entries) {
    const key = normalizeTerm(entry.normalizedTerm);
    if (!key) continue;
    statusMap.set(key, entry.status);
    const activeSense = hasActiveLearningSense(entry);
    if (activeSense) senseHintSet.add(key);

    if (!entry.exactOnly && !key.includes(' ')) {
      const lemmaKey = normalizeTerm(entry.lemma) || resolveCanonicalLemma(key);
      if (lemmaKey) {
        lemmaStatusMap.set(lemmaKey, pickHigherStatus(lemmaStatusMap.get(lemmaKey), entry.status));
        if (activeSense) lemmaSenseHintSet.add(lemmaKey);
      }
    }
  }

  for (const entry of entries) {
    if (Array.isArray(entry.forms)) {
      const activeSense = hasActiveLearningSense(entry);
      for (const f of entry.forms) {
        const fk = normalizeTerm(f);
        if (fk && !statusMap.has(fk)) {
          statusMap.set(fk, entry.status);
          if (activeSense) senseHintSet.add(fk);
        }
      }
    }
  }

  return { statusMap, lemmaStatusMap, senseHintSet, lemmaSenseHintSet };
}

export function hasTermSenseHint(
  rawTerm: string,
  statusMap: Map<string, WordFlowStatus>,
  senseHintSet: Set<string>,
  lemmaSenseHintSet: Set<string>,
  lemmaMatchingEnabled = true,
): boolean {
  const term = normalizeTerm(rawTerm);
  if (!term || term.includes(' ')) return false;
  if (statusMap.has(term)) return senseHintSet.has(term);
  if (!lemmaMatchingEnabled) return false;
  if (lemmaSenseHintSet.has(term)) return true;
  const candidates = getLemmaCandidates(term).filter((item) => item.confidence !== 'low');
  for (const candidate of candidates) {
    if (statusMap.has(candidate.lemma)) return senseHintSet.has(candidate.lemma);
    if (lemmaSenseHintSet.has(candidate.lemma)) return true;
  }
  return false;
}

export function resolveTermStatus(
  rawTerm: string,
  statusMap: Map<string, WordFlowStatus>,
  lemmaStatusMap: Map<string, WordFlowStatus>,
  lemmaMatchingEnabled = true,
): WordFlowStatus {
  const term = normalizeTerm(rawTerm);
  if (!term) return WF_STATUS.UNSAVED_NEW;

  const exact = statusMap.get(term);
  if (exact !== undefined) return exact;

  if (!lemmaMatchingEnabled || term.includes(' ')) {
    return WF_STATUS.UNSAVED_NEW;
  }

  const candidates = getLemmaCandidates(term).filter((item) => item.confidence !== 'low');
  for (const candidate of candidates) {
    const baseStatus = statusMap.get(candidate.lemma);
    if (baseStatus !== undefined) return baseStatus;
  }

  const selfFamily = lemmaStatusMap.get(term);
  if (selfFamily !== undefined) return selfFamily;

  for (const candidate of candidates) {
    const familyStatus = lemmaStatusMap.get(candidate.lemma);
    if (familyStatus !== undefined) return familyStatus;
  }

  return WF_STATUS.UNSAVED_NEW;
}

export const useWordFlowStore = create<WordFlowState>((set, get) => ({
  initialized: false,
  settings: loadWordFlowSettings(),
  statusMap: new Map(),
  lemmaStatusMap: new Map(),
  senseHintSet: new Set(),
  lemmaSenseHintSet: new Set(),
  phraseIndex: updatePhraseIndex([]),
  entriesCount: 0,
  entriesVersion: 0,
  activeLookup: null,
  isLookupPinned: false,
  isLookupHovered: false,
  isSettingsOpen: false,
  isSyncing: false,
  syncMessage: '',

  init: async () => {
    if (get().initialized) return;
    if (initPromise) return initPromise;
    initPromise = (async () => {
      const initialSettings = get().settings;
      const savedSettings = loadWordFlowSettings();
      let entries: WordFlowEntry[] = [];
      try {
        entries = await getAllEntries();
      } catch (err) {
        console.warn('WordFlow IndexedDB init failed:', err);
      }
      const { statusMap, lemmaStatusMap, senseHintSet, lemmaSenseHintSet } =
        buildStatusMaps(entries);
      set((state) => ({
        initialized: true,
        settings: state.settings === initialSettings ? savedSettings : state.settings,
        statusMap,
        lemmaStatusMap,
        senseHintSet,
        lemmaSenseHintSet,
        phraseIndex: updatePhraseIndex(entries, state.phraseIndex),
        entriesCount: entries.length,
        entriesVersion: state.entriesVersion + 1,
      }));
      ensureAutoSyncListeners((opts) => get().triggerAutoSync(opts));
      const { settings } = get();
      if (settings.syncServerEnabled && settings.syncServerUrl?.trim()) {
        void get().syncColorsFromServer();
        get().triggerAutoSync({ immediate: true });
      }
    })();
    try {
      await initPromise;
    } finally {
      initPromise = null;
    }
  },

  refreshEntries: async () => {
    const entries = await getAllEntries();
    const { statusMap, lemmaStatusMap, senseHintSet, lemmaSenseHintSet } = buildStatusMaps(entries);
    set((state) => ({
      statusMap,
      lemmaStatusMap,
      senseHintSet,
      lemmaSenseHintSet,
      phraseIndex: updatePhraseIndex(entries, state.phraseIndex),
      entriesCount: entries.length,
      entriesVersion: state.entriesVersion + 1,
    }));
  },

  updateSettings: (patch) => {
    const prev = get().settings;
    set((state) => {
      const next = { ...state.settings, ...patch };
      saveWordFlowSettings(next);
      return {
        settings: next,
        entriesVersion: state.entriesVersion + 1,
      };
    });
    const next = get().settings;
    if (
      canAutoSync(next) &&
      (!canAutoSync(prev) || patch.syncServerUrl !== undefined || patch.syncServerEnabled === true)
    ) {
      get().triggerAutoSync({ immediate: true });
    }
  },

  toggleEnabled: () => {
    const current = get().settings.enabled;
    get().updateSettings({ enabled: !current });
  },

  openLookup: (req) => set({ activeLookup: req, isLookupPinned: false }),
  closeLookup: () => set({ activeLookup: null, isLookupPinned: false, isLookupHovered: false }),
  setLookupPinned: (pinned) => set({ isLookupPinned: pinned }),
  setLookupHovered: (hovered) => set({ isLookupHovered: hovered }),
  setSettingsOpen: (open) => set({ isSettingsOpen: open }),

  saveWord: async (input) => {
    const {
      entry: saved,
      savedContext,
      contextNeedsTranslation,
    } = await saveWordEntry({
      ...input,
      lemmaMatchingEnabled:
        input.lemmaMatchingEnabled ?? get().settings.lemmaMatchingEnabled !== false,
      maxContexts: input.maxContexts ?? get().settings.maxContextsPerWord ?? 3,
    });
    await get().refreshEntries();

    const currentSettings = get().settings;
    if (
      saved.status !== WF_STATUS.IGNORED &&
      contextNeedsTranslation &&
      savedContext &&
      savedContext.sentence.trim() &&
      canAutoSync(currentSettings)
    ) {
      const ctxId = savedContext.stableId;
      const ctxSentence = savedContext.sentence;
      const focusTerm = saved.displayForm || saved.normalizedTerm;
      void translateSentenceViaServer(extractSyncServerConfig(currentSettings), {
        text: ctxSentence,
        focusTerm,
        contextStableId: ctxId,
      })
        .then(async (translated) => {
          if (!translated) return;
          const updatedCtx = await updateContextTranslation(ctxId, ctxSentence, translated);
          if (updatedCtx) {
            set((state) => ({ entriesVersion: state.entriesVersion + 1 }));
            get().triggerAutoSync();
          }
        })
        .catch(() => {});
    }

    get().triggerAutoSync();
    return saved;
  },

  exportJsonBackup: async () => exportBackupV5(),

  importJsonBackup: async (raw) => {
    const summary = await importBackupV5(raw);
    await get().refreshEntries();
    set({ syncMessage: `已导入 ${summary.entries} 个词条、${summary.contexts} 条例句` });
    get().triggerAutoSync();
    return summary;
  },

  triggerAutoSync: (options) => {
    const { settings } = get();
    if (!canAutoSync(settings)) return;

    if (syncInFlight) {
      pendingFollowUpSync = true;
      return;
    }

    if (autoSyncTimer) {
      clearTimeout(autoSyncTimer);
      autoSyncTimer = null;
    }

    const run = () => {
      autoSyncTimer = null;
      if (!canAutoSync(get().settings)) return;
      if (syncInFlight) {
        pendingFollowUpSync = true;
        return;
      }
      void get()
        .syncServerNow({ silent: true })
        .catch((err) => {
          console.warn('[WordFlow] auto-sync failed:', err);
        });
    };

    if (options?.immediate) {
      run();
    } else {
      autoSyncTimer = setTimeout(run, AUTO_SYNC_DEBOUNCE_MS);
    }
  },

  syncServerNow: async (options) => {
    const silent = options?.silent === true;
    const { settings } = get();
    if (!settings.syncServerUrl?.trim()) {
      throw new Error('请先填写 WordFlow 服务端地址');
    }
    if (syncInFlight) {
      pendingFollowUpSync = true;
      return { syncedAt: settings.syncServerLastSync || '', pushedEntries: 0, pulledEntries: 0 };
    }
    syncInFlight = true;
    lastAutoSyncAttemptAt = Date.now();
    if (!silent) {
      set({ isSyncing: true, syncMessage: '正在与 WordFlow 服务端增量同步...' });
    } else {
      set({ isSyncing: true });
    }
    try {
      const result = await syncWithServer(extractSyncServerConfig(settings));
      const nextPatch: Partial<WordFlowSettings> = {
        syncServerLastSync: result.syncedAt,
        ...(result.colors ? { colors: result.colors } : {}),
        ...(result.colorPreset ? { colorPreset: result.colorPreset } : {}),
        ...(result.accentTheme
          ? { accentTheme: result.accentTheme, accentTokens: result.accentTokens ?? null }
          : {}),
        ...(result.maxContextsPerWord ? { maxContextsPerWord: result.maxContextsPerWord } : {}),
      };
      set((state) => {
        const next = { ...state.settings, ...nextPatch };
        saveWordFlowSettings(next);
        return { settings: next };
      });
      await get().refreshEntries();
      set({
        isSyncing: false,
        ...(!silent || result.pushedEntries > 0 || result.pulledEntries > 0
          ? {
              syncMessage: `同步完成：推送 ${result.pushedEntries} 条，拉取 ${result.pulledEntries} 条`,
            }
          : {}),
      });
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : '服务端同步失败';
      set({
        isSyncing: false,
        ...(!silent ? { syncMessage: msg } : {}),
      });
      throw err;
    } finally {
      syncInFlight = false;
      if (pendingFollowUpSync) {
        pendingFollowUpSync = false;
        get().triggerAutoSync();
      }
    }
  },

  syncColorsFromServer: async () => {
    const { settings } = get();
    if (!settings.syncServerUrl?.trim()) return false;
    const res = await fetchServerColors(extractSyncServerConfig(settings));
    if (!res) return false;
    get().updateSettings({
      colors: res.colors,
      colorPreset: res.preset,
      ...(res.accent ? { accentTheme: res.accent, accentTokens: res.accentTokens ?? null } : {}),
    });
    return true;
  },
}));
