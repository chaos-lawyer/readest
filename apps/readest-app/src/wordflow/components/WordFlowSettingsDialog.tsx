'use client';

import { Download, Loader2, RefreshCw, Server, Upload, X } from 'lucide-react';
import React, { useRef, useState } from 'react';
import { useWordFlowStore } from '../store';
import { extractSyncServerConfig, testSyncServerConnection } from '../syncServer';

export const WordFlowSettingsDialog: React.FC = () => {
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

  const fileInputRef = useRef<HTMLInputElement>(null);
  const [serverStatus, setServerStatus] = useState('');
  const [testingServer, setTestingServer] = useState(false);
  const [localMsg, setLocalMsg] = useState('');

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
              <span>高亮未收录新词</span>
              <input
                type='checkbox'
                className='toggle toggle-primary toggle-sm'
                checked={settings.highlightNewWords}
                onChange={(e) => updateSettings({ highlightNewWords: e.target.checked })}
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
