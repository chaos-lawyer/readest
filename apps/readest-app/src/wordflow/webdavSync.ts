import { isTauriAppPlatform } from '@/services/environment';
import { exportBackupV5, importBackupV5 } from './storage';
import type { WordFlowBackupV5 } from './types';

const BACKUP_FILENAME = 'wordflow_backup.json';
const WEBDAV_TIMEOUT_MS = 15_000;

export interface WebDavConfig {
  url: string;
  username?: string;
  password?: string;
}

async function webdavFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), WEBDAV_TIMEOUT_MS);
  try {
    if (isTauriAppPlatform()) {
      try {
        const mod = await import('@tauri-apps/plugin-http');
        return await mod.fetch(url, { ...init, signal: controller.signal });
      } catch {
        // Fallback to browser fetch
      }
    }
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export function resolveWebDavFileUrl(rawUrl: string): { fileUrl: string; dirUrl: string } {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!trimmed) {
    throw new Error('请先填写 WebDAV 地址');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('WebDAV 地址格式无效，需以 http:// 或 https:// 开头');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('WebDAV 地址仅支持 http:// 或 https://');
  }

  // Jianguoyun forbids PUTting files directly under /dav root; route into /dav/WordFlow automatically.
  const pathname = parsed.pathname.replace(/\/+$/, '');
  if (
    parsed.hostname.toLowerCase() === 'dav.jianguoyun.com' &&
    (pathname === '' || pathname === '/dav')
  ) {
    const dirUrl = `${parsed.origin}/dav/WordFlow`;
    return {
      fileUrl: `${dirUrl}/${BACKUP_FILENAME}`,
      dirUrl,
    };
  }

  if (trimmed.toLowerCase().endsWith('.json')) {
    const lastSlash = trimmed.lastIndexOf('/');
    const dirUrl = lastSlash > parsed.origin.length ? trimmed.slice(0, lastSlash) : parsed.origin;
    return { fileUrl: trimmed, dirUrl };
  }
  return {
    fileUrl: `${trimmed}/${BACKUP_FILENAME}`,
    dirUrl: trimmed,
  };
}

export function buildWebDavAuthHeaders(username = '', password = ''): Record<string, string> {
  const user = username.trim();
  if (!user && !password) return {};
  const bytes = new TextEncoder().encode(`${user}:${password}`);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return { Authorization: `Basic ${btoa(binary)}` };
}

export async function testWebDavConnection(
  config: WebDavConfig,
): Promise<{ ok: boolean; message: string }> {
  let fileUrl: string;
  let dirUrl: string;
  try {
    ({ fileUrl, dirUrl } = resolveWebDavFileUrl(config.url));
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : 'WebDAV 地址无效' };
  }

  const headers = buildWebDavAuthHeaders(config.username, config.password);
  try {
    const res = await webdavFetch(dirUrl, {
      method: 'PROPFIND',
      headers: { ...headers, Depth: '0' },
    });
    if (res.status === 401 || res.status === 403) {
      return { ok: false, message: `认证失败 (HTTP ${res.status})，请检查账号和密码` };
    }
    if (res.ok || res.status === 207) {
      return { ok: true, message: 'WebDAV 连接正常' };
    }
    if (res.status === 404) {
      // Directory doesn't exist yet; try HEAD on fileUrl or inform user it will be created on sync
      return { ok: true, message: '服务器可达，首次同步时将自动创建目录与备份文件' };
    }
    if (res.status === 405) {
      // Some servers disallow PROPFIND; fallback to HEAD on fileUrl
      const headRes = await webdavFetch(fileUrl, { method: 'HEAD', headers });
      if (headRes.status === 401 || headRes.status === 403) {
        return { ok: false, message: `认证失败 (HTTP ${headRes.status})` };
      }
      if (headRes.ok || headRes.status === 404) {
        return { ok: true, message: 'WebDAV 连接正常' };
      }
      return { ok: false, message: `连接异常 (HTTP ${headRes.status})` };
    }
    return { ok: false, message: `连接失败 (HTTP ${res.status})` };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : '无法连接到 WebDAV 服务器',
    };
  }
}

async function ensureWebDavDirectory(
  dirUrl: string,
  headers: Record<string, string>,
): Promise<void> {
  const parsed = new URL(dirUrl);
  const segments = parsed.pathname.split('/').filter(Boolean);
  let current = parsed.origin;
  for (let i = 0; i < segments.length; i += 1) {
    current += `/${segments[i]}`;
    if (i === 0 && segments[0]?.toLowerCase() === 'dav') continue;
    await webdavFetch(`${current}/`, { method: 'MKCOL', headers }).catch(() => undefined);
  }
}

async function putBackupFile(
  fileUrl: string,
  dirUrl: string,
  headers: Record<string, string>,
  jsonBody: string,
): Promise<Response> {
  const putInit: RequestInit = {
    method: 'PUT',
    headers: {
      ...headers,
      'Content-Type': 'application/json; charset=utf-8',
    },
    body: jsonBody,
  };
  let res = await webdavFetch(fileUrl, putInit);
  if (res.status === 409 || res.status === 404) {
    await ensureWebDavDirectory(dirUrl, headers);
    res = await webdavFetch(fileUrl, putInit);
  }
  return res;
}

/**
 * Two-way merge sync via WebDAV (`wordflow_backup.json`),
 * fully compatible with WordFlow Chrome Extension v5 schema.
 */
export async function syncWithWebDav(
  config: WebDavConfig,
): Promise<{ syncedAt: string; entryCount: number; remoteFound: boolean }> {
  const { fileUrl, dirUrl } = resolveWebDavFileUrl(config.url);
  const headers = buildWebDavAuthHeaders(config.username, config.password);

  // 1. Download remote backup if present
  let remoteFound = false;
  const getRes = await webdavFetch(fileUrl, { method: 'GET', headers });
  if (getRes.status === 401 || getRes.status === 403) {
    throw new Error(`WebDAV 认证失败 (HTTP ${getRes.status})，请检查用户名或密码`);
  }
  if (getRes.ok) {
    const text = await getRes.text();
    if (text.trim()) {
      const remoteBackup = JSON.parse(text) as WordFlowBackupV5;
      await importBackupV5(remoteBackup);
      remoteFound = true;
    }
  } else if (getRes.status !== 404) {
    throw new Error(`拉取 WebDAV 备份失败 (HTTP ${getRes.status})`);
  }

  // 2. Export merged canonical v5 backup and upload back
  const canonical = await exportBackupV5();
  const putRes = await putBackupFile(fileUrl, dirUrl, headers, JSON.stringify(canonical, null, 2));
  if (putRes.status === 401 || putRes.status === 403) {
    throw new Error(`WebDAV 写入认证失败 (HTTP ${putRes.status})`);
  }
  if (!putRes.ok && putRes.status !== 201 && putRes.status !== 204) {
    const hint =
      putRes.status === 404
        ? '（若使用坚果云，请在地址末尾指定子目录，例如 https://dav.jianguoyun.com/dav/WordFlow）'
        : '';
    throw new Error(`上传 WebDAV 备份失败 (HTTP ${putRes.status})${hint}`);
  }

  return {
    syncedAt: new Date().toISOString(),
    entryCount: canonical.entries.length,
    remoteFound,
  };
}
