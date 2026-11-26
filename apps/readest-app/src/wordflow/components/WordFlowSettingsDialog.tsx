'use client';

import {
  Cloud,
  Download,
  HardDrive,
  Languages,
  Layers,
  Loader2,
  RefreshCw,
  Server,
  Upload,
  X,
} from 'lucide-react';
import React, { useRef, useState } from 'react';
import { extractAnkiConfig, testAnkiConnection } from '../ankiSync';
import { testNasDictionaryConnection } from '../dictionary';
import { testSentenceTranslation } from '../sentenceTranslation';
import { useWordFlowStore } from '../store';
import { testWebDavConnection } from '../webdavSync';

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
  const connectGDrive = useWordFlowStore((s) => s.connectGDrive);
  const connectGDriveWithToken = useWordFlowStore((s) => s.connectGDriveWithToken);
  const disconnectGDrive = useWordFlowStore((s) => s.disconnectGDrive);
  const syncGDriveNow = useWordFlowStore((s) => s.syncGDriveNow);
  const syncWebDavNow = useWordFlowStore((s) => s.syncWebDavNow);
  const syncAnkiNow = useWordFlowStore((s) => s.syncAnkiNow);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const [clientIdDraft, setClientIdDraft] = useState(settings.gdriveClientId);
  const [manualToken, setManualToken] = useState('');
  const [showManualToken, setShowManualToken] = useState(false);
  const [webdavStatus, setWebdavStatus] = useState('');
  const [testingWebdav, setTestingWebdav] = useState(false);
  const [ankiStatus, setAnkiStatus] = useState('');
  const [testingAnki, setTestingAnki] = useState(false);
  const [showAnkiAuth, setShowAnkiAuth] = useState(false);
  const [transStatus, setTransStatus] = useState('');
  const [testingTrans, setTestingTrans] = useState(false);
  const [nasStatus, setNasStatus] = useState('');
  const [testingNas, setTestingNas] = useState(false);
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
      setLocalMsg(`已导出 ${backup.entries.length} 个词条（兼容 Chrome 扩展 v5 格式）`);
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

  const handleConnectGDrive = async () => {
    setLocalMsg('');
    try {
      await connectGDrive(clientIdDraft || settings.gdriveClientId);
    } catch (err) {
      setLocalMsg(err instanceof Error ? err.message : 'Google Drive 授权失败');
    }
  };

  const handleConnectManualToken = async () => {
    setLocalMsg('');
    try {
      await connectGDriveWithToken(manualToken);
      setManualToken('');
      setShowManualToken(false);
    } catch (err) {
      setLocalMsg(err instanceof Error ? err.message : 'Token 验证失败');
    }
  };

  const handleSyncGDrive = async () => {
    setLocalMsg('');
    try {
      await syncGDriveNow();
    } catch (err) {
      setLocalMsg(err instanceof Error ? err.message : 'Google Drive 同步失败');
    }
  };

  const handleTestWebDav = async () => {
    setTestingWebdav(true);
    setWebdavStatus('');
    try {
      const res = await testWebDavConnection({
        url: settings.webdavUrl,
        username: settings.webdavUsername,
        password: settings.webdavPassword,
      });
      setWebdavStatus(res.message);
    } finally {
      setTestingWebdav(false);
    }
  };

  const handleSyncWebDav = async () => {
    setLocalMsg('');
    try {
      await syncWebDavNow();
    } catch (err) {
      setLocalMsg(err instanceof Error ? err.message : 'WebDAV 同步失败');
    }
  };

  const handleTestAnki = async () => {
    setTestingAnki(true);
    setAnkiStatus('');
    try {
      const res = await testAnkiConnection(extractAnkiConfig(settings));
      setAnkiStatus(res.message);
    } finally {
      setTestingAnki(false);
    }
  };

  const handleSyncAnki = async () => {
    setLocalMsg('');
    try {
      await syncAnkiNow();
    } catch (err) {
      setLocalMsg(err instanceof Error ? err.message : 'Anki 同步失败');
    }
  };

  const handleTestTranslation = async () => {
    setTestingTrans(true);
    setTransStatus('');
    try {
      const res = await testSentenceTranslation(settings);
      setTransStatus(res.message);
    } finally {
      setTestingTrans(false);
    }
  };

  const handleTestNas = async () => {
    setTestingNas(true);
    setNasStatus('');
    try {
      const res = await testNasDictionaryConnection(settings.nasDictUrl, settings.nasDictToken);
      setNasStatus(res.message);
    } finally {
      setTestingNas(false);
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
        <div className='flex items-center justify-between border-b border-base-300 pb-3'>
          <div>
            <h2 className='text-base font-bold'>WordFlow 阅读词库</h2>
            <p className='text-base-content/60 text-xs'>本地已收录 {entriesCount} 个词条</p>
          </div>
          <button
            type='button'
            className='btn btn-ghost btn-xs btn-circle'
            onClick={() => setSettingsOpen(false)}
          >
            <X size={16} />
          </button>
        </div>

        <div className='mt-3 space-y-4 text-sm'>
          {/* Toggles */}
          <div className='space-y-2'>
            <label className='flex cursor-pointer items-center justify-between'>
              <span>启用 WordFlow 高亮与点词查义</span>
              <input
                type='checkbox'
                className='toggle toggle-primary toggle-sm'
                checked={settings.enabled}
                onChange={(e) => updateSettings({ enabled: e.target.checked })}
              />
            </label>
            <label className='flex cursor-pointer items-center justify-between'>
              <span className='text-xs opacity-80'>蓝色高亮未收录英文生词</span>
              <input
                type='checkbox'
                className='toggle toggle-sm'
                checked={settings.highlightNewWords}
                onChange={(e) => updateSettings({ highlightNewWords: e.target.checked })}
              />
            </label>
            <label className='flex cursor-pointer items-center justify-between'>
              <span className='text-xs opacity-80'>桌面端鼠标悬浮自动查词（无需点击）</span>
              <input
                type='checkbox'
                className='toggle toggle-sm'
                checked={settings.hoverLookupEnabled}
                onChange={(e) => updateSettings({ hoverLookupEnabled: e.target.checked })}
              />
            </label>
          </div>

          {/* JSON Backup Import / Export */}
          <div className='border-base-300 space-y-2 border-t pt-3'>
            <div className='text-xs font-semibold'>JSON 备份互通（兼容 Chrome 扩展 v5）</div>
            <div className='flex gap-2'>
              <button
                type='button'
                className='btn btn-outline btn-xs flex-1 gap-1'
                onClick={() => fileInputRef.current?.click()}
              >
                <Upload size={13} />
                导入 JSON
              </button>
              <button
                type='button'
                className='btn btn-outline btn-xs flex-1 gap-1'
                onClick={() => void handleExport()}
              >
                <Download size={13} />
                导出 JSON
              </button>
              <input
                ref={fileInputRef}
                type='file'
                accept='application/json,.json'
                className='hidden'
                onChange={(e) => void handleImportFile(e)}
              />
            </div>
          </div>

          {/* WebDAV Sync (Recommended) */}
          <div className='border-base-300 space-y-2 border-t pt-3'>
            <div className='flex items-center gap-1.5 text-xs font-semibold'>
              <HardDrive size={14} />
              <span>WebDAV 双向同步（推荐：群晖 NAS / 坚果云）</span>
            </div>
            <div className='space-y-2'>
              <input
                type='url'
                value={settings.webdavUrl}
                onChange={(e) => updateSettings({ webdavUrl: e.target.value })}
                placeholder='目录地址，如 https://nas:5006/wordflow'
                className='input input-bordered input-xs w-full'
              />
              <div className='flex gap-2'>
                <input
                  type='text'
                  value={settings.webdavUsername}
                  onChange={(e) => updateSettings({ webdavUsername: e.target.value })}
                  placeholder='用户名'
                  className='input input-bordered input-xs flex-1'
                />
                <input
                  type='password'
                  value={settings.webdavPassword}
                  onChange={(e) => updateSettings({ webdavPassword: e.target.value })}
                  placeholder='密码 / 应用密码'
                  className='input input-bordered input-xs flex-1'
                />
              </div>
              {settings.webdavLastSync && (
                <div className='text-base-content/60 text-[11px]'>
                  上次同步：{new Date(settings.webdavLastSync).toLocaleString()}
                </div>
              )}
              <div className='flex gap-2'>
                <button
                  type='button'
                  disabled={testingWebdav || isSyncing}
                  className='btn btn-outline btn-xs'
                  onClick={() => void handleTestWebDav()}
                >
                  {testingWebdav ? '测试中...' : '测试连接'}
                </button>
                <button
                  type='button'
                  disabled={isSyncing || !settings.webdavUrl.trim()}
                  className='btn btn-primary btn-xs flex-1 gap-1.5'
                  onClick={() => void handleSyncWebDav()}
                >
                  {isSyncing ? (
                    <Loader2 size={13} className='animate-spin' />
                  ) : (
                    <RefreshCw size={13} />
                  )}
                  立即同步 WebDAV
                </button>
              </div>
              {webdavStatus && <div className='text-xs opacity-75'>{webdavStatus}</div>}
            </div>
          </div>

          {/* Anki Sync (AnkiConnect) */}
          <div className='border-base-300 space-y-2 border-t pt-3'>
            <div className='flex items-center justify-between'>
              <span className='flex items-center gap-1.5 text-xs font-semibold'>
                <Layers size={14} />
                Anki 同步（WordFlow Card）
              </span>
              <button
                type='button'
                className='btn btn-ghost btn-xs text-[11px]'
                onClick={() => setShowAnkiAuth((v) => !v)}
              >
                {showAnkiAuth ? '收起鉴权' : '认证 / Key'}
              </button>
            </div>
            <div className='space-y-2'>
              <div className='flex gap-2'>
                <input
                  type='url'
                  value={settings.ankiConnectUrl}
                  onChange={(e) => updateSettings({ ankiConnectUrl: e.target.value })}
                  placeholder='http://127.0.0.1:8765'
                  className='input input-bordered input-xs flex-1'
                />
                <input
                  type='text'
                  value={settings.ankiDeckName}
                  onChange={(e) => updateSettings({ ankiDeckName: e.target.value })}
                  placeholder='牌组名 (WordFlow)'
                  className='input input-bordered input-xs w-28'
                />
              </div>
              {showAnkiAuth && (
                <div className='space-y-1.5'>
                  <div className='flex gap-2'>
                    <input
                      type='text'
                      value={settings.ankiBasicAuthUser}
                      onChange={(e) => updateSettings({ ankiBasicAuthUser: e.target.value })}
                      placeholder='Basic Auth 用户名（可选）'
                      className='input input-bordered input-xs flex-1'
                    />
                    <input
                      type='password'
                      value={settings.ankiBasicAuthPass}
                      onChange={(e) => updateSettings({ ankiBasicAuthPass: e.target.value })}
                      placeholder='Basic Auth 密码'
                      className='input input-bordered input-xs flex-1'
                    />
                  </div>
                  <input
                    type='password'
                    value={settings.ankiApiKey}
                    onChange={(e) => updateSettings({ ankiApiKey: e.target.value })}
                    placeholder='AnkiConnect API Key（可选）'
                    className='input input-bordered input-xs w-full'
                  />
                </div>
              )}
              <label className='flex cursor-pointer items-center justify-between'>
                <span className='text-xs opacity-80'>标词保存时自动静默同步到 Anki</span>
                <input
                  type='checkbox'
                  className='toggle toggle-xs'
                  checked={settings.ankiAutoSyncEnabled}
                  onChange={(e) => updateSettings({ ankiAutoSyncEnabled: e.target.checked })}
                />
              </label>
              <label className='flex cursor-pointer items-center justify-between'>
                <span className='text-xs opacity-80'>同步后触发 AnkiWeb 云同步</span>
                <input
                  type='checkbox'
                  className='toggle toggle-xs'
                  checked={settings.ankiAutoWebSync}
                  onChange={(e) => updateSettings({ ankiAutoWebSync: e.target.checked })}
                />
              </label>
              {settings.ankiLastSync && (
                <div className='text-base-content/60 text-[11px]'>
                  上次同步：{new Date(settings.ankiLastSync).toLocaleString()}
                </div>
              )}
              <div className='flex gap-2'>
                <button
                  type='button'
                  disabled={testingAnki || isSyncing}
                  className='btn btn-outline btn-xs'
                  onClick={() => void handleTestAnki()}
                >
                  {testingAnki ? '测试中...' : '测试连接'}
                </button>
                <button
                  type='button'
                  disabled={isSyncing || !settings.ankiConnectUrl.trim()}
                  className='btn btn-primary btn-xs flex-1 gap-1.5'
                  onClick={() => void handleSyncAnki()}
                >
                  {isSyncing ? (
                    <Loader2 size={13} className='animate-spin' />
                  ) : (
                    <RefreshCw size={13} />
                  )}
                  立即同步至 Anki
                </button>
              </div>
              {ankiStatus && <div className='text-xs opacity-75'>{ankiStatus}</div>}
            </div>
          </div>

          {/* Google Drive Sync */}
          <div className='border-base-300 space-y-2 border-t pt-3'>
            <div className='flex items-center gap-1.5 text-xs font-semibold'>
              <Cloud size={14} />
              <span>Google Drive 双向同步</span>
            </div>
            {settings.gdriveAccessToken ? (
              <div className='bg-base-200/70 space-y-2 rounded-lg p-2.5 text-xs'>
                <div className='flex items-center justify-between'>
                  <span className='truncate font-medium'>
                    已连接：{settings.gdriveEmail || 'Google Drive'}
                  </span>
                  <button
                    type='button'
                    className='btn btn-ghost btn-xs text-error'
                    onClick={disconnectGDrive}
                  >
                    断开
                  </button>
                </div>
                {settings.gdriveLastSync && (
                  <div className='text-base-content/60 text-[11px]'>
                    上次同步：{new Date(settings.gdriveLastSync).toLocaleString()}
                  </div>
                )}
                <button
                  type='button'
                  disabled={isSyncing}
                  className='btn btn-primary btn-xs w-full gap-1.5'
                  onClick={() => void handleSyncGDrive()}
                >
                  {isSyncing ? (
                    <Loader2 size={13} className='animate-spin' />
                  ) : (
                    <RefreshCw size={13} />
                  )}
                  立即与 Google Drive 合并同步
                </button>
              </div>
            ) : (
              <div className='space-y-2'>
                <input
                  type='text'
                  value={clientIdDraft}
                  onChange={(e) => setClientIdDraft(e.target.value)}
                  placeholder='输入同 GCP 项目下的 Google OAuth Client ID'
                  className='input input-bordered input-xs w-full'
                />
                <div className='flex gap-2'>
                  <button
                    type='button'
                    disabled={isSyncing}
                    className='btn btn-primary btn-xs flex-1'
                    onClick={() => void handleConnectGDrive()}
                  >
                    授权连接 Google Drive
                  </button>
                  <button
                    type='button'
                    className='btn btn-ghost btn-xs'
                    onClick={() => setShowManualToken((v) => !v)}
                  >
                    手动 Token
                  </button>
                </div>
                {showManualToken && (
                  <div className='flex gap-1.5'>
                    <input
                      type='password'
                      value={manualToken}
                      onChange={(e) => setManualToken(e.target.value)}
                      placeholder='粘贴 Google OAuth Access Token'
                      className='input input-bordered input-xs flex-1'
                    />
                    <button
                      type='button'
                      disabled={isSyncing}
                      className='btn btn-secondary btn-xs'
                      onClick={() => void handleConnectManualToken()}
                    >
                      验证
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Sentence Auto Translation */}
          <div className='border-base-300 space-y-2 border-t pt-3'>
            <div className='flex items-center justify-between'>
              <span className='flex items-center gap-1.5 text-xs font-semibold'>
                <Languages size={14} />
                例句自动翻译（仅保存新例句时触发）
              </span>
              <input
                type='checkbox'
                className='toggle toggle-xs'
                checked={settings.sentenceTranslationEnabled}
                onChange={(e) => updateSettings({ sentenceTranslationEnabled: e.target.checked })}
              />
            </div>
            {settings.sentenceTranslationEnabled && (
              <div className='space-y-2'>
                <select
                  value={settings.sentenceTranslationProvider}
                  onChange={(e) =>
                    updateSettings({
                      sentenceTranslationProvider: e.target.value as 'google' | 'ai',
                    })
                  }
                  className='select select-bordered select-xs w-full'
                >
                  <option value='google'>Google 翻译（免配置）</option>
                  <option value='ai'>AI 翻译（OpenAI 兼容接口）</option>
                </select>
                {settings.sentenceTranslationProvider === 'ai' && (
                  <div className='space-y-1.5'>
                    <input
                      type='url'
                      value={settings.aiTranslationUrl}
                      onChange={(e) => updateSettings({ aiTranslationUrl: e.target.value })}
                      placeholder='Base URL，例如 https://api.openai.com/v1'
                      className='input input-bordered input-xs w-full'
                    />
                    <div className='flex gap-2'>
                      <input
                        type='password'
                        value={settings.aiTranslationApiKey}
                        onChange={(e) => updateSettings({ aiTranslationApiKey: e.target.value })}
                        placeholder='API Key'
                        className='input input-bordered input-xs flex-1'
                      />
                      <input
                        type='text'
                        value={settings.aiTranslationModel}
                        onChange={(e) => updateSettings({ aiTranslationModel: e.target.value })}
                        placeholder='gpt-4o-mini'
                        className='input input-bordered input-xs w-28'
                      />
                    </div>
                  </div>
                )}
                <div className='flex items-center justify-between gap-2'>
                  <button
                    type='button'
                    disabled={testingTrans}
                    className='btn btn-outline btn-xs'
                    onClick={() => void handleTestTranslation()}
                  >
                    {testingTrans ? '测试中...' : '测试例句翻译'}
                  </button>
                  {transStatus && (
                    <span className='truncate text-xs opacity-75'>{transStatus}</span>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* NAS Dictionary */}
          <div className='border-base-300 space-y-2 border-t pt-3'>
            <div className='flex items-center justify-between'>
              <span className='flex items-center gap-1.5 text-xs font-semibold'>
                <Server size={14} />
                NAS 词典服务（可选）
              </span>
              <input
                type='checkbox'
                className='toggle toggle-xs'
                checked={settings.nasDictEnabled}
                onChange={(e) => updateSettings({ nasDictEnabled: e.target.checked })}
              />
            </div>
            {settings.nasDictEnabled && (
              <div className='space-y-2'>
                <input
                  type='url'
                  value={settings.nasDictUrl}
                  onChange={(e) => updateSettings({ nasDictUrl: e.target.value })}
                  placeholder='例如 http://192.168.1.10:8787'
                  className='input input-bordered input-xs w-full'
                />
                <input
                  type='password'
                  value={settings.nasDictToken}
                  onChange={(e) => updateSettings({ nasDictToken: e.target.value })}
                  placeholder='API Bearer Token（可选）'
                  className='input input-bordered input-xs w-full'
                />
                <div className='flex items-center justify-between gap-2'>
                  <button
                    type='button'
                    disabled={testingNas}
                    className='btn btn-outline btn-xs'
                    onClick={() => void handleTestNas()}
                  >
                    {testingNas ? '测试中...' : '测试 NAS 连接'}
                  </button>
                  {nasStatus && <span className='text-xs opacity-75'>{nasStatus}</span>}
                </div>
              </div>
            )}
          </div>

          {(localMsg || syncMessage) && (
            <div className='bg-base-200 rounded-lg p-2 text-xs'>{localMsg || syncMessage}</div>
          )}
        </div>
      </div>
    </div>
  );
};
