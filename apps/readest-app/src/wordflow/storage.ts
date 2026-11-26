import { createStableId, normalizeTerm, stringHash } from './normalization';
import {
  DEFAULT_WORDFLOW_SETTINGS,
  WF_BACKUP_SCHEMA,
  WF_BACKUP_VERSION,
  WF_STATUS,
  type DictionaryLookupResult,
  type WordFlowBackupV5,
  type WordFlowContext,
  type WordFlowEntry,
  type WordFlowSettings,
  type WordFlowSource,
  type WordFlowStatus,
  type WordFlowTombstone,
} from './types';

const DB_NAME = 'wordflow-readest-db';
const DB_VERSION = 1;
const SETTINGS_KEY = 'wordflow_readest_settings_v1';
const CACHE_TTL_MS = 14 * 24 * 3600 * 1000;
const MAX_BACKUP_BYTES = 20 * 1024 * 1024;

interface DictCacheRecord {
  key: string;
  value: DictionaryLookupResult;
  expiresAt: number;
}

interface PassthroughRecord {
  key: 'clozeItems' | 'clozeAttempts' | 'clozeSessions';
  records: Record<string, unknown>[];
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is unavailable in this environment'));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains('entries')) {
        const store = db.createObjectStore('entries', { keyPath: 'stableId' });
        store.createIndex('normalizedTerm', 'normalizedTerm', { unique: false });
      }
      if (!db.objectStoreNames.contains('contexts')) {
        const store = db.createObjectStore('contexts', { keyPath: 'stableId' });
        store.createIndex('entryStableId', 'entryStableId', { unique: false });
      }
      if (!db.objectStoreNames.contains('sources')) {
        db.createObjectStore('sources', { keyPath: 'stableId' });
      }
      if (!db.objectStoreNames.contains('tombstones')) {
        db.createObjectStore('tombstones', { keyPath: 'stableId' });
      }
      if (!db.objectStoreNames.contains('passthrough')) {
        db.createObjectStore('passthrough', { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains('dictCache')) {
        db.createObjectStore('dictCache', { keyPath: 'key' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Failed to open WordFlow DB'));
  });
  return dbPromise;
}

function reqToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  });
}

function recordTime(record?: {
  updatedAt?: unknown;
  createdAt?: unknown;
  lastSeenAt?: unknown;
}): number {
  return Number(record?.updatedAt || record?.createdAt || record?.lastSeenAt || 0);
}

export function loadWordFlowSettings(): WordFlowSettings {
  if (typeof window === 'undefined') return { ...DEFAULT_WORDFLOW_SETTINGS };
  try {
    const raw = window.localStorage.getItem(SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_WORDFLOW_SETTINGS };
    return { ...DEFAULT_WORDFLOW_SETTINGS, ...(JSON.parse(raw) as Partial<WordFlowSettings>) };
  } catch {
    return { ...DEFAULT_WORDFLOW_SETTINGS };
  }
}

export function saveWordFlowSettings(next: WordFlowSettings): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(next));
  } catch (err) {
    console.warn('Failed to persist WordFlow settings:', err);
  }
}

export async function getAllEntries(): Promise<WordFlowEntry[]> {
  const db = await openDb();
  const tx = db.transaction('entries', 'readonly');
  return reqToPromise(tx.objectStore('entries').getAll());
}

export async function getEntryByTerm(term: string): Promise<WordFlowEntry | null> {
  const normalized = normalizeTerm(term);
  if (!normalized) return null;
  const db = await openDb();
  const tx = db.transaction('entries', 'readonly');
  const index = tx.objectStore('entries').index('normalizedTerm');
  const matches = (await reqToPromise(index.getAll(normalized))) as WordFlowEntry[];
  return matches[0] || null;
}

export async function getContextsForEntry(entryStableId: string): Promise<WordFlowContext[]> {
  const db = await openDb();
  const tx = db.transaction('contexts', 'readonly');
  const index = tx.objectStore('contexts').index('entryStableId');
  const rows = (await reqToPromise(index.getAll(entryStableId))) as WordFlowContext[];
  return rows.sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
}

export async function getAllContextsByEntry(): Promise<Map<string, WordFlowContext[]>> {
  const db = await openDb();
  const tx = db.transaction('contexts', 'readonly');
  const all = (await reqToPromise(tx.objectStore('contexts').getAll())) as WordFlowContext[];
  const map = new Map<string, WordFlowContext[]>();
  for (const ctx of all) {
    const list = map.get(ctx.entryStableId) || [];
    list.push(ctx);
    map.set(ctx.entryStableId, list);
  }
  return map;
}

export async function updateEntryAnkiNoteId(
  stableId: string,
  ankiNoteId: number | null,
): Promise<void> {
  const db = await openDb();
  const tx = db.transaction('entries', 'readwrite');
  const store = tx.objectStore('entries');
  const existing = (await reqToPromise(store.get(stableId))) as WordFlowEntry | undefined;
  if (existing) {
    store.put({ ...existing, ankiNoteId });
  }
  await txDone(tx);
}

export async function getDictCache(key: string): Promise<DictionaryLookupResult | null> {
  try {
    const db = await openDb();
    const tx = db.transaction('dictCache', 'readonly');
    const row = (await reqToPromise(tx.objectStore('dictCache').get(key))) as
      | DictCacheRecord
      | undefined;
    if (!row || row.expiresAt < Date.now()) return null;
    return row.value;
  } catch {
    return null;
  }
}

export async function setDictCache(key: string, value: DictionaryLookupResult): Promise<void> {
  try {
    const db = await openDb();
    const tx = db.transaction('dictCache', 'readwrite');
    tx.objectStore('dictCache').put({
      key,
      value,
      expiresAt: Date.now() + CACHE_TTL_MS,
    } satisfies DictCacheRecord);
    await txDone(tx);
  } catch (err) {
    console.warn('Failed to write WordFlow dict cache:', err);
  }
}

export interface SaveWordInput {
  term: string;
  displayForm?: string;
  status: WordFlowStatus;
  customDefinition?: string;
  dictionary?: DictionaryLookupResult | null;
  sentence?: string;
  sentenceTranslation?: string;
  bookTitle?: string;
  bookKey?: string;
}

export interface SaveWordResult {
  entry: WordFlowEntry;
  savedContext: WordFlowContext | null;
  contextNeedsTranslation: boolean;
}

export async function saveWordEntry(input: SaveWordInput): Promise<SaveWordResult> {
  const normalizedTerm = normalizeTerm(input.term);
  if (!normalizedTerm) throw new Error('Invalid empty term');

  const db = await openDb();
  const now = Date.now();
  const tx = db.transaction(['entries', 'contexts', 'sources', 'tombstones'], 'readwrite');
  const entryStore = tx.objectStore('entries');
  const contextStore = tx.objectStore('contexts');
  const sourceStore = tx.objectStore('sources');
  const tombstoneStore = tx.objectStore('tombstones');

  const existingList = (await reqToPromise(
    entryStore.index('normalizedTerm').getAll(normalizedTerm),
  )) as WordFlowEntry[];
  const existing = existingList[0] || null;

  const isPhrase = normalizedTerm.includes(' ') ? 1 : 0;
  const stableId = existing?.stableId || createStableId('entry');
  const mergedEntry: WordFlowEntry = {
    ...(existing || {}),
    stableId,
    normalizedTerm,
    displayForm: input.displayForm?.trim() || existing?.displayForm || input.term.trim(),
    lemma: existing?.lemma || normalizedTerm,
    forms: existing?.forms || [],
    language: 'en',
    status: input.status,
    isPhrase,
    translation: input.dictionary?.translation || existing?.translation || '',
    definitions: input.dictionary?.definitions?.length
      ? input.dictionary.definitions
      : existing?.definitions || [],
    phonetics:
      input.dictionary?.phonetics &&
      (input.dictionary.phonetics.us || input.dictionary.phonetics.uk)
        ? input.dictionary.phonetics
        : existing?.phonetics || {},
    customDefinition:
      input.customDefinition !== undefined
        ? input.customDefinition.trim()
        : existing?.customDefinition || '',
    createdAt: existing?.createdAt || now,
    updatedAt: now,
    lastSeenAt: now,
  };

  entryStore.put(mergedEntry);
  // If this word was previously deleted, remove its tombstone since user re-saved it
  tombstoneStore.delete(stableId);

  let savedContext: WordFlowContext | null = null;
  let contextNeedsTranslation = false;

  const trimmedSentence = (input.sentence || '').trim();
  if (trimmedSentence) {
    let sourceStableId: string | null = null;
    if (input.bookKey || input.bookTitle) {
      const sourceKey = `readest:${input.bookKey || stringHash(input.bookTitle)}`;
      sourceStableId = `source:${stringHash(sourceKey)}`;
      const existingSource = (await reqToPromise(sourceStore.get(sourceStableId))) as
        | WordFlowSource
        | undefined;
      sourceStore.put({
        stableId: sourceStableId,
        sourceKey,
        title: input.bookTitle || existingSource?.title || 'Readest Book',
        url: `readest://book/${encodeURIComponent(input.bookKey || 'unknown')}`,
        createdAt: existingSource?.createdAt || now,
        updatedAt: now,
      } satisfies WordFlowSource);
    }

    const fingerprint = stringHash(trimmedSentence);
    const existingContexts = (await reqToPromise(
      contextStore.index('entryStableId').getAll(stableId),
    )) as WordFlowContext[];
    const sameContext = existingContexts.find((c) => c.fingerprint === fingerprint);
    const manualTrans =
      input.sentenceTranslation !== undefined ? input.sentenceTranslation.trim() : undefined;

    if (sameContext) {
      const nextTranslation =
        manualTrans !== undefined
          ? manualTrans
          : String(sameContext.translation || sameContext.sentenceTranslation || '').trim();
      savedContext = {
        ...sameContext,
        sentence: trimmedSentence,
        translation: nextTranslation,
        sentenceTranslation: nextTranslation,
        sourceStableId: sourceStableId ?? sameContext.sourceStableId ?? null,
        sourceTitle: input.bookTitle || sameContext.sourceTitle || '',
        updatedAt: now,
      };
      contextStore.put(savedContext);
      contextNeedsTranslation = manualTrans === undefined && !nextTranslation;
    } else {
      const initialTranslation = manualTrans || '';
      savedContext = {
        stableId: createStableId('context'),
        entryStableId: stableId,
        sourceStableId,
        sentence: trimmedSentence,
        translation: initialTranslation,
        sentenceTranslation: initialTranslation,
        sourceTitle: input.bookTitle || '',
        sourceUrl: input.bookKey ? `readest://book/${encodeURIComponent(input.bookKey)}` : '',
        fingerprint,
        createdAt: now,
        updatedAt: now,
      };
      contextStore.put(savedContext);
      contextNeedsTranslation = !initialTranslation;
    }
  }

  await txDone(tx);
  return { entry: mergedEntry, savedContext, contextNeedsTranslation };
}

export async function updateContextTranslation(
  contextStableId: string,
  expectedSentence: string,
  translation: string,
): Promise<WordFlowContext | null> {
  const trimmed = translation.trim();
  if (!contextStableId || !trimmed) return null;
  const db = await openDb();
  const tx = db.transaction('contexts', 'readwrite');
  const store = tx.objectStore('contexts');
  const existing = (await reqToPromise(store.get(contextStableId))) as WordFlowContext | undefined;
  if (!existing || existing.sentence.trim() !== expectedSentence.trim()) {
    await txDone(tx);
    return null;
  }
  const updated: WordFlowContext = {
    ...existing,
    translation: trimmed,
    sentenceTranslation: trimmed,
    updatedAt: Date.now(),
  };
  store.put(updated);
  await txDone(tx);
  return updated;
}

export async function exportBackupV5(): Promise<WordFlowBackupV5> {
  const db = await openDb();
  const tx = db.transaction(
    ['entries', 'contexts', 'sources', 'tombstones', 'passthrough'],
    'readonly',
  );
  const [entries, contexts, sources, deletedTombstones, passthroughRows] = await Promise.all([
    reqToPromise(tx.objectStore('entries').getAll()) as Promise<WordFlowEntry[]>,
    reqToPromise(tx.objectStore('contexts').getAll()) as Promise<WordFlowContext[]>,
    reqToPromise(tx.objectStore('sources').getAll()) as Promise<WordFlowSource[]>,
    reqToPromise(tx.objectStore('tombstones').getAll()) as Promise<WordFlowTombstone[]>,
    reqToPromise(tx.objectStore('passthrough').getAll()) as Promise<PassthroughRecord[]>,
  ]);

  const passthroughMap = new Map(passthroughRows.map((r) => [r.key, r.records]));

  return {
    schema: WF_BACKUP_SCHEMA,
    version: WF_BACKUP_VERSION,
    exportedAt: new Date().toISOString(),
    entries,
    sources,
    contexts,
    clozeItems: passthroughMap.get('clozeItems') || [],
    clozeAttempts: passthroughMap.get('clozeAttempts') || [],
    clozeSessions: passthroughMap.get('clozeSessions') || [],
    deletedTombstones,
  };
}

export interface ImportSummary {
  entries: number;
  contexts: number;
  tombstones: number;
}

export async function importBackupV5(input: string | WordFlowBackupV5): Promise<ImportSummary> {
  const rawText = typeof input === 'string' ? input : JSON.stringify(input);
  if (new TextEncoder().encode(rawText).length > MAX_BACKUP_BYTES) {
    throw new Error('备份文件超过 20MB 限制');
  }
  let parsed: WordFlowBackupV5;
  try {
    parsed = typeof input === 'string' ? (JSON.parse(input) as WordFlowBackupV5) : input;
  } catch {
    throw new Error('备份文件不是有效的 JSON');
  }

  if (parsed?.schema !== WF_BACKUP_SCHEMA || parsed?.version !== WF_BACKUP_VERSION) {
    throw new Error('仅支持 WordFlow v5 备份格式，请先在 Chrome 扩展中导出最新备份');
  }
  if (!Array.isArray(parsed.entries) || !Array.isArray(parsed.contexts)) {
    throw new Error('备份缺少 entries 或 contexts 数据');
  }

  const db = await openDb();
  const tx = db.transaction(
    ['entries', 'contexts', 'sources', 'tombstones', 'passthrough'],
    'readwrite',
  );
  const entryStore = tx.objectStore('entries');
  const contextStore = tx.objectStore('contexts');
  const sourceStore = tx.objectStore('sources');
  const tombstoneStore = tx.objectStore('tombstones');
  const passthroughStore = tx.objectStore('passthrough');

  const existingTombstones = (await reqToPromise(tombstoneStore.getAll())) as WordFlowTombstone[];
  const tombstonesMap = new Map<string, number>();
  for (const t of existingTombstones) {
    if (t.stableId) tombstonesMap.set(t.stableId, t.deletedAt || 0);
  }

  let tombstoneCount = 0;
  for (const t of parsed.deletedTombstones || []) {
    if (!t?.stableId) continue;
    const mergedAt = Math.max(tombstonesMap.get(t.stableId) || 0, Number(t.deletedAt) || 0);
    tombstonesMap.set(t.stableId, mergedAt);
    tombstoneStore.put({
      stableId: t.stableId,
      entityType: t.entityType || 'unknown',
      deletedAt: mergedAt,
    });
    tombstoneCount += 1;

    const localEntry = (await reqToPromise(entryStore.get(t.stableId))) as
      | WordFlowEntry
      | undefined;
    if (localEntry && recordTime(localEntry) <= mergedAt) {
      entryStore.delete(t.stableId);
    }
    const localCtx = (await reqToPromise(contextStore.get(t.stableId))) as
      | WordFlowContext
      | undefined;
    if (localCtx && recordTime(localCtx) <= mergedAt) {
      contextStore.delete(t.stableId);
    }
  }

  for (const source of parsed.sources || []) {
    if (!source?.stableId) continue;
    const existing = (await reqToPromise(sourceStore.get(source.stableId))) as
      | WordFlowSource
      | undefined;
    if (!existing || recordTime(source) >= recordTime(existing)) {
      sourceStore.put(source);
    }
  }

  const termToStableId = new Map<string, string>();
  const existingAllEntries = (await reqToPromise(entryStore.getAll())) as WordFlowEntry[];
  for (const row of existingAllEntries) {
    termToStableId.set(row.normalizedTerm, row.stableId);
  }

  const importedIdRemap = new Map<string, string>();
  let entryCount = 0;
  for (const entry of parsed.entries) {
    if (!entry?.stableId) continue;
    const deletedAt = tombstonesMap.get(entry.stableId);
    if (deletedAt && recordTime(entry) <= deletedAt) continue;
    const normalizedTerm = normalizeTerm(entry.normalizedTerm);
    if (!normalizedTerm) continue;

    const existingByStable = (await reqToPromise(entryStore.get(entry.stableId))) as
      | WordFlowEntry
      | undefined;
    const existingStableByTerm = termToStableId.get(normalizedTerm);
    const existing =
      existingByStable ||
      (existingStableByTerm
        ? ((await reqToPromise(entryStore.get(existingStableByTerm))) as WordFlowEntry | undefined)
        : undefined);

    const targetStableId = existing?.stableId || entry.stableId;
    importedIdRemap.set(entry.stableId, targetStableId);
    termToStableId.set(normalizedTerm, targetStableId);

    if (!existing || recordTime(entry) >= recordTime(existing)) {
      const validStatus = [-1, 0, 1, 2, 3, 4].includes(Number(entry.status))
        ? (Number(entry.status) as WordFlowStatus)
        : WF_STATUS.LEARNING;
      entryStore.put({
        ...existing,
        ...entry,
        stableId: targetStableId,
        normalizedTerm,
        displayForm: entry.displayForm || normalizedTerm,
        language: 'en',
        status: validStatus,
        isPhrase: normalizedTerm.includes(' ') ? 1 : 0,
      });
    }
    entryCount += 1;
  }

  let contextCount = 0;
  for (const ctx of parsed.contexts) {
    if (!ctx?.stableId || !ctx.sentence?.trim()) continue;
    const deletedAt = tombstonesMap.get(ctx.stableId);
    if (deletedAt && recordTime(ctx) <= deletedAt) continue;
    const mappedEntryId = importedIdRemap.get(ctx.entryStableId) || ctx.entryStableId;
    const existing = (await reqToPromise(contextStore.get(ctx.stableId))) as
      | WordFlowContext
      | undefined;
    if (!existing || recordTime(ctx) >= recordTime(existing)) {
      contextStore.put({
        ...ctx,
        entryStableId: mappedEntryId,
        fingerprint: ctx.fingerprint || stringHash(ctx.sentence.trim()),
      });
    }
    contextCount += 1;
  }

  // Preserve extension-only cloze review tables losslessly for round-trip sync
  const passthroughKeys = ['clozeItems', 'clozeAttempts', 'clozeSessions'] as const;
  for (const key of passthroughKeys) {
    const incoming = parsed[key];
    if (Array.isArray(incoming) && incoming.length > 0) {
      passthroughStore.put({ key, records: incoming } satisfies PassthroughRecord);
    }
  }

  await txDone(tx);
  return { entries: entryCount, contexts: contextCount, tombstones: tombstoneCount };
}
