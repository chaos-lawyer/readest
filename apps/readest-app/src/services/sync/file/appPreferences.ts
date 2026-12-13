import type { EnvConfigType } from '@/services/environment';
import { useSettingsStore } from '@/store/settingsStore';
import { useThemeStore } from '@/store/themeStore';
import { useReaderStore } from '@/store/readerStore';
import { getStyles } from '@/utils/style';
import { loadWordFlowSettings } from '@/wordflow/storage';
import { useWordFlowStore } from '@/wordflow/store';
import type { SyncStrategy } from './engine';
import type { FileSyncProvider } from './provider';
import {
  cleanPreferences,
  cleanRegisters,
  syncPreferenceFiles,
  type Preferences,
} from './preferences';

const CHECKPOINT_KEY = 'readest-file-preferences-v1';

export function readPortablePreferences(): Preferences {
  const view = useSettingsStore.getState().settings.globalViewSettings;
  const theme = useThemeStore.getState();
  const flowStore = useWordFlowStore.getState();
  const flow = flowStore.initialized ? flowStore.settings : loadWordFlowSettings();
  return cleanPreferences({
    readerThemeMode: theme.readerThemeMode,
    readerThemeColor: theme.readerThemeColor,
    libraryThemeMode: theme.libraryThemeMode,
    libraryThemeColor: theme.libraryThemeColor,
    uiLanguage: view?.uiLanguage,
    defaultFontSize: view?.defaultFontSize,
    lineHeight: view?.lineHeight,
    showHeader: view?.showHeader,
    showFooter: view?.showFooter,
    showStickyProgressBar: view?.showStickyProgressBar,
    progressStyle: view?.progressStyle,
    wordFlowEnabled: flow.enabled,
    highlightNewWords: flow.highlightNewWords,
    phraseHighlightEnabled: flow.phraseHighlightEnabled,
    lemmaMatchingEnabled: flow.lemmaMatchingEnabled,
    hoverLookupEnabled: flow.hoverLookupEnabled,
    hoverDelayMs: flow.hoverDelayMs,
  });
}

async function applyPortablePreferences(envConfig: EnvConfigType, patch: Preferences) {
  const {
    readerThemeMode,
    readerThemeColor,
    libraryThemeMode,
    libraryThemeColor,
    wordFlowEnabled,
    highlightNewWords,
    phraseHighlightEnabled,
    lemmaMatchingEnabled,
    hoverLookupEnabled,
    hoverDelayMs,
    ...viewPatch
  } = patch;
  const store = useSettingsStore.getState();
  let nextSettings: typeof store.settings | undefined;
  if (Object.keys(viewPatch).length && store.settings.globalViewSettings) {
    const settings = {
      ...store.settings,
      globalViewSettings: { ...store.settings.globalViewSettings, ...viewPatch },
    };
    nextSettings = settings;
    store.setSettings(settings);
    if (viewPatch.uiLanguage !== undefined) store.applyUILanguage(viewPatch.uiLanguage);
    const reader = useReaderStore.getState();
    for (const key of reader.bookKeys) {
      const viewSettings = reader.getViewSettings(key);
      if (!viewSettings?.isGlobal) continue;
      const next = { ...viewSettings, ...viewPatch };
      reader.setViewSettings(key, next);
      reader.getView(key)?.renderer.setStyles?.(getStyles(next));
    }
  }

  const theme = useThemeStore.getState();
  if (readerThemeMode !== undefined) theme.setScopedThemeMode('reader', readerThemeMode);
  if (readerThemeColor !== undefined) theme.setScopedThemeColor('reader', readerThemeColor);
  if (libraryThemeMode !== undefined) theme.setScopedThemeMode('library', libraryThemeMode);
  if (libraryThemeColor !== undefined) theme.setScopedThemeColor('library', libraryThemeColor);

  const flowPatch = {
    ...(wordFlowEnabled !== undefined && { enabled: wordFlowEnabled }),
    ...(highlightNewWords !== undefined && { highlightNewWords }),
    ...(phraseHighlightEnabled !== undefined && { phraseHighlightEnabled }),
    ...(lemmaMatchingEnabled !== undefined && { lemmaMatchingEnabled }),
    ...(hoverLookupEnabled !== undefined && { hoverLookupEnabled }),
    ...(hoverDelayMs !== undefined && { hoverDelayMs }),
  };
  if (Object.keys(flowPatch).length) {
    const flow = useWordFlowStore.getState();
    flow.updateSettings({ ...(!flow.initialized && loadWordFlowSettings()), ...flowPatch });
  }
  if (nextSettings) await store.saveSettings(envConfig, nextSettings);
}

export async function syncAppPreferences(
  envConfig: EnvConfigType,
  provider: FileSyncProvider,
  deviceId: string,
  strategy: SyncStrategy,
): Promise<void> {
  if (useSettingsStore.getState().settings.syncCategories?.settings === false) return;
  const previous = localStorage.getItem(CHECKPOINT_KEY);
  let raw: unknown;
  try {
    raw = previous ? JSON.parse(previous) : null;
  } catch {
    // A damaged local checkpoint is equivalent to a new device.
  }
  const checkpoint = cleanRegisters(raw);
  const next = await syncPreferenceFiles(provider, deviceId, strategy, {
    read: readPortablePreferences,
    apply: (patch) => applyPortablePreferences(envConfig, patch),
    checkpoint,
  });
  localStorage.setItem(CHECKPOINT_KEY, JSON.stringify(next));
}
