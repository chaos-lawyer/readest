'use client';

import { Download, Loader2, Palette, RefreshCw, Server, Upload, Volume2, X } from 'lucide-react';
import React, { useEffect, useRef, useState } from 'react';
import { useEnv } from '@/context/EnvContext';
import { useTranslation } from '@/hooks/useTranslation';
import { useReaderStore } from '@/store/readerStore';
import { useSettingsStore } from '@/store/settingsStore';
import { useThemeStore } from '@/store/themeStore';
import { setSystemUIVisibility } from '@/utils/bridge';
import { eventDispatcher } from '@/utils/event';
import { useWordFlowStore } from '../store';
import { extractSyncServerConfig, testSyncServerConnection } from '../syncServer';
import {
  getReadestTtsPrefs,
  setReadestTtsPrefs,
  type ReadestTtsAccent,
  type ReadestTtsPrefs,
  type ReadestTtsSpeed,
} from '../ttsPlayer';
import { DEFAULT_WORDFLOW_COLORS } from '../types';

const PRESET_NAMES: Record<string, string> = {
  classic: '经典高亮',
  editorial: '纸墨书卷',
  morandi: '莫兰迪柔色',
  vivid: '荧光标记',
  ocean: '静谧森林',
  custom: '自定义配色',
};

export const WordFlowSettingsDialog: React.FC = () => {
  const _ = useTranslation();
  const { appService } = useEnv();
  const isOpen = useWordFlowStore((s) => s.isSettingsOpen);
  const setSettingsOpen = useWordFlowStore((s) => s.setSettingsOpen);
  const settings = useWordFlowStore((s) => s.settings);
  const entriesCount = useWordFlowStore((s) => s.entriesCount);
  const isSyncing = useWordFlowStore((s) => s.isSyncing);
  const syncMessage = useWordFlowStore((s) => s.syncMessage);
  const updateSettings = useWordFlowStore((s) => s.updateSettings);
  const exportJsonBackup = useWordFlowStore((s) => s.exportJsonBackup);
  const importJsonBackup = useWordFlowStore((s) => s.importJsonBackup);
  const syncServerNow = useWordFlowStore((s) => s.syncServerNow);
  const syncColorsFromServer = useWordFlowStore((s) => s.syncColorsFromServer);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const [serverStatus, setServerStatus] = useState('');
  const [testingServer, setTestingServer] = useState(false);
  const [syncingColors, setSyncingColors] = useState(false);
  const [colorMsg, setColorMsg] = useState('');
  const [localMsg, setLocalMsg] = useState('');
  const [ttsPrefs, setTtsPrefs] = useState<ReadestTtsPrefs>(() => getReadestTtsPrefs());

  useEffect(() => {
    if (!isOpen) return;
    setTtsPrefs(getReadestTtsPrefs());
    const handleNativeKeyDown = (event: CustomEvent) => {
      if (event.detail?.keyName !== 'Back') return false;
      (document.activeElement as HTMLElement | null)?.blur?.();
      setSettingsOpen(false);
      if (appService?.isMobileApp) {
        const apply = () => {
          const { hoveredBookKey } = useReaderStore.getState();
          const { settings: appSettings } = useSettingsStore.getState();
          const { isDarkMode, systemUIAlwaysHidden, dismissSystemUI } = useThemeStore.getState();
          const visible = Boolean(
            (!!hoveredBookKey || !!appSettings.alwaysShowStatusBar) && !systemUIAlwaysHidden,
          );
          if (!visible) {
            void setSystemUIVisibility({ visible: false, darkMode: isDarkMode });
            dismissSystemUI();
          }
        };
        apply();
        window.setTimeout(apply, 180);
        window.setTimeout(apply, 420);
      }
      return true;
    };
    eventDispatcher.onSync('native-key-down', handleNativeKeyDown);
    return () => {
      eventDispatcher.offSync('native-key-down', handleNativeKeyDown);
    };
  }, [isOpen, setSettingsOpen, appService?.isMobileApp]);

  if (!isOpen) return null;

  const handleExport = async () => {
    try {
      const backup = await exportJsonBackup();
      const json = JSON.stringify(backup, null, 2);
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `wordflow-readest-backup-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setLocalMsg(`已导出 ${backup.entries.length} 个词条（兼容 WordFlow v5 格式）`);
    } catch (err) {
      setLocalMsg(err instanceof Error ? err.message : '导出失败');
    }
  };

  const handleImportFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      const summary = await importJsonBackup(text);
      setLocalMsg(`导入成功：${summary.entries} 词条，${summary.contexts} 例句`);
    } catch (err) {
      setLocalMsg(err instanceof Error ? err.message : '导入失败');
    }
  };

  const handleTestServer = async () => {
    setTestingServer(true);
    setServerStatus('');
    try {
      const res = await testSyncServerConnection(extractSyncServerConfig(settings));
      setServerStatus(res.message);
    } finally {
      setTestingServer(false);
    }
  };

  const handleSyncServer = async () => {
    setLocalMsg('');
    try {
      await syncServerNow();
    } catch (err) {
      setLocalMsg(err instanceof Error ? err.message : '服务端同步失败');
    }
  };

  const handleSyncColors = async () => {
    setSyncingColors(true);
    setColorMsg('');
    try {
      const ok = await syncColorsFromServer();
      setColorMsg(ok ? '已从服务端同步最新配色' : '同步配色失败，请先检查服务端地址与认证');
    } finally {
      setSyncingColors(false);
    }
  };

  const activeColors = settings.colors || DEFAULT_WORDFLOW_COLORS;
  const presetLabel =
    PRESET_NAMES[settings.colorPreset || 'classic'] || settings.colorPreset || '经典高亮';

  return (
    <div
      className='fixed inset-0 z-50 flex items-end justify-center bg-black/40 sm:items-center sm:p-4'
      onClick={() => setSettingsOpen(false)}
    >
      <div
        className='bg-base-100 text-base-content border-base-300 max-h-[86vh] w-full max-w-md overflow-y-auto rounded-t-2xl border p-4 shadow-2xl sm:rounded-2xl'
        onClick={(e) => e.stopPropagation()}
      >
        <div className='border-base-300 flex items-center justify-between border-b pb-3'>
          <div>
            <h2 className='text-base font-bold'>WordFlow 阅读词库</h2>
            <p className='text-base-content/60 text-xs'>本地已收录 {entriesCount} 个词条</p>
          </div>
          <button
            type='button'
            className='btn btn-ghost btn-xs btn-circle'
            onClick={() => setSettingsOpen(false)}
            aria-label='关闭'
          >
            <X size={16} />
          </button>
        </div>

        <div className='mt-4 space-y-4'>
          {/* Reading toggles */}
          <div className='bg-base-200/50 space-y-2.5 rounded-xl p-3'>
            <label className='flex cursor-pointer items-center justify-between text-sm'>
              <span>开启阅读生词高亮</span>
              <input
                type='checkbox'
                className='toggle toggle-primary toggle-sm'
                checked={settings.enabled}
                onChange={(e) => updateSettings({ enabled: e.target.checked })}
              />
            </label>
            <label className='flex cursor-pointer items-center justify-between text-sm'>
              <span>{_('Highlight Saved Phrases')}</span>
              <input
                type='checkbox'
                className='toggle toggle-primary toggle-sm'
                checked={settings.phraseHighlightEnabled}
                onChange={(e) => updateSettings({ phraseHighlightEnabled: e.target.checked })}
              />
            </label>
            <label className='flex cursor-pointer items-center justify-between text-sm'>
              <span>高亮未收录新词</span>
              <input
                type='checkbox'
                className='toggle toggle-primary toggle-sm'
                checked={settings.highlightNewWords}
                onChange={(e) => updateSettings({ highlightNewWords: e.target.checked })}
              />
            </label>
            <label className='flex cursor-pointer items-center justify-between text-sm'>
              <span>多形态词汇归并（时态/复数/比较级）</span>
              <input
                type='checkbox'
                className='toggle toggle-primary toggle-sm'
                checked={settings.lemmaMatchingEnabled !== false}
                onChange={(e) => updateSettings({ lemmaMatchingEnabled: e.target.checked })}
              />
            </label>
            <label className='flex cursor-pointer items-center justify-between text-sm'>
              <span>桌面端悬浮自动查词</span>
              <input
                type='checkbox'
                className='toggle toggle-primary toggle-sm'
                checked={settings.hoverLookupEnabled}
                onChange={(e) => updateSettings({ hoverLookupEnabled: e.target.checked })}
              />
            </label>
          </div>

          {/* Example TTS preferences */}
          <div className='bg-base-200/50 space-y-2.5 rounded-xl p-3'>
            <div className='flex items-center gap-1.5 text-sm font-semibold'>
              <Volume2 size={15} />
              <span>例句朗读</span>
            </div>
            <div className='flex items-center justify-between text-sm'>
              <span>发音口音</span>
              <div className='join'>
                {(
                  [
                    ['en-US', '美音'],
                    ['en-GB', '英音'],
                  ] as const satisfies ReadonlyArray<readonly [ReadestTtsAccent, string]>
                ).map(([acc, label]) => (
                  <button
                    key={acc}
                    type='button'
                    className={`btn btn-xs join-item ${ttsPrefs.accent === acc ? 'btn-primary' : 'btn-ghost bg-base-100'}`}
                    onClick={() => setTtsPrefs(setReadestTtsPrefs({ accent: acc }))}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
            <div className='flex items-center justify-between text-sm'>
              <span>朗读语速</span>
              <div className='join'>
                {(
                  [
                    ['normal', '正常'],
                    ['slow', '慢速'],
                  ] as const satisfies ReadonlyArray<readonly [ReadestTtsSpeed, string]>
                ).map(([spd, label]) => (
                  <button
                    key={spd}
                    type='button'
                    className={`btn btn-xs join-item ${ttsPrefs.speed === spd ? 'btn-primary' : 'btn-ghost bg-base-100'}`}
                    onClick={() => setTtsPrefs(setReadestTtsPrefs({ speed: spd }))}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Unified WordFlow Sync Server */}
          <div className='border-base-300 space-y-2.5 rounded-xl border p-3'>
            <div className='flex items-center justify-between'>
              <div className='flex items-center gap-1.5 text-sm font-semibold'>
                <Server size={15} />
                <span>WordFlow 同步服务端</span>
              </div>
              <input
                type='checkbox'
                className='toggle toggle-primary toggle-sm'
                checked={settings.syncServerEnabled}
                onChange={(e) => updateSettings({ syncServerEnabled: e.target.checked })}
                title='启用服务端同步与词典代理'
              />
            </div>
            <p className='text-base-content/60 text-xs leading-relaxed'>
              统一连接自建 sync-server 完成增量同步与 NAS 词典代理查词；Anki 同步、例句翻译、NAS
              词典与学习中心均在服务端统一配置。
            </p>

            <input
              type='text'
              className='input input-bordered input-sm w-full'
              placeholder='服务端地址 (如 https://wordflow.example.com)'
              value={settings.syncServerUrl}
              onChange={(e) => updateSettings({ syncServerUrl: e.target.value })}
            />
            <input
              type='password'
              className='input input-bordered input-sm w-full'
              placeholder='服务端 API Token (WORDFLOW_SYNC_TOKEN)'
              value={settings.syncServerApiToken}
              onChange={(e) => updateSettings({ syncServerApiToken: e.target.value })}
            />

            <div className='grid grid-cols-2 gap-2'>
              <input
                type='text'
                className='input input-bordered input-sm w-full'
                placeholder='Lucky 基本认证用户 (可选)'
                value={settings.syncServerBasicAuthUser}
                onChange={(e) => updateSettings({ syncServerBasicAuthUser: e.target.value })}
              />
              <input
                type='password'
                className='input input-bordered input-sm w-full'
                placeholder='Lucky 基本认证密码 (可选)'
                value={settings.syncServerBasicAuthPass}
                onChange={(e) => updateSettings({ syncServerBasicAuthPass: e.target.value })}
              />
            </div>

            <div className='flex flex-wrap gap-2 pt-1'>
              <button
                type='button'
                className='btn btn-sm btn-outline flex-1'
                disabled={testingServer}
                onClick={handleTestServer}
              >
                {testingServer ? <Loader2 size={14} className='animate-spin' /> : '测试连接'}
              </button>
              <button
                type='button'
                className='btn btn-sm btn-primary flex-1'
                disabled={isSyncing}
                onClick={handleSyncServer}
              >
                {isSyncing ? (
                  <Loader2 size={14} className='animate-spin' />
                ) : (
                  <RefreshCw size={14} />
                )}
                <span>立即同步</span>
              </button>
            </div>

            {settings.syncServerLastSync && (
              <p className='text-base-content/60 text-xs'>
                上次同步：{new Date(settings.syncServerLastSync).toLocaleString()}
              </p>
            )}
            {serverStatus && <p className='text-info text-xs'>{serverStatus}</p>}
            {syncMessage && <p className='text-success text-xs'>{syncMessage}</p>}
          </div>

          {/* Server-managed level colors */}
          <div className='border-base-300 space-y-2 rounded-xl border p-3'>
            <div className='flex items-center justify-between'>
              <div className='flex items-center gap-1.5 text-sm font-semibold'>
                <Palette size={15} />
                <span>词汇等级配色（服务端同步）</span>
              </div>
              <span className='badge badge-ghost badge-xs'>{presetLabel}</span>
            </div>
            <p className='text-base-content/60 text-xs leading-relaxed'>
              配色在 WordFlow 服务端 Web 设置中统一配置，同步词库或启动时自动拉取。
            </p>
            <div className='flex flex-wrap gap-1.5'>
              {(
                [
                  ['learning', '1 生词'],
                  ['recognized', '2 模糊'],
                  ['familiar', '3 熟悉'],
                  ['known', '4 已知'],
                  ['new', '未收录'],
                ] as const
              ).map(([key, label]) => (
                <span
                  key={key}
                  className='rounded px-2 py-0.5 text-xs font-medium'
                  style={{ backgroundColor: activeColors[key] }}
                >
                  {label}
                </span>
              ))}
            </div>
            <div className='flex items-center gap-2 pt-0.5'>
              <button
                type='button'
                className='btn btn-xs btn-outline'
                disabled={syncingColors || !settings.syncServerUrl?.trim()}
                onClick={() => void handleSyncColors()}
              >
                {syncingColors ? <Loader2 size={12} className='animate-spin' /> : '拉取服务端配色'}
              </button>
              {colorMsg && <span className='text-base-content/70 text-xs'>{colorMsg}</span>}
            </div>
          </div>

          {/* Local JSON backup / restore */}
          <div className='border-base-300 space-y-2 rounded-xl border p-3'>
            <div className='text-sm font-semibold'>本地 JSON 备份与恢复</div>
            <div className='flex gap-2'>
              <button
                type='button'
                className='btn btn-sm btn-outline flex-1'
                onClick={handleExport}
              >
                <Download size={14} />
                <span>导出 JSON</span>
              </button>
              <button
                type='button'
                className='btn btn-sm btn-outline flex-1'
                onClick={() => fileInputRef.current?.click()}
              >
                <Upload size={14} />
                <span>导入 JSON</span>
              </button>
              <input
                ref={fileInputRef}
                type='file'
                accept='application/json,.json'
                className='hidden'
                onChange={handleImportFile}
              />
            </div>
            {localMsg && <p className='text-base-content/70 text-xs'>{localMsg}</p>}
          </div>
        </div>
      </div>
    </div>
  );
};
