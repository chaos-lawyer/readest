'use client';

import { create } from 'zustand';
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
import { extractSyncServerConfig, syncWithServer } from './syncServer';
import type {
  ActiveLookupRequest,
  WordFlowBackupV5,
  WordFlowEntry,
  WordFlowSettings,
  WordFlowStatus,
} from './types';

interface WordFlowState {
  initialized: boolean;
  settings: WordFlowSettings;
  statusMap: Map<string, WordFlowStatus>;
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
}

let initPromise: Promise<void> | null = null;

function buildStatusMap(entries: WordFlowEntry[]): Map<string, WordFlowStatus> {
  const map = new Map<string, WordFlowStatus>();
  for (const entry of entries) {
    const key = normalizeTerm(entry.normalizedTerm);
    if (key) map.set(key, entry.status);
    if (entry.lemma) {
      const lemmaKey = normalizeTerm(entry.lemma);
      if (lemmaKey && !map.has(lemmaKey)) map.set(lemmaKey, entry.status);
    }
    if (Array.isArray(entry.forms)) {
      for (const f of entry.forms) {
        const fk = normalizeTerm(f);
        if (fk && !map.has(fk)) map.set(fk, entry.status);
      }
    }
  }
  return map;
}

export const useWordFlowStore = create<WordFlowState>((set, get) => ({
  initialized: false,
  settings: loadWordFlowSettings(),
  statusMap: new Map(),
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
      set((state) => ({
        initialized: true,
        settings,
        statusMap: buildStatusMap(entries),
        entriesCount: entries.length,
        entriesVersion: state.entriesVersion + 1,
      }));
    })();
    try {
      await initPromise;
    } finally {
      initPromise = null;
    }
  },

  refreshEntries: async () => {
    const entries = await getAllEntries();
    set((state) => ({
      statusMap: buildStatusMap(entries),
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
    const { entry: saved } = await saveWordEntry(input);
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
      get().updateSettings({ syncServerLastSync: result.syncedAt });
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
}));
