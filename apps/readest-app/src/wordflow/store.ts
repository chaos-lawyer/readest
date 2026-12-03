'use client';

import { create } from 'zustand';
import { getLemmaCandidates, resolveCanonicalLemma } from './lemmatizer';
import { normalizeTerm } from './normalization';
import {
  exportBackupV5,
  getAllEntries,
  importBackupV5,
  loadWordFlowSettings,
  saveWordEntry,
  saveWordFlowSettings,
  type ImportSummary,
  type SaveWordInput,
} from './storage';
import { extractSyncServerConfig, fetchServerColors, syncWithServer } from './syncServer';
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
  syncServerNow: () => Promise<{ syncedAt: string; pushedEntries: number; pulledEntries: number }>;
  syncColorsFromServer: () => Promise<boolean>;
}

let initPromise: Promise<void> | null = null;

function pickHigherStatus(
  current: WordFlowStatus | undefined,
  incoming: WordFlowStatus,
): WordFlowStatus {
  if (current === undefined) return incoming;
  if (current === WF_STATUS.IGNORED && incoming !== WF_STATUS.IGNORED) return incoming;
  if (incoming === WF_STATUS.IGNORED && current !== WF_STATUS.IGNORED) return current;
  return incoming > current ? incoming : current;
}

export function buildStatusMaps(entries: WordFlowEntry[]): {
  statusMap: Map<string, WordFlowStatus>;
  lemmaStatusMap: Map<string, WordFlowStatus>;
} {
  const statusMap = new Map<string, WordFlowStatus>();
  const lemmaStatusMap = new Map<string, WordFlowStatus>();

  for (const entry of entries) {
    const key = normalizeTerm(entry.normalizedTerm);
    if (!key) continue;
    statusMap.set(key, entry.status);

    if (!entry.exactOnly && !key.includes(' ')) {
      const lemmaKey = normalizeTerm(entry.lemma) || resolveCanonicalLemma(key);
      if (lemmaKey) {
        lemmaStatusMap.set(lemmaKey, pickHigherStatus(lemmaStatusMap.get(lemmaKey), entry.status));
      }
    }
  }

  for (const entry of entries) {
    if (Array.isArray(entry.forms)) {
      for (const f of entry.forms) {
        const fk = normalizeTerm(f);
        if (fk && !statusMap.has(fk)) statusMap.set(fk, entry.status);
      }
    }
  }

  return { statusMap, lemmaStatusMap };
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
      const settings = loadWordFlowSettings();
      let entries: WordFlowEntry[] = [];
      try {
        entries = await getAllEntries();
      } catch (err) {
        console.warn('WordFlow IndexedDB init failed:', err);
      }
      const { statusMap, lemmaStatusMap } = buildStatusMaps(entries);
      set((state) => ({
        initialized: true,
        settings,
        statusMap,
        lemmaStatusMap,
        entriesCount: entries.length,
        entriesVersion: state.entriesVersion + 1,
      }));
      if (settings.syncServerEnabled && settings.syncServerUrl?.trim()) {
        void get().syncColorsFromServer();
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
    const { statusMap, lemmaStatusMap } = buildStatusMaps(entries);
    set((state) => ({
      statusMap,
      lemmaStatusMap,
      entriesCount: entries.length,
      entriesVersion: state.entriesVersion + 1,
    }));
  },

  updateSettings: (patch) => {
    set((state) => {
      const next = { ...state.settings, ...patch };
      saveWordFlowSettings(next);
      return {
        settings: next,
        entriesVersion: state.entriesVersion + 1,
      };
    });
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
    const { entry: saved } = await saveWordEntry({
      ...input,
      lemmaMatchingEnabled:
        input.lemmaMatchingEnabled ?? get().settings.lemmaMatchingEnabled !== false,
    });
    await get().refreshEntries();
    return saved;
  },

  exportJsonBackup: async () => exportBackupV5(),

  importJsonBackup: async (raw) => {
    const summary = await importBackupV5(raw);
    await get().refreshEntries();
    set({ syncMessage: `已导入 ${summary.entries} 个词条、${summary.contexts} 条例句` });
    return summary;
  },

  syncServerNow: async () => {
    const { settings } = get();
    if (!settings.syncServerUrl?.trim()) {
      throw new Error('请先填写 WordFlow 服务端地址');
    }
    set({ isSyncing: true, syncMessage: '正在与 WordFlow 服务端增量同步...' });
    try {
      const result = await syncWithServer(extractSyncServerConfig(settings));
      get().updateSettings({
        syncServerLastSync: result.syncedAt,
        ...(result.colors ? { colors: result.colors } : {}),
        ...(result.colorPreset ? { colorPreset: result.colorPreset } : {}),
      });
      await get().refreshEntries();
      set({
        isSyncing: false,
        syncMessage: `同步完成：推送 ${result.pushedEntries} 条，拉取 ${result.pulledEntries} 条`,
      });
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : '服务端同步失败';
      set({ isSyncing: false, syncMessage: msg });
      throw err;
    }
  },

  syncColorsFromServer: async () => {
    const { settings } = get();
    if (!settings.syncServerUrl?.trim()) return false;
    const res = await fetchServerColors(extractSyncServerConfig(settings));
    if (!res) return false;
    get().updateSettings({ colors: res.colors, colorPreset: res.preset });
    return true;
  },
}));
