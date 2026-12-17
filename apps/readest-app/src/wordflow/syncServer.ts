import { isTauriAppPlatform } from '@/services/environment';
import { resolveCanonicalLemma } from './lemmatizer';
import type { ReadingCoverRequest } from './readingCovers';
import { exportBackupV5, getContextSource, importBackupV5 } from './storage';
import {
  DEFAULT_WORDFLOW_COLORS,
  normalizeWordFlowAccent,
  sanitizeWordFlowAccentTokens,
  WF_BACKUP_SCHEMA,
  WF_BACKUP_VERSION,
  type WordFlowAccentTheme,
  type WordFlowAccentTokens,
  type WordFlowAnkiSense,
  type WordFlowBackupV5,
  type WordFlowColors,
  type WordFlowContext,
  type WordFlowEntry,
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

export interface AnkiAllocation {
  revision: string;
  senses: { stableId: string; meaning: string; paused?: boolean }[];
  assignments: Record<string, string>;
  unassignedContextIds: string[];
}

export function sanitizeAnkiSenses(raw: unknown): WordFlowAnkiSense[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: WordFlowAnkiSense[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const stableId = String(rec['stableId'] || '').trim();
    const meaning = String(rec['meaning'] || '').trim();
    if (!stableId || !meaning) continue;
    const contextStableIds = Array.isArray(rec['contextStableIds'])
      ? rec['contextStableIds'].map((id) => String(id || '').trim()).filter(Boolean)
      : [];
    out.push({
      stableId,
      meaning,
      contextStableIds,
      paused: Boolean(rec['paused']),
    });
  }
  return out;
}

export function allocationToEntrySenses(allocation: AnkiAllocation): WordFlowAnkiSense[] {
  const contextsBySense = new Map<string, string[]>();
  for (const [contextId, senseId] of Object.entries(allocation.assignments || {})) {
    if (!contextId || !senseId) continue;
    const list = contextsBySense.get(senseId) || [];
    list.push(contextId);
    contextsBySense.set(senseId, list);
  }
  return (allocation.senses || [])
    .filter((sense) => sense.stableId && sense.meaning)
    .map((sense) => ({
      stableId: sense.stableId,
      meaning: sense.meaning,
      contextStableIds: contextsBySense.get(sense.stableId) || [],
      paused: Boolean(sense.paused),
    }));
}

type AnkiAssignment = {
  contextStableIds: string[];
  meaning?: string;
  targetSenseId?: string;
  revision?: string;
};

interface AnkiAllocationResult {
  allocation?: AnkiAllocation;
  contextStableId?: string;
  code?: string;
  message?: string;
}

export async function requestAnkiAllocation(
  config: SyncServerConfig,
  entry: WordFlowEntry,
  assignment?: AnkiAssignment,
): Promise<AnkiAllocationResult> {
  const query = assignment ? '' : `?term=${encodeURIComponent(entry.normalizedTerm)}`;
  const path = `/v1/vocab/entries/${encodeURIComponent(entry.stableId)}/anki-assignments${query}`;
  return sendAnkiAllocation(config, path, assignment ? 'PUT' : 'GET', assignment);
}

export async function captureAnkiExample(
  config: SyncServerConfig,
  entry: WordFlowEntry,
  context: WordFlowContext,
  assignment: AnkiAssignment,
): Promise<AnkiAllocationResult> {
  const source = context.sourceStableId
    ? await getContextSource(context.sourceStableId)
    : undefined;
  return sendAnkiAllocation(config, '/v1/sync/example-assignment', 'POST', {
    entry: {
      stableId: entry.stableId,
      language: entry.language,
      normalizedTerm: entry.normalizedTerm,
      displayForm: entry.displayForm,
      lemma: entry.lemma,
      forms: entry.forms,
      exactOnly: entry.exactOnly,
      status: entry.status,
      isPhrase: entry.isPhrase,
      definitions: entry.definitions,
      phonetics: entry.phonetics,
      translation: entry.translation,
      userNote:
        entry.customDefinition || (typeof entry['userNote'] === 'string' ? entry['userNote'] : ''),
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt,
    },
    context: {
      stableId: context.stableId,
      entryStableId: context.entryStableId,
      sourceStableId: context.sourceStableId,
      sentence: context.sentence,
      fingerprint: context.fingerprint,
      translation: context.translation || context.sentenceTranslation || '',
      createdAt: context.createdAt,
      updatedAt: context.updatedAt,
    },
    source: source
      ? {
          stableId: source.stableId,
          sourceKey: source.sourceKey,
          title: source.title,
          url: source.url,
          lastSeenAt: source.updatedAt,
          updatedAt: source.updatedAt,
        }
      : undefined,
    assignment,
  });
}

async function sendAnkiAllocation(
  config: SyncServerConfig,
  path: string,
  method: 'GET' | 'PUT' | 'POST',
  body?: object,
): Promise<AnkiAllocationResult> {
  const baseUrl = normalizeSyncServerUrl(config.url);
  const response = await fetchWithTimeout(baseUrl + path, {
    method,
    headers: { ...buildSyncServerHeaders(config), 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const result = await response.json().catch(() => ({}));
  if (response.ok && result.ok === true) {
    return { allocation: result.allocation, contextStableId: result.contextStableId };
  }
  return {
    code: result.detail?.code || 'assignment_request_failed',
    message:
      result.detail?.message ||
      (response.status === 404
        ? '请更新 WordFlow Sync 服务后重试'
        : `例句分配失败（HTTP ${response.status}）`),
  };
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

export async function fetchServerColors(config: SyncServerConfig): Promise<{
  preset: string;
  colors: WordFlowColors;
  accent?: WordFlowAccentTheme;
  accentTokens?: WordFlowAccentTokens | null;
  updatedAt: number;
} | null> {
  try {
    const baseUrl = normalizeSyncServerUrl(config.url);
    const headers = buildSyncServerHeaders(config);
    const res = await fetchWithTimeout(`${baseUrl}/v1/colors`, { method: 'GET', headers }, 8000);
    if (!res.ok) return null;
    const data = (await res.json()) as {
      preset?: string;
      accent?: string;
      accentTokens?: unknown;
      updatedAt?: number;
      rgba?: Partial<WordFlowColors>;
    };
    if (!data?.rgba || typeof data.rgba !== 'object') return null;
    const colors: WordFlowColors = {
      new: data.rgba.new || DEFAULT_WORDFLOW_COLORS.new,
      learning: data.rgba.learning || DEFAULT_WORDFLOW_COLORS.learning,
      recognized: data.rgba.recognized || DEFAULT_WORDFLOW_COLORS.recognized,
      familiar: data.rgba.familiar || DEFAULT_WORDFLOW_COLORS.familiar,
      known: data.rgba.known || DEFAULT_WORDFLOW_COLORS.known,
    };
    const hasAccent = typeof data.accent === 'string' && Boolean(data.accent.trim());
    const accent = hasAccent ? normalizeWordFlowAccent(data.accent) : undefined;
    const accentTokens =
      accent === 'custom' ? sanitizeWordFlowAccentTokens(data.accentTokens) : null;
    return {
      preset: String(data.preset || 'custom'),
      colors,
      ...(accent ? { accent, accentTokens } : {}),
      updatedAt: Number(data.updatedAt) || 0,
    };
  } catch {
    return null;
  }
}

export async function translateSentenceViaServer(
  config: SyncServerConfig,
  params: {
    text: string;
    focusTerm?: string;
    contextStableId?: string;
    sourceLang?: string;
    targetLang?: string;
  },
): Promise<string | null> {
  const cleanText = params.text.trim();
  if (!cleanText || !config.url?.trim()) return null;
  try {
    const baseUrl = normalizeSyncServerUrl(config.url);
    const headers = buildSyncServerHeaders(config);
    const res = await fetchWithTimeout(
      `${baseUrl}/v1/translate`,
      {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: cleanText.slice(0, 4000),
          sourceLang: params.sourceLang || 'en',
          ...(params.targetLang ? { targetLang: params.targetLang } : {}),
          focusTerm: String(params.focusTerm || '').slice(0, 200),
          ...(params.contextStableId ? { contextStableId: params.contextStableId } : {}),
        }),
      },
      15000,
    );
    if (!res.ok) return null;
    const data = (await res.json()) as { translation?: string };
    const translated = String(data?.translation || '').trim();
    return translated || null;
  } catch {
    return null;
  }
}

export async function fetchServerVocabConfig(
  config: SyncServerConfig,
): Promise<{ maxContextsPerWord: number } | null> {
  try {
    const baseUrl = normalizeSyncServerUrl(config.url);
    const headers = buildSyncServerHeaders(config);
    const res = await fetchWithTimeout(
      `${baseUrl}/v1/vocab/config`,
      { method: 'GET', headers },
      8000,
    );
    if (!res.ok) return null;
    const data = (await res.json()) as { maxContextsPerWord?: number };
    const maxCtx = Number(data?.maxContextsPerWord);
    if (!Number.isInteger(maxCtx) || maxCtx < 1 || maxCtx > 20) return null;
    return { maxContextsPerWord: maxCtx };
  } catch {
    return null;
  }
}

export async function syncWithServer(config: SyncServerConfig): Promise<{
  syncedAt: string;
  pushedEntries: number;
  pulledEntries: number;
  serverSeq: number;
  colors?: WordFlowColors;
  colorPreset?: string;
  accentTheme?: WordFlowAccentTheme;
  accentTokens?: WordFlowAccentTokens | null;
  maxContextsPerWord?: number;
}> {
  const baseUrl = normalizeSyncServerUrl(config.url);
  const headers = buildSyncServerHeaders(config);
  const localBackup = await exportBackupV5();

  const toNonNegInt = (v: unknown, fallback = 0): number => {
    const n = Math.floor(Number(v));
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  };

  const now = Date.now();
  const pushEntries: Array<Record<string, unknown>> = [];
  const pushedEntryIds = new Set<string>();
  for (const e of localBackup.entries) {
    const norm = String(e.normalizedTerm || e.displayForm || '')
      .trim()
      .slice(0, 300);
    const sid = String(e.stableId || '')
      .trim()
      .slice(0, 200);
    if (!norm || !sid) continue;
    pushedEntryIds.add(sid);
    const createdAt = toNonNegInt(e.createdAt, now);
    const note =
      e.customDefinition || (typeof e['userNote'] === 'string' ? (e['userNote'] as string) : '');
    pushEntries.push({
      stableId: sid,
      language:
        String(e.language || 'en')
          .trim()
          .slice(0, 32) || 'en',
      normalizedTerm: norm,
      lemma: String(e.lemma || (e.isPhrase ? norm : resolveCanonicalLemma(norm))),
      displayForm: String(e.displayForm || norm),
      isPhrase: e.isPhrase ? 1 : 0,
      exactOnly: Boolean(e.exactOnly),
      forms: Array.isArray(e.forms)
        ? e.forms.map((f) => String(f || '').trim()).filter(Boolean)
        : [],
      status: Number.isInteger(e.status) && e.status >= -1 && e.status <= 10 ? e.status : 1,
      definitions: Array.isArray(e.definitions) ? e.definitions : [],
      phonetics: e.phonetics && typeof e.phonetics === 'object' ? e.phonetics : {},
      translation: String(e.translation || ''),
      userNote: String(note || ''),
      createdAt,
      updatedAt: toNonNegInt(e.updatedAt, createdAt),
      deletedAt: null,
    });
  }

  for (const t of localBackup.deletedTombstones || []) {
    const tid = String(t.stableId || '')
      .trim()
      .slice(0, 200);
    if (t.entityType === 'entry' && tid && !pushedEntryIds.has(tid)) {
      const delTs = toNonNegInt(t.deletedAt, now);
      pushEntries.push({
        stableId: tid,
        language: 'en',
        normalizedTerm: tid,
        updatedAt: delTs,
        deletedAt: delTs,
      });
    }
  }

  const pushSources = localBackup.sources
    .filter((s) => Boolean(String(s.stableId || '').trim()))
    .map((s) => {
      const sid = String(s.stableId).trim().slice(0, 200);
      const ts = toNonNegInt(s.updatedAt || s.createdAt, now);
      return {
        stableId: sid,
        sourceKey: String(s.sourceKey || sid)
          .trim()
          .slice(0, 200),
        url: String(s.url || ''),
        title: String(s.title || ''),
        lastSeenAt: ts,
        updatedAt: ts,
        deletedAt: null,
      };
    });

  const pushContexts = localBackup.contexts
    .filter((c) => Boolean(String(c.stableId || '').trim() && String(c.entryStableId || '').trim()))
    .map((c) => {
      const createdAt = toNonNegInt(c.createdAt, now);
      return {
        stableId: String(c.stableId).trim().slice(0, 200),
        entryStableId: String(c.entryStableId).trim().slice(0, 200),
        sourceStableId: c.sourceStableId ? String(c.sourceStableId).trim().slice(0, 200) : null,
        fingerprint: String(c.fingerprint || ''),
        sentence: String(c.sentence || ''),
        translation: String(c.translation || c.sentenceTranslation || ''),
        createdAt,
        updatedAt: toNonNegInt(c.updatedAt, createdAt),
        deletedAt: null,
      };
    });

  const contextIds = new Set(pushContexts.map((context) => context.stableId));
  const { useLibraryStore } = await import('@/store/libraryStore');
  const { library, libraryLoaded } = useLibraryStore.getState();
  const readingBooks = libraryLoaded
    ? library.flatMap((book) => {
        if (['ABS', 'OPDSAUDIO', 'BOOKORBIT'].includes(book.format)) return [];
        const [page, total] = book.progress ?? [];
        const hasProgress = page !== undefined && total !== undefined && page > 0 && total > 0;
        const deletedAt = toNonNegInt(book.deletedAt);
        const hidden =
          deletedAt > 0 || book.readingStatus === 'unread' || book.readingStatus === 'abandoned';
        if (hidden && !deletedAt && !book.readingStatusUpdatedAt && !hasProgress) return [];
        if (!hidden && !hasProgress && !book.readingStatus) return [];

        const status = hidden
          ? 'hidden'
          : book.readingStatus === 'finished'
            ? 'finished'
            : 'reading';
        const updatedAt = toNonNegInt(book.updatedAt);
        const statusUpdatedAt = Math.max(
          deletedAt,
          toNonNegInt(book.readingStatusUpdatedAt, book.readingStatus ? updatedAt : 0),
        );
        let percent = 0;
        if (status === 'finished') percent = 100;
        else if (status === 'reading' && hasProgress) {
          percent = Math.min(99, Math.round((page / total) * 100));
        }
        return [
          {
            bookId: book.hash,
            title: hidden ? '' : book.title.slice(0, 300),
            status,
            percent,
            updatedAt: Math.max(updatedAt, statusUpdatedAt),
            statusUpdatedAt,
            ...(!hidden && (book.coverHash || (book.coverHash === null && book.coverUpdatedAt))
              ? { coverHash: book.coverHash, coverUpdatedAt: toNonNegInt(book.coverUpdatedAt) }
              : {}),
          },
        ];
      })
    : [];
  const legacyCoverIds = new Set(
    readingBooks
      .filter((book) => book.status !== 'hidden' && book.coverHash === undefined)
      .map((book) => book.bookId),
  );
  if (legacyCoverIds.size) {
    const { discoverLegacyReadingCovers } = await import('./readingCovers');
    const hashes = await discoverLegacyReadingCovers(library, legacyCoverIds);
    for (const book of readingBooks) {
      const hash = hashes.get(book.bookId);
      if (hash) {
        book.coverHash = hash;
        // Preserve the precedence of any version reported by a newer client.
        book.coverUpdatedAt = 0;
      }
    }
  }
  const pushPayload = {
    clientId: 'readest',
    entries: pushEntries,
    sources: pushSources,
    ...(readingBooks.length ? { readingBooks } : {}),
    contexts: [
      ...pushContexts,
      ...localBackup.deletedTombstones
        .filter((t) => t.entityType === 'context' && t.entryStableId && !contextIds.has(t.stableId))
        .map((t) => ({
          stableId: t.stableId,
          entryStableId: t.entryStableId,
          updatedAt: t.deletedAt,
          deletedAt: t.deletedAt,
        })),
    ],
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
    let detail = '';
    try {
      const errBody = (await pushRes.json()) as { detail?: unknown };
      detail =
        typeof errBody?.detail === 'string'
          ? errBody.detail
          : JSON.stringify(errBody?.detail || errBody).slice(0, 200);
    } catch {
      // ignore non-json error body
    }
    throw new Error(`推送词库失败 (HTTP ${pushRes.status})${detail ? `: ${detail}` : ''}`);
  }
  const pushData = (await pushRes.json()) as {
    serverSeq?: number;
    accepted?: { entries?: number };
    readingCoverUploads?: ReadingCoverRequest[];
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
          exactOnly: Boolean(raw['exactOnly']),
          language: 'en',
          status: Number(raw['status'] ?? 1) as WordFlowBackupV5['entries'][number]['status'],
          isPhrase: Number(raw['isPhrase'] ?? 0),
          translation: String(raw['translation'] || ''),
          definitions: Array.isArray(raw['definitions'])
            ? (raw['definitions'] as WordFlowBackupV5['entries'][number]['definitions'])
            : [],
          phonetics: (raw['phonetics'] as WordFlowBackupV5['entries'][number]['phonetics']) || {},
          customDefinition: String(raw['userNote'] || ''),
          ankiExampleStableId: String(raw['ankiExampleStableId'] || ''),
          ankiSenses: sanitizeAnkiSenses(raw['ankiSenses']),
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
  const advertisedCovers = new Map(readingBooks.map((book) => [book.bookId, book.coverHash]));
  const requestedCovers = pushData.readingCoverUploads?.filter(
    ({ bookId, coverHash }) => coverHash && advertisedCovers.get(bookId) === coverHash,
  );
  const coverSync = requestedCovers?.length
    ? import('./readingCovers')
        .then(({ uploadRequestedReadingCovers }) =>
          uploadRequestedReadingCovers(
            requestedCovers,
            library,
            async ({ bookId, coverHash }, dataBase64) =>
              fetchWithTimeout(
                `${baseUrl}/v1/study/reading/books/${encodeURIComponent(bookId)}/cover`,
                {
                  method: 'PUT',
                  headers: { ...headers, 'Content-Type': 'application/json' },
                  body: JSON.stringify({ coverHash, dataBase64 }),
                },
                5000,
              ),
          ),
        )
        .catch(() => undefined)
    : Promise.resolve();
  const [colorResult, vocabConfig] = await Promise.all([
    fetchServerColors(config),
    fetchServerVocabConfig(config),
    coverSync,
  ]);
  return {
    syncedAt: new Date().toISOString(),
    pushedEntries: pushData.accepted?.entries ?? 0,
    pulledEntries: pulledEntries.length,
    serverSeq,
    ...(colorResult
      ? {
          colors: colorResult.colors,
          colorPreset: colorResult.preset,
          ...(colorResult.accent
            ? { accentTheme: colorResult.accent, accentTokens: colorResult.accentTokens ?? null }
            : {}),
        }
      : {}),
    ...(vocabConfig ? { maxContextsPerWord: vocabConfig.maxContextsPerWord } : {}),
  };
}

export class SyncServerTtsError extends Error {
  code: string;
  status: number;
  retryAfter: number | null;

  constructor(message: string, code = 'tts_error', status = 502, retryAfter: number | null = null) {
    super(message);
    this.name = 'SyncServerTtsError';
    this.code = code;
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

export async function synthesizeExampleTtsViaServer(
  config: SyncServerConfig,
  params: {
    text: string;
    contextStableId?: string;
    accent?: 'en-US' | 'en-GB';
    speed?: 'normal' | 'slow';
  },
): Promise<{ audioBytes: ArrayBuffer; mimeType: string; cached: boolean }> {
  const cleanText = String(params.text || '').trim();
  const cleanContextId = String(params.contextStableId || '').trim();
  if (!cleanText && !cleanContextId) {
    throw new SyncServerTtsError('例句文本不能为空', 'invalid_request', 400);
  }

  const baseUrl = normalizeSyncServerUrl(config.url);
  const headers = buildSyncServerHeaders(config);
  const res = await fetchWithTimeout(
    `${baseUrl}/v1/tts/synthesize`,
    {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...(cleanText ? { text: cleanText } : {}),
        ...(cleanContextId ? { contextStableId: cleanContextId } : {}),
        accent: params.accent === 'en-GB' ? 'en-GB' : 'en-US',
        speed: params.speed === 'slow' ? 'slow' : 'normal',
      }),
    },
    25_000,
  );

  if (!res.ok) {
    let message = `语音合成失败 (HTTP ${res.status})`;
    let code = 'tts_error';
    let retryAfter: number | null = null;
    try {
      const raw = await res.text();
      if (raw) {
        const parsed = JSON.parse(raw) as {
          detail?: string | { code?: string; message?: string; retryAfter?: number };
          message?: string;
        };
        if (typeof parsed.detail === 'string') {
          message = parsed.detail;
        } else if (parsed.detail && typeof parsed.detail === 'object') {
          message = parsed.detail.message || parsed.message || message;
          code = parsed.detail.code || code;
          retryAfter =
            typeof parsed.detail.retryAfter === 'number' ? parsed.detail.retryAfter : null;
        } else if (parsed.message) {
          message = parsed.message;
        }
      }
    } catch {
      // Ignore malformed error body
    }
    throw new SyncServerTtsError(message, code, res.status, retryAfter);
  }

  const audioBytes = await res.arrayBuffer();
  if (!audioBytes || !audioBytes.byteLength) {
    throw new SyncServerTtsError('服务端返回空音频数据', 'empty_audio', 502);
  }
  const rawMime = res.headers.get('content-type') || 'audio/mpeg';
  const mimeType = rawMime.split(';')[0]?.trim() || 'audio/mpeg';
  const cached = res.headers.get('x-tts-cache') === 'HIT';
  return { audioBytes, mimeType, cached };
}
