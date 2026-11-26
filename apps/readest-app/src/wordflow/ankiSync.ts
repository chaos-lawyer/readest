import { isTauriAppPlatform } from '@/services/environment';
import { normalizeDefinitionItems } from './dictionary';
import {
  getAllContextsByEntry,
  getAllEntries,
  getContextsForEntry,
  updateEntryAnkiNoteId,
} from './storage';
import {
  WF_STATUS,
  type WordFlowContext,
  type WordFlowEntry,
  type WordFlowSettings,
} from './types';

export const DEFAULT_ANKI_CONNECT_URL = 'http://127.0.0.1:8765';
export const WORDFLOW_MODEL_NAME = 'WordFlow Card';
export const WORDFLOW_CARD_NAME = 'WordFlow Recognition';
export const WORDFLOW_MODEL_FIELDS = [
  'WordFlowId',
  'Word',
  'Phonetic',
  'Audio',
  'LatestExample',
  'UserNote',
  'Definitions',
  'AllExamples',
  'Media',
] as const;

const ANKI_TIMEOUT_MS = 10_000;
const PROBE_TIMEOUT_MS = 3_500;
const readyModelCache = new Set<string>();

const WORDFLOW_CARD_CSS = `
.card {
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  font-size: 16px;
  line-height: 1.6;
  color: #1e293b;
  background-color: #ffffff;
  text-align: left;
  padding: 20px;
  max-width: 680px;
  margin: 0 auto;
}
.nightMode .card, .night_mode .card { color: #e2e8f0; background-color: #0f172a; }
.wf-header { margin-bottom: 16px; }
.wf-word-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.wf-word { font-size: 30px; font-weight: 700; }
.wf-phonetic { margin-top: 4px; font-size: 14px; color: #64748b; }
.wf-divider { border: 0; border-top: 1px solid #e2e8f0; margin: 16px 0; }
.wf-section { margin-top: 14px; }
.wf-label { font-size: 12px; font-weight: 600; color: #64748b; margin-bottom: 6px; }
.wf-latest-example { padding: 12px 14px; border-left: 3px solid #3b82f6; background: rgba(59, 130, 246, 0.06); border-radius: 6px; }
.wf-user-note { padding: 10px 12px; margin-bottom: 10px; border-radius: 6px; background: rgba(234, 179, 8, 0.12); font-weight: 600; white-space: pre-line; }
.wf-translation { font-size: 18px; font-weight: 600; margin-bottom: 8px; }
.wf-def-item { margin: 4px 0; font-size: 15px; }
.wf-pos { display: inline-block; font-style: italic; font-weight: 600; color: #2563eb; margin-right: 6px; }
.wf-domain { display: inline-block; font-size: 12px; color: #64748b; margin-right: 6px; }
.wf-example-item { padding: 10px 12px; margin-bottom: 8px; border-radius: 6px; background: rgba(148, 163, 184, 0.1); }
.current-word-highlight { background: rgba(250, 204, 21, 0.32); color: #92400e; font-weight: 700; padding: 0 3px; border-radius: 4px; }
`.trim();

function buildCardTemplates(): { Front: string; Back: string } {
  const audioBlock =
    '<span class="wf-audio">{{#Audio}}{{Audio}}{{/Audio}}{{^Audio}}{{tts en_US:Word}}{{/Audio}}</span>';
  const Front = `<div class="wf-card wf-front">
  <div class="wf-header">
    <div class="wf-word-row"><span class="wf-word">{{Word}}</span>${audioBlock}</div>
    {{#Phonetic}}<div class="wf-phonetic">{{Phonetic}}</div>{{/Phonetic}}
  </div>
  {{#LatestExample}}<div class="wf-section wf-latest-example"><div class="wf-label">最新例句</div><div class="wf-en">{{LatestExample}}</div></div>{{/LatestExample}}
</div>`;
  const Back = `<div class="wf-card wf-back">
  <div class="wf-header">
    <div class="wf-word-row"><span class="wf-word">{{Word}}</span>${audioBlock}</div>
    {{#Phonetic}}<div class="wf-phonetic">{{Phonetic}}</div>{{/Phonetic}}
  </div>
  <hr class="wf-divider" />
  {{#Definitions}}<div class="wf-section wf-definitions">{{Definitions}}</div>{{/Definitions}}
  {{#UserNote}}<div class="wf-section wf-user-note"><div class="wf-label">笔记</div><div>{{UserNote}}</div></div>{{/UserNote}}
  {{#Media}}<div class="wf-section wf-media">{{Media}}</div>{{/Media}}
  {{#AllExamples}}<div class="wf-section wf-all-examples"><div class="wf-label">全部例句</div>{{AllExamples}}</div>{{/AllExamples}}
</div>`;
  return { Front, Back };
}

function escapeHtml(text: string): string {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function encodeBasicAuth(user: string, pass: string): string {
  const bytes = new TextEncoder().encode(`${user}:${pass}`);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

function highlightTermInSentence(sentence: string, term: string): string {
  const escapedSentence = escapeHtml(sentence);
  const cleanTerm = term.trim();
  if (!cleanTerm) return escapedSentence;
  const escapedPattern = cleanTerm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  try {
    const re = new RegExp(`\\b(${escapedPattern})\\b`, 'gi');
    return escapedSentence.replace(re, '<span class="current-word-highlight">$1</span>');
  } catch {
    return escapedSentence;
  }
}

export function buildAnkiNoteFields(
  entry: WordFlowEntry,
  contexts: WordFlowContext[] = [],
): Record<(typeof WORDFLOW_MODEL_FIELDS)[number], string> {
  const ordered = [...contexts]
    .filter((c) => c && String(c.sentence || '').trim())
    .sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0));
  const latest = ordered.length ? ordered[ordered.length - 1] : null;
  const targetTerm = String(entry.displayForm || entry.normalizedTerm || '').trim();

  const latestExampleHtml = latest
    ? highlightTermInSentence(String(latest.sentence || '').trim(), targetTerm)
    : '';

  const allExamplesHtml = ordered
    .map((ctx) => {
      const enHtml = `<div class="wf-en">${highlightTermInSentence(String(ctx.sentence || '').trim(), targetTerm)}</div>`;
      const trans = String(
        ctx.sentenceTranslation || (ctx as { translation?: string }).translation || '',
      ).trim();
      const zhHtml = trans ? `<div class="wf-zh">${escapeHtml(trans)}</div>` : '';
      return `<div class="wf-example-item">${enHtml}${zhHtml}</div>`;
    })
    .join('');

  const defParts: string[] = [];
  const translation = String(entry.translation || '').trim();
  if (translation) {
    defParts.push(`<div class="wf-translation">${escapeHtml(translation)}</div>`);
  }
  for (const def of normalizeDefinitionItems(entry.definitions)) {
    const posHtml = def.partOfSpeech
      ? `<span class="wf-pos">${escapeHtml(def.partOfSpeech)}</span>`
      : '';
    const domainHtml = def.domain ? `<span class="wf-domain">${escapeHtml(def.domain)}</span>` : '';
    defParts.push(
      `<div class="wf-def-item">${posHtml}${domainHtml}${escapeHtml(def.texts.join(' ; '))}</div>`,
    );
  }

  const us = String(entry.phonetics?.us || '').trim();
  const uk = String(entry.phonetics?.uk || '').trim();
  const phoneticText = us && uk && us !== uk ? `US ${us} · UK ${uk}` : us || uk || '';

  const rawNote = String((entry as { userNote?: string }).userNote || entry.customDefinition || '')
    .replace(/\r\n/g, '\n')
    .trim();

  return {
    WordFlowId: String(entry.stableId || ''),
    Word: escapeHtml(targetTerm),
    Phonetic: escapeHtml(phoneticText),
    Audio: '',
    LatestExample: latestExampleHtml,
    UserNote: rawNote ? escapeHtml(rawNote).replace(/\n/g, '<br>') : '',
    Definitions: defParts.join(''),
    AllExamples: allExamplesHtml,
    Media: '',
  };
}

export interface AnkiRuntimeConfig {
  ankiConnectUrl: string;
  ankiDeckName: string;
  ankiBasicAuthUser: string;
  ankiBasicAuthPass: string;
  ankiApiKey: string;
  ankiAutoWebSync?: boolean;
}

export function extractAnkiConfig(settings: WordFlowSettings): AnkiRuntimeConfig {
  return {
    ankiConnectUrl:
      (settings.ankiConnectUrl || DEFAULT_ANKI_CONNECT_URL).trim().replace(/\/+$/, '') ||
      DEFAULT_ANKI_CONNECT_URL,
    ankiDeckName: (settings.ankiDeckName || 'WordFlow').trim() || 'WordFlow',
    ankiBasicAuthUser: (settings.ankiBasicAuthUser || '').trim(),
    ankiBasicAuthPass: settings.ankiBasicAuthPass || '',
    ankiApiKey: (settings.ankiApiKey || '').trim(),
    ankiAutoWebSync: settings.ankiAutoWebSync !== false,
  };
}

async function ankiFetch(url: string, init: RequestInit): Promise<Response> {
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

export async function invokeAnkiConnect<T = unknown>(
  action: string,
  params: Record<string, unknown>,
  config: AnkiRuntimeConfig,
  options: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<T> {
  const url = config.ankiConnectUrl || DEFAULT_ANKI_CONNECT_URL;
  const payload: Record<string, unknown> = { action, version: 6, params };
  if (config.ankiApiKey) payload['key'] = config.ankiApiKey;

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (config.ankiBasicAuthUser) {
    headers['Authorization'] =
      `Basic ${encodeBasicAuth(config.ankiBasicAuthUser, config.ankiBasicAuthPass || '')}`;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs || ANKI_TIMEOUT_MS);
  const fetchFn = options.fetchImpl || ankiFetch;

  try {
    const res = await fetchFn(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (res.status === 401 || res.status === 403) {
      throw new Error(`AnkiConnect 认证失败 (HTTP ${res.status})，请检查用户名/密码`);
    }
    if (!res.ok) {
      throw new Error(`AnkiConnect 请求失败 (HTTP ${res.status})`);
    }
    const data = (await res.json()) as { result: T; error: string | null };
    if (data.error) {
      throw new Error(`AnkiConnect 错误: ${data.error}`);
    }
    return data.result;
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error('AnkiConnect 连接超时，请确认 Anki 已启动');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function testAnkiConnection(
  config: AnkiRuntimeConfig,
  fetchImpl?: typeof fetch,
): Promise<{ ok: boolean; version?: number; message: string }> {
  try {
    const version = await invokeAnkiConnect<number>('version', {}, config, {
      timeoutMs: PROBE_TIMEOUT_MS,
      fetchImpl,
    });
    return { ok: true, version, message: `AnkiConnect 连接正常 (v${version})` };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : '无法连接到 AnkiConnect',
    };
  }
}

async function ensureDeckAndModel(
  config: AnkiRuntimeConfig,
  fetchImpl?: typeof fetch,
): Promise<void> {
  const cacheKey = `${config.ankiConnectUrl}|${config.ankiDeckName}`;
  if (readyModelCache.has(cacheKey)) return;

  const decks = await invokeAnkiConnect<string[]>('deckNames', {}, config, { fetchImpl });
  if (!Array.isArray(decks) || !decks.includes(config.ankiDeckName)) {
    await invokeAnkiConnect('createDeck', { deck: config.ankiDeckName }, config, { fetchImpl });
  }

  const models = await invokeAnkiConnect<string[]>('modelNames', {}, config, { fetchImpl });
  if (!Array.isArray(models) || !models.includes(WORDFLOW_MODEL_NAME)) {
    const templates = buildCardTemplates();
    await invokeAnkiConnect(
      'createModel',
      {
        modelName: WORDFLOW_MODEL_NAME,
        inOrderFields: [...WORDFLOW_MODEL_FIELDS],
        css: WORDFLOW_CARD_CSS,
        cardTemplates: [
          {
            Name: WORDFLOW_CARD_NAME,
            Front: templates.Front,
            Back: templates.Back,
          },
        ],
      },
      config,
      { fetchImpl },
    );
  }

  readyModelCache.add(cacheKey);
}

async function findExistingNoteId(
  entry: WordFlowEntry,
  config: AnkiRuntimeConfig,
  fetchImpl?: typeof fetch,
): Promise<number | null> {
  if (entry.ankiNoteId) {
    const info = await invokeAnkiConnect<Array<{ noteId?: number }>>(
      'notesInfo',
      { notes: [entry.ankiNoteId] },
      config,
      { fetchImpl },
    );
    if (Array.isArray(info) && info[0]?.noteId) {
      return Number(info[0].noteId);
    }
  }

  const escapedId = String(entry.stableId || '').replace(/"/g, '\\"');
  if (!escapedId) return null;
  const noteIds = await invokeAnkiConnect<number[]>(
    'findNotes',
    { query: `note:"${WORDFLOW_MODEL_NAME}" WordFlowId:"${escapedId}"` },
    config,
    { fetchImpl },
  );
  return Array.isArray(noteIds) && noteIds.length > 0 ? Number(noteIds[0]) : null;
}

/**
 * Sync a single word entry to Anki:
 * - Status 1/2/3 -> upsert WordFlow Card note
 * - Status 4/-1 with existing note -> suspend cards
 */
export async function syncEntryToAnki(
  entry: WordFlowEntry,
  config: AnkiRuntimeConfig,
  options: {
    contexts?: WordFlowContext[];
    fetchImpl?: typeof fetch;
    triggerWebSync?: boolean;
  } = {},
): Promise<{ action: 'added' | 'updated' | 'suspended' | 'skipped'; noteId: number | null }> {
  const fetchImpl = options.fetchImpl;
  const isLearningStatus =
    entry.status === WF_STATUS.LEARNING ||
    entry.status === WF_STATUS.RECOGNIZED ||
    entry.status === WF_STATUS.FAMILIAR;

  if (!isLearningStatus) {
    const existingId = await findExistingNoteId(entry, config, fetchImpl);
    if (!existingId) return { action: 'skipped', noteId: null };
    const cardIds = await invokeAnkiConnect<number[]>(
      'findCards',
      { query: `nid:${existingId}` },
      config,
      { fetchImpl },
    );
    if (Array.isArray(cardIds) && cardIds.length > 0) {
      await invokeAnkiConnect('suspend', { cards: cardIds }, config, { fetchImpl });
    }
    if (options.triggerWebSync && config.ankiAutoWebSync) {
      await invokeAnkiConnect('sync', {}, config, { fetchImpl }).catch(() => undefined);
    }
    return { action: 'suspended', noteId: existingId };
  }

  await ensureDeckAndModel(config, fetchImpl);
  const contexts = options.contexts ?? (await getContextsForEntry(entry.stableId));
  const fields = buildAnkiNoteFields(entry, contexts);
  const existingId = await findExistingNoteId(entry, config, fetchImpl);

  let noteId: number;
  let action: 'added' | 'updated';
  if (existingId) {
    await invokeAnkiConnect('updateNoteFields', { note: { id: existingId, fields } }, config, {
      fetchImpl,
    });
    noteId = existingId;
    action = 'updated';
  } else {
    noteId = await invokeAnkiConnect<number>(
      'addNote',
      {
        note: {
          deckName: config.ankiDeckName,
          modelName: WORDFLOW_MODEL_NAME,
          fields,
          tags: ['wordflow', 'readest'],
          options: { allowDuplicate: false, duplicateScope: 'deck' },
        },
      },
      config,
      { fetchImpl },
    );
    action = 'added';
  }

  if (noteId && entry.ankiNoteId !== noteId) {
    await updateEntryAnkiNoteId(entry.stableId, noteId);
  }

  if (options.triggerWebSync && config.ankiAutoWebSync) {
    await invokeAnkiConnect('sync', {}, config, { fetchImpl }).catch(() => undefined);
  }

  return { action, noteId };
}

export interface BatchAnkiSyncResult {
  added: number;
  updated: number;
  suspended: number;
  failed: number;
  syncedAt: string;
  firstError: string;
}

export async function syncAllEntriesToAnki(
  config: AnkiRuntimeConfig,
  fetchImpl?: typeof fetch,
): Promise<BatchAnkiSyncResult> {
  await ensureDeckAndModel(config, fetchImpl);
  const [entries, contextsByEntry] = await Promise.all([getAllEntries(), getAllContextsByEntry()]);

  let added = 0;
  let updated = 0;
  let suspended = 0;
  let failed = 0;
  let firstError = '';

  for (const entry of entries) {
    const isLearning =
      entry.status === WF_STATUS.LEARNING ||
      entry.status === WF_STATUS.RECOGNIZED ||
      entry.status === WF_STATUS.FAMILIAR;
    if (!isLearning && !entry.ankiNoteId) continue;

    try {
      const res = await syncEntryToAnki(entry, config, {
        contexts: contextsByEntry.get(entry.stableId) || [],
        fetchImpl,
        triggerWebSync: false,
      });
      if (res.action === 'added') added += 1;
      else if (res.action === 'updated') updated += 1;
      else if (res.action === 'suspended') suspended += 1;
    } catch (err) {
      failed += 1;
      if (!firstError) {
        firstError = err instanceof Error ? err.message : '同步词条失败';
      }
    }
  }

  if (config.ankiAutoWebSync && (added > 0 || updated > 0 || suspended > 0)) {
    await invokeAnkiConnect('sync', {}, config, { fetchImpl }).catch(() => undefined);
  }

  return {
    added,
    updated,
    suspended,
    failed,
    syncedAt: new Date().toISOString(),
    firstError,
  };
}
