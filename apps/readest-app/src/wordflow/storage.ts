import { getLemmaCandidates, resolveCanonicalLemma } from './lemmatizer';
import { createStableId, normalizeTerm, stringHash } from './normalization';
import {
  DEFAULT_WORDFLOW_SETTINGS,
  normalizeWordFlowAccent,
  sanitizeWordFlowAccentTokens,
  WF_BACKUP_SCHEMA,
  WF_BACKUP_VERSION,
  WF_STATUS,
  type DictionaryLookupResult,
  type EntryMatchResult,
  type WordFlowAnkiSense,
  type WordFlowBackupV5,
  type WordFlowContext,
  type WordFlowEntry,
  type WordFlowSettings,
  type WordFlowSource,
  type WordFlowStatus,
  type WordFlowTombstone,
} from './types';

const DB_NAME = 'wordflow-readest-db';
const DB_VERSION = 3;
const SETTINGS_KEY = 'wordflow_readest_settings_v1';
const CACHE_TTL_MS = 14 * 24 * 3600 * 1000;
const MAX_BACKUP_BYTES = 20 * 1024 * 1024;
const MAX_STORED_FORMS = 20;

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
    request.onupgradeneeded = (event) => {
      const db = request.result;
      if (!db.objectStoreNames.contains('entries')) {
        const store = db.createObjectStore('entries', { keyPath: 'stableId' });
        store.createIndex('normalizedTerm', 'normalizedTerm', { unique: false });
        store.createIndex('lemma', 'lemma', { unique: false });
      } else {
        const store = request.transaction?.objectStore('entries');
        if (store && !store.indexNames.contains('lemma')) {
          store.createIndex('lemma', 'lemma', { unique: false });
        }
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
      const tx = request.transaction!;
      const entries = tx.objectStore('entries');
      entries.createIndex('status', 'status');
      if (event.oldVersion > 0) {
        void (async () => {
          const ignored = (await reqToPromise(
            entries.index('status').getAll(WF_STATUS.IGNORED),
          )) as WordFlowEntry[];
          for (const entry of ignored) await clearIgnoredExamples(tx, entry);
        })().catch(() => tx.abort());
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

async function clearIgnoredExamples(tx: IDBTransaction, entry: WordFlowEntry): Promise<void> {
  const contexts = tx.objectStore('contexts');
  const examples = (await reqToPromise(
    contexts.index('entryStableId').getAll(entry.stableId),
  )) as WordFlowContext[];
  const tombstones = tx.objectStore('tombstones');
  const now = Date.now();
  for (const example of examples) {
    tombstones.put({
      stableId: example.stableId,
      entryStableId: entry.stableId,
      entityType: 'context',
      deletedAt: Math.max(now, recordTime(example)),
    } satisfies WordFlowTombstone);
    contexts.delete(example.stableId);
  }
  if (entry.ankiExampleStableId || entry.ankiSenses?.length) {
    entry.ankiExampleStableId = '';
    entry.ankiSenses = [];
    tx.objectStore('entries').put(entry);
  }
}

export function loadWordFlowSettings(): WordFlowSettings {
  if (typeof window === 'undefined') return { ...DEFAULT_WORDFLOW_SETTINGS };
  try {
    const raw = window.localStorage.getItem(SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_WORDFLOW_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<WordFlowSettings>;
    const accentTheme = normalizeWordFlowAccent(parsed.accentTheme);
    const accentTokens =
      accentTheme === 'custom' ? sanitizeWordFlowAccentTokens(parsed.accentTokens) : null;
    return {
      ...DEFAULT_WORDFLOW_SETTINGS,
      ...parsed,
      accentTheme: accentTheme === 'custom' && !accentTokens ? 'teal' : accentTheme,
      accentTokens,
      colors: {
        ...DEFAULT_WORDFLOW_SETTINGS.colors,
        ...(parsed.colors || {}),
      },
    };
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

function mergeStoredForms(
  existingForms: string[] | undefined,
  matchedForm: string,
  normalizedTerm: string,
): string[] {
  const list = Array.isArray(existingForms)
    ? [...new Set(existingForms.map(normalizeTerm).filter((f) => f && f !== normalizedTerm))]
    : [];
  const cleanForm = normalizeTerm(matchedForm);
  if (cleanForm && cleanForm !== normalizedTerm && !list.includes(cleanForm)) {
    list.push(cleanForm);
  }
  return list.slice(0, MAX_STORED_FORMS);
}

function pickBestFamilyEntry(entries: WordFlowEntry[]): WordFlowEntry | null {
  const eligible = entries.filter((entry) => entry && !entry.exactOnly);
  if (!eligible.length) return null;
  return (
    eligible.slice().sort((a, b) => {
      const aIgnored = Number(a.status) === WF_STATUS.IGNORED ? 1 : 0;
      const bIgnored = Number(b.status) === WF_STATUS.IGNORED ? 1 : 0;
      if (aIgnored !== bIgnored) return aIgnored - bIgnored;
      const statusDiff = Number(b.status || 0) - Number(a.status || 0);
      if (statusDiff !== 0) return statusDiff;
      return Number(b.updatedAt || 0) - Number(a.updatedAt || 0);
    })[0] || null
  );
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

export async function findMatchingEntry(
  term: string,
  options: { lemmaMatchingEnabled?: boolean; dictLemmaHint?: string } = {},
): Promise<EntryMatchResult> {
  const normalized = normalizeTerm(term);
  const lemmaMatchingEnabled = options.lemmaMatchingEnabled !== false;
  if (!normalized) {
    return {
      entry: null,
      matchType: 'none',
      queriedTerm: '',
      matchedTerm: '',
      suggestedLemma: '',
    };
  }

  const db = await openDb();
  const tx = db.transaction('entries', 'readonly');
  const entryStore = tx.objectStore('entries');
  const normIndex = entryStore.index('normalizedTerm');

  const exactMatches = (await reqToPromise(normIndex.getAll(normalized))) as WordFlowEntry[];
  if (exactMatches[0]) {
    return {
      entry: exactMatches[0],
      matchType: 'exact',
      queriedTerm: normalized,
      matchedTerm: exactMatches[0].normalizedTerm,
      suggestedLemma: exactMatches[0].lemma || exactMatches[0].normalizedTerm,
    };
  }

  if (!lemmaMatchingEnabled || normalized.includes(' ')) {
    return {
      entry: null,
      matchType: 'none',
      queriedTerm: normalized,
      matchedTerm: '',
      suggestedLemma: normalized,
    };
  }

  const cleanHint = normalizeTerm(options.dictLemmaHint);
  const candidateLemmas: string[] = [];
  const seen = new Set<string>([normalized]);
  if (cleanHint && !cleanHint.includes(' ') && !seen.has(cleanHint)) {
    seen.add(cleanHint);
    candidateLemmas.push(cleanHint);
  }
  for (const candidate of getLemmaCandidates(normalized)) {
    if (candidate.confidence === 'low') continue;
    if (!seen.has(candidate.lemma)) {
      seen.add(candidate.lemma);
      candidateLemmas.push(candidate.lemma);
    }
  }

  for (const candidateLemma of candidateLemmas) {
    const baseMatches = (await reqToPromise(normIndex.getAll(candidateLemma))) as WordFlowEntry[];
    if (baseMatches[0]) {
      return {
        entry: baseMatches[0],
        matchType: 'lemma',
        queriedTerm: normalized,
        matchedTerm: baseMatches[0].normalizedTerm,
        suggestedLemma: baseMatches[0].normalizedTerm,
      };
    }
  }

  if (entryStore.indexNames.contains('lemma')) {
    const lemmaIndex = entryStore.index('lemma');
    const familyKeys = [normalized, ...candidateLemmas];
    const familyBuckets = await Promise.all(
      familyKeys.map((key) => reqToPromise(lemmaIndex.getAll(key)) as Promise<WordFlowEntry[]>),
    );
    const bestFamily = pickBestFamilyEntry(familyBuckets.flat());
    if (bestFamily) {
      return {
        entry: bestFamily,
        matchType: 'family',
        queriedTerm: normalized,
        matchedTerm: bestFamily.normalizedTerm,
        suggestedLemma: bestFamily.lemma || bestFamily.normalizedTerm,
      };
    }
  }

  return {
    entry: null,
    matchType: 'none',
    queriedTerm: normalized,
    matchedTerm: '',
    suggestedLemma: resolveCanonicalLemma(normalized, cleanHint),
  };
}

export async function getContextSource(stableId: string): Promise<WordFlowSource | undefined> {
  const db = await openDb();
  const store = db.transaction('sources', 'readonly').objectStore('sources');
  return reqToPromise(store.get(stableId)) as Promise<WordFlowSource | undefined>;
}

export async function getContextsForEntry(entryStableId: string): Promise<WordFlowContext[]> {
  const db = await openDb();
  const tx = db.transaction(['contexts', 'sources'], 'readonly');
  const index = tx.objectStore('contexts').index('entryStableId');
  const rows = (await reqToPromise(index.getAll(entryStableId))) as WordFlowContext[];
  const sourceStore = tx.objectStore('sources');
  const missingIds = [
    ...new Set(
      rows
        .filter((row) => row.sourceStableId && (!row.sourceTitle || !row.sourceUrl))
        .map((row) => row.sourceStableId as string),
    ),
  ];
  const sourceMap = new Map<string, WordFlowSource>();
  for (const sourceId of missingIds) {
    const src = (await reqToPromise(sourceStore.get(sourceId))) as WordFlowSource | undefined;
    if (src) sourceMap.set(sourceId, src);
  }
  const enriched = rows.map((row) => {
    if (!row.sourceStableId) return row;
    const src = sourceMap.get(row.sourceStableId);
    if (!src) return row;
    return {
      ...row,
      sourceTitle: row.sourceTitle || src.title || '',
      sourceUrl: row.sourceUrl || src.url || '',
    };
  });
  return enriched.sort(
    (a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0),
  );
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
  lemmaMatchingEnabled?: boolean;
  saveAsExactForm?: boolean;
  dictLemmaHint?: string;
  maxContexts?: number;
}

export interface SaveWordResult {
  entry: WordFlowEntry;
  savedContext: WordFlowContext | null;
  contextNeedsTranslation: boolean;
}

const INFLECTION_GLOSS_RE =
  /(?:^|原型\s*[:：]\s*)(?:[a-z][a-z'-]*\s*)?是\s*[a-z][a-z'-]+\s*的\s*(?:过去式|过去分词|现在分词|第三人称单数|复数|比较级|最高级|变体)|(?:的(?:过去式|过去分词|现在分词|第三人称单数|复数|比较级|最高级|变体))|(?:past tense|past participle|present participle|plural|comparative|superlative|third[- ]person singular)\s+of\b/i;

export function isPureInflectionDict(
  dictResult: DictionaryLookupResult | null | undefined,
  surfaceTerm: string,
  lemma: string,
): boolean {
  const surface = normalizeTerm(surfaceTerm);
  const base = normalizeTerm(lemma);
  if (!surface || !base || surface === base || surface.includes(' ')) return false;
  const defs = Array.isArray(dictResult?.definitions) ? dictResult.definitions : [];
  const defTexts = defs.map((d) => String(d?.meaning || '').trim()).filter(Boolean);
  if (defTexts.length > 0) {
    return defTexts.every((text) => INFLECTION_GLOSS_RE.test(text));
  }
  const rawTrans = String(dictResult?.translation || '').trim();
  if (!rawTrans) return true;
  const parts = rawTrans
    .split(/[|\n]/)
    .map((p) => p.trim())
    .filter((p) => p && !/^\[[^\]]+\](?:\s*[-–]\s*K\d+)?$/i.test(p));
  if (!parts.length) return true;
  return parts.every((part) => INFLECTION_GLOSS_RE.test(part));
}

export async function saveWordEntry(input: SaveWordInput): Promise<SaveWordResult> {
  const rawNormalized = normalizeTerm(input.term);
  if (!rawNormalized) throw new Error('Invalid empty term');

  const dictLemmaHint = input.dictLemmaHint || input.dictionary?.lemma || '';
  const targetTerm = rawNormalized;
  const targetDisplayForm = input.displayForm?.trim() || input.term.trim();
  const targetLemma = rawNormalized.includes(' ')
    ? rawNormalized
    : resolveCanonicalLemma(rawNormalized, dictLemmaHint);
  const isNonLemma = Boolean(
    !rawNormalized.includes(' ') && targetLemma && targetLemma !== rawNormalized,
  );
  const matchedForm = '';
  const exactOnly: boolean | undefined = input.saveAsExactForm ? true : undefined;

  const normalizedTerm = targetTerm;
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
  const resolvedExactOnly =
    exactOnly !== undefined
      ? exactOnly
      : existing?.exactOnly !== undefined
        ? Boolean(existing.exactOnly)
        : isNonLemma;
  const mergedEntry: WordFlowEntry = {
    ...(existing || {}),
    stableId,
    normalizedTerm,
    displayForm: existing?.displayForm || targetDisplayForm || normalizedTerm,
    lemma: existing?.lemma || targetLemma || normalizedTerm,
    forms: mergeStoredForms(existing?.forms, matchedForm, normalizedTerm),
    exactOnly: resolvedExactOnly,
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
  if (mergedEntry.status === WF_STATUS.IGNORED) {
    await clearIgnoredExamples(tx, mergedEntry);
  } else if (trimmedSentence) {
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
        matchedForm: matchedForm || sameContext.matchedForm || '',
        translation: nextTranslation,
        sentenceTranslation: nextTranslation,
        sourceStableId: sourceStableId ?? sameContext.sourceStableId ?? null,
        sourceTitle: input.bookTitle || sameContext.sourceTitle || '',
        updatedAt: now,
      };
      contextStore.put(savedContext);
      contextNeedsTranslation = manualTrans === undefined && !nextTranslation;
    } else {
      const maxContexts = Math.max(1, Math.min(20, Math.floor(Number(input.maxContexts) || 3)));
      if (existingContexts.length >= maxContexts) {
        const sortedContexts = [...existingContexts].sort(
          (a, b) => (a.createdAt || 0) - (b.createdAt || 0) || a.stableId.localeCompare(b.stableId),
        );
        const explicitPinned = String(mergedEntry.ankiExampleStableId || '').trim();
        const hasExplicitPinned =
          explicitPinned && sortedContexts.some((c) => c.stableId === explicitPinned);
        const protectedId = hasExplicitPinned
          ? explicitPinned
          : String(sortedContexts[0]?.stableId || '').trim();
        const evictable = protectedId
          ? sortedContexts.filter((c) => c.stableId !== protectedId)
          : sortedContexts;
        const toRemoveCount = Math.min(evictable.length, sortedContexts.length - maxContexts + 1);
        for (let i = 0; i < toRemoveCount; i++) {
          const victim = evictable[i];
          if (victim) {
            contextStore.delete(victim.stableId);
          }
        }
      }

      const initialTranslation = manualTrans || '';
      savedContext = {
        stableId: createStableId('context'),
        entryStableId: stableId,
        sourceStableId,
        sentence: trimmedSentence,
        matchedForm: matchedForm || '',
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
  const tx = db.transaction(['entries', 'contexts'], 'readwrite');
  const store = tx.objectStore('contexts');
  const existing = (await reqToPromise(store.get(contextStableId))) as WordFlowContext | undefined;
  if (!existing || existing.sentence.trim() !== expectedSentence.trim()) {
    await txDone(tx);
    return null;
  }
  const parent = (await reqToPromise(tx.objectStore('entries').get(existing.entryStableId))) as
    | WordFlowEntry
    | undefined;
  if (!parent || parent.status === WF_STATUS.IGNORED) {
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
  const tombstonesMap = new Map(existingTombstones.map((t) => [t.stableId, t]));

  let tombstoneCount = 0;
  for (const t of parsed.deletedTombstones || []) {
    if (!t?.stableId) continue;
    const previous = tombstonesMap.get(t.stableId);
    const mergedAt = Math.max(previous?.deletedAt || 0, Number(t.deletedAt) || 0);
    const merged: WordFlowTombstone = {
      stableId: t.stableId,
      entityType: t.entityType || 'unknown',
      entryStableId: previous?.entryStableId || t.entryStableId,
      deletedAt: mergedAt,
    };
    tombstonesMap.set(t.stableId, merged);
    tombstoneStore.put(merged);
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
  const ignoredIds = new Set<string>();
  for (const row of existingAllEntries) {
    termToStableId.set(row.normalizedTerm, row.stableId);
    if (row.status === WF_STATUS.IGNORED) ignoredIds.add(row.stableId);
  }

  const importedIdRemap = new Map<string, string>();
  let entryCount = 0;
  for (const entry of parsed.entries) {
    if (!entry?.stableId) continue;
    const deletedAt = tombstonesMap.get(entry.stableId)?.deletedAt;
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
      const isPhrase = normalizedTerm.includes(' ') ? 1 : 0;
      const resolvedLemma =
        normalizeTerm(entry.lemma) ||
        (isPhrase ? normalizedTerm : resolveCanonicalLemma(normalizedTerm));
      const sanitizedForms = Array.isArray(entry.forms)
        ? [
            ...new Set(entry.forms.map(normalizeTerm).filter((f) => f && f !== normalizedTerm)),
          ].slice(0, MAX_STORED_FORMS)
        : existing?.forms || [];
      const mergedEntry: WordFlowEntry = {
        ...existing,
        ...entry,
        stableId: targetStableId,
        normalizedTerm,
        displayForm: entry.displayForm || normalizedTerm,
        lemma: resolvedLemma,
        forms: sanitizedForms,
        exactOnly:
          entry.exactOnly !== undefined ? Boolean(entry.exactOnly) : Boolean(existing?.exactOnly),
        ankiSenses: entry.ankiSenses !== undefined ? entry.ankiSenses : existing?.ankiSenses,
        language: 'en',
        status: validStatus,
        isPhrase,
      };
      entryStore.put(mergedEntry);
      if (validStatus === WF_STATUS.IGNORED) {
        ignoredIds.add(targetStableId);
        await clearIgnoredExamples(tx, mergedEntry);
      } else {
        ignoredIds.delete(targetStableId);
      }
    } else if (
      existing &&
      existing.status !== WF_STATUS.IGNORED &&
      entry.ankiSenses !== undefined
    ) {
      entryStore.put({
        ...existing,
        ankiSenses: entry.ankiSenses,
      });
    }
    entryCount += 1;
  }

  let contextCount = 0;
  for (const ctx of parsed.contexts) {
    if (!ctx?.stableId || !ctx.sentence?.trim()) continue;
    const deletedAt = (
      (await reqToPromise(tombstoneStore.get(ctx.stableId))) as WordFlowTombstone | undefined
    )?.deletedAt;
    if (deletedAt && recordTime(ctx) <= deletedAt) continue;
    const mappedEntryId = importedIdRemap.get(ctx.entryStableId) || ctx.entryStableId;
    if (ignoredIds.has(mappedEntryId)) continue;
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

export async function updateEntryAnkiSenses(
  entryStableId: string,
  ankiSenses: WordFlowAnkiSense[],
): Promise<WordFlowEntry | null> {
  if (!entryStableId) return null;
  const db = await openDb();
  const tx = db.transaction('entries', 'readwrite');
  const store = tx.objectStore('entries');
  const existing = (await reqToPromise(store.get(entryStableId))) as WordFlowEntry | undefined;
  if (!existing || existing.status === WF_STATUS.IGNORED) {
    await txDone(tx);
    return null;
  }
  const updated: WordFlowEntry = {
    ...existing,
    ankiSenses,
  };
  store.put(updated);
  await txDone(tx);
  return updated;
}

export async function backfillEntryDictionary(
  entryStableId: string,
  dict: Pick<DictionaryLookupResult, 'translation' | 'definitions' | 'phonetics'>,
): Promise<WordFlowEntry | null> {
  if (!entryStableId) return null;
  const hasTranslation = Boolean(String(dict.translation || '').trim());
  const hasDefinitions = Array.isArray(dict.definitions) && dict.definitions.length > 0;
  if (!hasTranslation && !hasDefinitions) return null;
  const db = await openDb();
  const tx = db.transaction('entries', 'readwrite');
  const store = tx.objectStore('entries');
  const existing = (await reqToPromise(store.get(entryStableId))) as WordFlowEntry | undefined;
  if (!existing) {
    await txDone(tx);
    return null;
  }
  const now = Date.now();
  const updated: WordFlowEntry = {
    ...existing,
    translation: existing.translation || dict.translation || '',
    definitions: existing.definitions?.length ? existing.definitions : dict.definitions || [],
    phonetics:
      existing.phonetics?.us || existing.phonetics?.uk ? existing.phonetics : dict.phonetics || {},
    updatedAt: Math.max(now, Number(existing.updatedAt || 0)),
  };
  store.put(updated);
  await txDone(tx);
  return updated;
}
