'use client';

import { create } from 'zustand';
import {
  extractAnkiConfig,
  syncAllEntriesToAnki,
  syncEntryToAnki,
  type BatchAnkiSyncResult,
} from './ankiSync';
import { authenticateGDrive, getGDriveUserEmail, syncWithGoogleDrive } from './gdriveSync';
import { syncWithWebDav } from './webdavSync';
import { normalizeTerm } from './normalization';
import { translateSentence } from './sentenceTranslation';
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
  connectGDrive: (clientId: string) => Promise<string>;
  connectGDriveWithToken: (token: string) => Promise<string>;
  disconnectGDrive: () => void;
  syncGDriveNow: () => Promise<{ syncedAt: string; entryCount: number }>;
  syncWebDavNow: () => Promise<{ syncedAt: string; entryCount: number; remoteFound: boolean }>;
  syncAnkiNow: () => Promise<BatchAnkiSyncResult>;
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
    const { entry: saved, savedContext, contextNeedsTranslation } = await saveWordEntry(input);
    await get().refreshEntries();
    const { settings } = get();
    const shouldTranslate =
      settings.sentenceTranslationEnabled && savedContext && contextNeedsTranslation;

    if (shouldTranslate) {
      void (async () => {
        try {
          const translated = await translateSentence(savedContext.sentence, settings);
          if (translated) {
            await updateContextTranslation(
              savedContext.stableId,
              savedContext.sentence,
              translated,
            );
            set((state) => ({ entriesVersion: state.entriesVersion + 1 }));
          }
        } catch (err) {
          console.warn('Background sentence translation failed:', err);
        } finally {
          const latestSettings = get().settings;
          if (latestSettings.ankiAutoSyncEnabled && latestSettings.ankiConnectUrl?.trim()) {
            void syncEntryToAnki(saved, extractAnkiConfig(latestSettings), {
              triggerWebSync: true,
            }).catch((err) => console.warn('Silent Anki sync skipped:', err));
          }
        }
      })();
    } else if (settings.ankiAutoSyncEnabled && settings.ankiConnectUrl?.trim()) {
      void syncEntryToAnki(saved, extractAnkiConfig(settings), { triggerWebSync: true }).catch(
        (err) => console.warn('Silent Anki sync skipped:', err),
      );
    }
    return saved;
  },

  exportJsonBackup: async () => {
    return exportBackupV5();
  },

  importJsonBackup: async (raw) => {
    const summary = await importBackupV5(raw);
    await get().refreshEntries();
    set({ syncMessage: `已导入 ${summary.entries} 个词条、${summary.contexts} 条例句` });
    return summary;
  },

  connectGDrive: async (clientId) => {
    set({ isSyncing: true, syncMessage: '正在打开 Google 授权...' });
    try {
      const { token, email } = await authenticateGDrive(clientId);
      get().updateSettings({
        gdriveClientId: clientId.trim(),
        gdriveAccessToken: token,
        gdriveEmail: email,
      });
      set({ isSyncing: false, syncMessage: `已连接 Google Drive (${email})` });
      return email;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Google Drive 授权失败';
      set({ isSyncing: false, syncMessage: msg });
      throw err;
    }
  },

  connectGDriveWithToken: async (token) => {
    const trimmed = token.trim();
    if (!trimmed) throw new Error('请粘贴有效的 Access Token');
    set({ isSyncing: true, syncMessage: '正在验证 Token...' });
    try {
      const email = await getGDriveUserEmail(trimmed);
      get().updateSettings({
        gdriveAccessToken: trimmed,
        gdriveEmail: email,
      });
      set({ isSyncing: false, syncMessage: `已连接 Google Drive (${email})` });
      return email;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Token 验证失败';
      set({ isSyncing: false, syncMessage: msg });
      throw err;
    }
  },

  disconnectGDrive: () => {
    get().updateSettings({
      gdriveAccessToken: '',
      gdriveEmail: '',
    });
    set({ syncMessage: '已断开 Google Drive 连接' });
  },

  syncGDriveNow: async () => {
    const { gdriveAccessToken } = get().settings;
    set({ isSyncing: true, syncMessage: '正在与 Google Drive 合并同步...' });
    try {
      const result = await syncWithGoogleDrive(gdriveAccessToken);
      await get().refreshEntries();
      get().updateSettings({ gdriveLastSync: result.syncedAt });
      set({
        isSyncing: false,
        syncMessage: `同步完成，当前共 ${result.entryCount} 个词条`,
      });
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Google Drive 同步失败';
      set({ isSyncing: false, syncMessage: msg });
      throw err;
    }
  },

  syncWebDavNow: async () => {
    const { webdavUrl, webdavUsername, webdavPassword } = get().settings;
    set({ isSyncing: true, syncMessage: '正在与 WebDAV 合并同步...' });
    try {
      const result = await syncWithWebDav({
        url: webdavUrl,
        username: webdavUsername,
        password: webdavPassword,
      });
      await get().refreshEntries();
      get().updateSettings({ webdavLastSync: result.syncedAt });
      set({
        isSyncing: false,
        syncMessage: `WebDAV 同步完成，当前共 ${result.entryCount} 个词条`,
      });
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'WebDAV 同步失败';
      set({ isSyncing: false, syncMessage: msg });
      throw err;
    }
  },

  syncAnkiNow: async () => {
    const { settings } = get();
    set({ isSyncing: true, syncMessage: '正在同步至 Anki...' });
    try {
      const result = await syncAllEntriesToAnki(extractAnkiConfig(settings));
      await get().refreshEntries();
      get().updateSettings({ ankiLastSync: result.syncedAt });
      const summary = `Anki 同步完成：新增 ${result.added}、更新 ${result.updated}、暂停 ${result.suspended}${
        result.failed > 0 ? `，失败 ${result.failed}（${result.firstError}）` : ''
      }`;
      set({ isSyncing: false, syncMessage: summary });
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Anki 同步失败';
      set({ isSyncing: false, syncMessage: msg });
      throw err;
    }
  },
}));
