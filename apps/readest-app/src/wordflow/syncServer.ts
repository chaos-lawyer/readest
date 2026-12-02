import { isTauriAppPlatform } from '@/services/environment';
import { exportBackupV5, importBackupV5 } from './storage';
import {
  WF_BACKUP_SCHEMA,
  WF_BACKUP_VERSION,
  type WordFlowBackupV5,
  type WordFlowSettings,
} from './types';

const SYNC_TIMEOUT_MS = 15_000;
const CURSOR_STORAGE_KEY = 'wordflow_readest_sync_cursor_v1';

export interface SyncServerConfig {
  url: string;
  apiToken: string;
  basicAuthUser?: string;
  basicAuthPass?: string;
}

export function extractSyncServerConfig(settings: WordFlowSettings): SyncServerConfig {
  return {
    url: settings.syncServerUrl,
    apiToken: settings.syncServerApiToken,
    basicAuthUser: settings.syncServerBasicAuthUser,
    basicAuthPass: settings.syncServerBasicAuthPass,
  };
}

export function normalizeSyncServerUrl(rawUrl: string): string {
  const trimmed = String(rawUrl || '')
    .trim()
    .replace(/\/+$/, '');
  if (!trimmed) throw new Error('请先填写服务端地址 (URL)');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('服务端地址格式无效，需以 http:// 或 https:// 开头');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('服务端地址仅支持 http:// 或 https://');
  }
  return trimmed;
}

export function buildSyncServerHeaders(config: {
  apiToken?: string;
  basicAuthUser?: string;
  basicAuthPass?: string;
}): Record<string, string> {
  const headers: Record<string, string> = {};
  const user = String(config.basicAuthUser || '').trim();
  const pass = String(config.basicAuthPass || '');
  const token = String(config.apiToken || '').trim();

  if (user) {
    const bytes = new TextEncoder().encode(`${user}:${pass}`);
    let binary = '';
    for (const b of bytes) binary += String.fromCharCode(b);
    headers['Authorization'] = `Basic ${btoa(binary)}`;
    if (token) headers['X-API-Key'] = token;
  } else if (token) {
    headers['Authorization'] = `Bearer ${token}`;
    headers['X-API-Key'] = token;
  }
  return headers;
}

async function platformFetch(input: string, init?: RequestInit): Promise<Response> {
  if (isTauriAppPlatform()) {
    try {
      const mod = await import('@tauri-apps/plugin-http');
      return await mod.fetch(input, init);
    } catch {
      // Fallback to browser fetch
    }
  }
  return fetch(input, init);
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = SYNC_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await platformFetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function loadCursor(): number {
  if (typeof window === 'undefined') return 0;
  const raw = window.localStorage.getItem(CURSOR_STORAGE_KEY);
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function saveCursor(cursor: number): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(CURSOR_STORAGE_KEY, String(cursor));
  } catch {
    // ignore storage errors
  }
}

export async function testSyncServerConnection(
  config: SyncServerConfig,
): Promise<{ ok: boolean; message: string; dictEnabled?: boolean }> {
  try {
    const baseUrl = normalizeSyncServerUrl(config.url);
    const headers = buildSyncServerHeaders(config);
    const res = await fetchWithTimeout(
      `${baseUrl}/v1/sync/status`,
      { method: 'GET', headers },
      8000,
    );
    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        message: `认证失败 (HTTP ${res.status})，请检查 Lucky 基本认证或 API Token`,
      };
    }
    if (!res.ok) {
      return { ok: false, message: `服务端返回异常 (HTTP ${res.status})` };
    }
    const data = (await res.json()) as {
      counts?: { entries?: number };
      dict?: { enabled?: boolean };
    };
    const dictEnabled = Boolean(data.dict?.enabled);
    return {
      ok: true,
      dictEnabled,
      message: `连接成功（服务端词条：${data.counts?.entries ?? 0}，词典代理：${dictEnabled ? '已开启' : '未开启'}）`,
    };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : '无法连接同步服务端',
    };
  }
}

export async function syncWithServer(
  config: SyncServerConfig,
): Promise<{ syncedAt: string; pushedEntries: number; pulledEntries: number; serverSeq: number }> {
  const baseUrl = normalizeSyncServerUrl(config.url);
  const headers = buildSyncServerHeaders(config);
  const localBackup = await exportBackupV5();

  const pushPayload = {
    clientId: 'readest',
    entries: localBackup.entries.map((e) => ({
      stableId: e.stableId,
      language: e.language || 'en',
      normalizedTerm: e.normalizedTerm,
      lemma: e.lemma || '',
      displayForm: e.displayForm || e.normalizedTerm,
      isPhrase: e.isPhrase ? 1 : 0,
      forms: Array.isArray(e.forms) ? e.forms : [],
      status: e.status,
      definitions: Array.isArray(e.definitions) ? e.definitions : [],
      phonetics: e.phonetics || {},
      translation: e.translation || '',
      userNote: e.customDefinition || '',
      createdAt: e.createdAt || Date.now(),
      updatedAt: e.updatedAt || e.createdAt || Date.now(),
      deletedAt: null,
    })),
    sources: localBackup.sources.map((s) => ({
      stableId: s.stableId,
      sourceKey: s.sourceKey,
      url: s.url || '',
      title: s.title || '',
      lastSeenAt: s.updatedAt || s.createdAt || Date.now(),
      updatedAt: s.updatedAt || s.createdAt || Date.now(),
      deletedAt: null,
    })),
    contexts: localBackup.contexts.map((c) => ({
      stableId: c.stableId,
      entryStableId: c.entryStableId,
      sourceStableId: c.sourceStableId || null,
      fingerprint: c.fingerprint,
      sentence: c.sentence,
      translation: c.translation || c.sentenceTranslation || '',
      createdAt: c.createdAt || Date.now(),
      updatedAt: c.updatedAt || c.createdAt || Date.now(),
      deletedAt: null,
    })),
  };

  const pushRes = await fetchWithTimeout(`${baseUrl}/v1/sync/push`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(pushPayload),
  });
  if (pushRes.status === 401 || pushRes.status === 403) {
    throw new Error(`服务端认证失败 (HTTP ${pushRes.status})`);
  }
  if (!pushRes.ok) {
    throw new Error(`推送词库失败 (HTTP ${pushRes.status})`);
  }
  const pushData = (await pushRes.json()) as {
    serverSeq?: number;
    accepted?: { entries?: number };
  };

  let cursor = loadCursor();
  let serverSeq = pushData.serverSeq ?? cursor;
  const pulledEntries: WordFlowBackupV5['entries'] = [];
  const pulledSources: WordFlowBackupV5['sources'] = [];
  const pulledContexts: WordFlowBackupV5['contexts'] = [];
  const pulledTombstones: WordFlowBackupV5['deletedTombstones'] = [];

  while (true) {
    const pullRes = await fetchWithTimeout(`${baseUrl}/v1/sync/pull?since=${cursor}&limit=500`, {
      method: 'GET',
      headers,
    });
    if (!pullRes.ok) {
      throw new Error(`拉取增量数据失败 (HTTP ${pullRes.status})`);
    }
    const page = (await pullRes.json()) as {
      serverSeq?: number;
      nextCursor?: number;
      hasMore?: boolean;
      entries?: Array<Record<string, unknown>>;
      sources?: Array<Record<string, unknown>>;
      contexts?: Array<Record<string, unknown>>;
    };

    for (const raw of page.entries || []) {
      const deletedAt = raw['deletedAt'] as number | null | undefined;
      if (deletedAt) {
        pulledTombstones.push({
          stableId: String(raw['stableId']),
          entityType: 'entry',
          deletedAt,
        });
      } else {
        pulledEntries.push({
          stableId: String(raw['stableId']),
          normalizedTerm: String(raw['normalizedTerm']),
          displayForm: String(raw['displayForm'] || raw['normalizedTerm']),
          lemma: String(raw['lemma'] || ''),
          forms: Array.isArray(raw['forms']) ? (raw['forms'] as string[]) : [],
          language: 'en',
          status: Number(raw['status'] ?? 1) as WordFlowBackupV5['entries'][number]['status'],
          isPhrase: Number(raw['isPhrase'] ?? 0),
          translation: String(raw['translation'] || ''),
          definitions: Array.isArray(raw['definitions'])
            ? (raw['definitions'] as WordFlowBackupV5['entries'][number]['definitions'])
            : [],
          phonetics: (raw['phonetics'] as WordFlowBackupV5['entries'][number]['phonetics']) || {},
          customDefinition: String(raw['userNote'] || ''),
          createdAt: Number(raw['createdAt'] || Date.now()),
          updatedAt: Number(raw['updatedAt'] || Date.now()),
          lastSeenAt: Number(raw['updatedAt'] || Date.now()),
        });
      }
    }

    for (const raw of page.sources || []) {
      if (raw['deletedAt']) continue;
      pulledSources.push({
        stableId: String(raw['stableId']),
        sourceKey: String(raw['sourceKey'] || raw['stableId']),
        url: String(raw['url'] || ''),
        title: String(raw['title'] || ''),
        createdAt: Number(raw['lastSeenAt'] || Date.now()),
        updatedAt: Number(raw['updatedAt'] || Date.now()),
      });
    }

    for (const raw of page.contexts || []) {
      const deletedAt = raw['deletedAt'] as number | null | undefined;
      if (deletedAt) {
        pulledTombstones.push({
          stableId: String(raw['stableId']),
          entityType: 'context',
          deletedAt,
        });
      } else {
        pulledContexts.push({
          stableId: String(raw['stableId']),
          entryStableId: String(raw['entryStableId']),
          sourceStableId: raw['sourceStableId'] ? String(raw['sourceStableId']) : null,
          fingerprint: String(raw['fingerprint'] || ''),
          sentence: String(raw['sentence'] || ''),
          translation: String(raw['translation'] || ''),
          sentenceTranslation: String(raw['translation'] || ''),
          createdAt: Number(raw['createdAt'] || Date.now()),
          updatedAt: Number(raw['updatedAt'] || Date.now()),
        });
      }
    }

    serverSeq = page.serverSeq ?? serverSeq;
    if (typeof page.nextCursor === 'number' && page.nextCursor > cursor) {
      cursor = page.nextCursor;
    }
    if (!page.hasMore) break;
  }

  if (
    pulledEntries.length ||
    pulledSources.length ||
    pulledContexts.length ||
    pulledTombstones.length
  ) {
    await importBackupV5({
      schema: WF_BACKUP_SCHEMA,
      version: WF_BACKUP_VERSION,
      exportedAt: new Date().toISOString(),
      entries: pulledEntries,
      sources: pulledSources,
      contexts: pulledContexts,
      clozeItems: [],
      clozeAttempts: [],
      clozeSessions: [],
      deletedTombstones: pulledTombstones,
    });
  }

  saveCursor(cursor);
  return {
    syncedAt: new Date().toISOString(),
    pushedEntries: pushData.accepted?.entries ?? 0,
    pulledEntries: pulledEntries.length,
    serverSeq,
  };
}
