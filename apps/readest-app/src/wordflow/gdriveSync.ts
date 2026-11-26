import { isTauriAppPlatform } from '@/services/environment';
import { exportBackupV5, importBackupV5 } from './storage';
import type { WordFlowBackupV5 } from './types';

const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.appdata';
const USERINFO_SCOPE = 'https://www.googleapis.com/auth/userinfo.email';
const BACKUP_FILENAME = 'wordflow_backup.json';

async function gdriveFetch(url: string, init?: RequestInit): Promise<Response> {
  if (isTauriAppPlatform()) {
    try {
      const mod = await import('@tauri-apps/plugin-http');
      return await mod.fetch(url, init);
    } catch {
      // Fallback to native fetch
    }
  }
  return fetch(url, init);
}

export async function getGDriveUserEmail(token: string): Promise<string> {
  const res = await gdriveFetch('https://www.googleapis.com/oauth2/v2/userinfo', {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    throw new Error(`Google 授权已失效 (HTTP ${res.status})，请重新授权`);
  }
  const data = (await res.json()) as { email?: string };
  return data.email || 'Google User';
}

/**
 * Authenticate with Google Drive using Tauri local OAuth server (Windows/macOS/Linux)
 * or browser popup flow (Web). Android users can also paste an access token or
 * authorize through system browser when loopback redirect is configured in GCP.
 */
export async function authenticateGDrive(
  clientId: string,
): Promise<{ token: string; email: string }> {
  const trimmedClientId = clientId.trim();
  if (!trimmedClientId) {
    throw new Error('请先填写 Google OAuth Client ID');
  }

  const scopes = encodeURIComponent(`${DRIVE_SCOPE} ${USERINFO_SCOPE}`);

  if (isTauriAppPlatform()) {
    const { start, cancel, onUrl } = await import('@fabianlars/tauri-plugin-oauth');
    const { openUrl } = await import('@tauri-apps/plugin-opener');

    let port: number | null = null;
    try {
      port = await start();
      const redirectUri = `http://127.0.0.1:${port}`;
      const authUrl =
        `https://accounts.google.com/o/oauth2/v2/auth?` +
        `client_id=${encodeURIComponent(trimmedClientId)}` +
        `&response_type=token` +
        `&redirect_uri=${encodeURIComponent(redirectUri)}` +
        `&scope=${scopes}`;

      const token = await new Promise<string>((resolve, reject) => {
        const timeout = setTimeout(() => {
          reject(new Error('Google 授权超时，请重试'));
        }, 120_000);

        void onUrl((callbackUrl) => {
          try {
            const parsed = new URL(callbackUrl);
            const hashParams = new URLSearchParams(parsed.hash.replace(/^#/, ''));
            const queryParams = parsed.searchParams;
            const accessToken = hashParams.get('access_token') || queryParams.get('access_token');
            const error = hashParams.get('error') || queryParams.get('error');
            if (accessToken) {
              clearTimeout(timeout);
              resolve(accessToken);
            } else if (error) {
              clearTimeout(timeout);
              reject(new Error(`Google OAuth 错误: ${error}`));
            }
          } catch (err) {
            clearTimeout(timeout);
            reject(err instanceof Error ? err : new Error('无法解析 OAuth 回调'));
          }
        });

        void openUrl(authUrl).catch((err) => {
          clearTimeout(timeout);
          reject(err instanceof Error ? err : new Error('无法打开浏览器进行授权'));
        });
      });

      const email = await getGDriveUserEmail(token);
      return { token, email };
    } finally {
      if (port !== null) {
        await cancel(port).catch(() => undefined);
      }
    }
  }

  // Web fallback: popup window returning hash fragment to current origin
  const redirectUri = `${window.location.origin}/`;
  const authUrl =
    `https://accounts.google.com/o/oauth2/v2/auth?` +
    `client_id=${encodeURIComponent(trimmedClientId)}` +
    `&response_type=token` +
    `&redirect_uri=${encodeURIComponent(redirectUri)}` +
    `&scope=${scopes}`;

  const popup = window.open(authUrl, 'wordflow-gdrive-auth', 'width=500,height=640');
  if (!popup) {
    throw new Error('浏览器拦截了授权弹窗，请允许弹窗或手动粘贴 Access Token');
  }

  const token = await new Promise<string>((resolve, reject) => {
    const timer = setInterval(() => {
      if (popup.closed) {
        clearInterval(timer);
        reject(new Error('已取消 Google Drive 授权'));
        return;
      }
      try {
        if (popup.location.origin === window.location.origin && popup.location.hash) {
          const params = new URLSearchParams(popup.location.hash.replace(/^#/, ''));
          const accessToken = params.get('access_token');
          const err = params.get('error');
          if (accessToken || err) {
            clearInterval(timer);
            popup.close();
            if (accessToken) resolve(accessToken);
            else reject(new Error(`OAuth 错误: ${err}`));
          }
        }
      } catch {
        // Cross-origin while user is on accounts.google.com
      }
    }, 300);
  });

  const email = await getGDriveUserEmail(token);
  return { token, email };
}

async function findBackupFile(token: string): Promise<{ id: string } | null> {
  const url = `https://www.googleapis.com/drive/v3/files?spaces=appDataFolder&q=name='${BACKUP_FILENAME}' and trashed=false`;
  const res = await gdriveFetch(url, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    throw new Error(`查询 Drive 备份失败 (HTTP ${res.status})`);
  }
  const data = (await res.json()) as { files?: Array<{ id: string }> };
  return data.files && data.files.length > 0 ? data.files[0]! : null;
}

async function downloadBackup(token: string): Promise<WordFlowBackupV5 | null> {
  const file = await findBackupFile(token);
  if (!file) return null;
  const res = await gdriveFetch(`https://www.googleapis.com/drive/v3/files/${file.id}?alt=media`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    throw new Error(`下载 Drive 备份失败 (HTTP ${res.status})`);
  }
  return (await res.json()) as WordFlowBackupV5;
}

async function uploadBackup(token: string, backupData: WordFlowBackupV5): Promise<void> {
  const existingFile = await findBackupFile(token);
  const jsonString = JSON.stringify(backupData, null, 2);

  if (existingFile) {
    const res = await gdriveFetch(
      `https://www.googleapis.com/upload/drive/v3/files/${existingFile.id}?uploadType=media`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: jsonString,
      },
    );
    if (!res.ok) throw new Error(`更新 Drive 备份失败 (HTTP ${res.status})`);
    return;
  }

  const boundary = `wordflow_boundary_${Date.now()}`;
  const metadata = JSON.stringify({
    name: BACKUP_FILENAME,
    parents: ['appDataFolder'],
  });
  const body =
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${metadata}\r\n` +
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${jsonString}\r\n` +
    `--${boundary}--`;

  const res = await gdriveFetch(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': `multipart/related; boundary=${boundary}`,
      },
      body,
    },
  );
  if (!res.ok) throw new Error(`创建 Drive 备份失败 (HTTP ${res.status})`);
}

/**
 * Two-way merge sync with Google Drive appDataFolder (`wordflow_backup.json`),
 * fully compatible with WordFlow Chrome Extension.
 */
export async function syncWithGoogleDrive(
  token: string,
): Promise<{ syncedAt: string; entryCount: number }> {
  if (!token.trim()) {
    throw new Error('Google Drive 未连接，请先授权');
  }

  const remoteBackup = await downloadBackup(token);
  if (remoteBackup) {
    await importBackupV5(remoteBackup);
  }
  const canonical = await exportBackupV5();
  await uploadBackup(token, canonical);

  return {
    syncedAt: new Date().toISOString(),
    entryCount: canonical.entries.length,
  };
}
