import { isTauriAppPlatform } from '@/services/environment';
import { extractLemmaFromDictText, resolveCanonicalLemma } from './lemmatizer';
import { normalizeTerm } from './normalization';
import { getDictCache, setDictCache } from './storage';
import { buildSyncServerHeaders } from './syncServer';
import type {
  DictionaryLookupResult,
  WordFlowDefinitionItem,
  WordFlowPhonetics,
  WordFlowSettings,
} from './types';

const LOOKUP_TIMEOUT_MS = 5500;
const NAS_TIMEOUT_MS = 3000;
const MEMORY_CACHE_MAX_SIZE = 500;

let tauriFetchPromise: Promise<typeof fetch | null> | null = null;
const memoryDictCache = new Map<string, DictionaryLookupResult>();
const inflightLookups = new Map<string, Promise<DictionaryLookupResult>>();

function getMemoryDictCache(key: string): DictionaryLookupResult | null {
  const hit = memoryDictCache.get(key);
  if (!hit) return null;
  memoryDictCache.delete(key);
  memoryDictCache.set(key, hit);
  return hit;
}

function setMemoryDictCache(key: string, value: DictionaryLookupResult): void {
  if (memoryDictCache.has(key)) {
    memoryDictCache.delete(key);
  } else if (memoryDictCache.size >= MEMORY_CACHE_MAX_SIZE) {
    const oldestKey = memoryDictCache.keys().next().value;
    if (oldestKey !== undefined) memoryDictCache.delete(oldestKey);
  }
  memoryDictCache.set(key, value);
}

async function getCachedDictEntry(key: string): Promise<DictionaryLookupResult | null> {
  const mem = getMemoryDictCache(key);
  if (mem) return mem;
  const persisted = await getDictCache(key);
  if (persisted) setMemoryDictCache(key, persisted);
  return persisted;
}

async function persistDictEntry(key: string, value: DictionaryLookupResult): Promise<void> {
  setMemoryDictCache(key, value);
  await setDictCache(key, value);
}

async function resolveTauriFetch(): Promise<typeof fetch | null> {
  if (!isTauriAppPlatform()) return null;
  if (!tauriFetchPromise) {
    tauriFetchPromise = import('@tauri-apps/plugin-http')
      .then((mod) => mod.fetch as unknown as typeof fetch)
      .catch(() => null);
  }
  return tauriFetchPromise;
}

async function platformFetch(input: string, init?: RequestInit): Promise<Response> {
  const tauriFetch = await resolveTauriFetch();
  if (tauriFetch) {
    try {
      return await tauriFetch(input, init);
    } catch {
      // Fallback to standard fetch if Tauri HTTP plugin call fails
    }
  }
  return fetch(input, init);
}

async function fetchWithTimeout(
  url: string,
  timeoutMs: number,
  init: RequestInit = {},
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await platformFetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Lookup dictionary entry following WordFlow's priority chain:
 * Local cache -> Optional NAS dictionary server -> FreeDictionary API + Google Translate fallback.
 */
export async function lookupDictionary(
  term: string,
  settings: WordFlowSettings,
  options: { lemmaFallback?: boolean } = {},
): Promise<DictionaryLookupResult> {
  const normalized = normalizeTerm(term);
  if (!normalized) {
    return {
      word: term,
      translation: '',
      phonetics: {},
      definitions: [],
      provider: 'none',
      lookupStatus: 'not_found',
    };
  }

  const lemmaFallback = options.lemmaFallback ?? settings.lemmaMatchingEnabled !== false;
  const baseUrl = (settings.syncServerUrl || '').trim().replace(/\/+$/, '');
  const dedupeKey = `${settings.syncServerEnabled ? baseUrl : 'online'}|${lemmaFallback ? '1' : '0'}|${normalized}`;
  const existingInflight = inflightLookups.get(dedupeKey);
  if (existingInflight) return existingInflight;

  const task = (async (): Promise<DictionaryLookupResult> => {
    const precomputedLemma =
      lemmaFallback && !normalized.includes(' ') ? resolveCanonicalLemma(normalized) : '';
    const serverFallbackLemma =
      precomputedLemma && precomputedLemma !== normalized ? precomputedLemma : undefined;

    const result = await lookupDictionaryDirect(term, normalized, settings, serverFallbackLemma);

    if (lemmaFallback && !normalized.includes(' ')) {
      const dictLemma = result.lemma || extractLemmaFromDictText(result.inflections, normalized);
      const fallbackLemma = dictLemma || precomputedLemma;
      if (
        fallbackLemma &&
        fallbackLemma !== normalized &&
        (!result.definitions.length || result.lookupStatus === 'not_found')
      ) {
        const baseResult = await lookupDictionaryDirect(fallbackLemma, fallbackLemma, settings);
        if (baseResult.definitions.length > 0 || baseResult.translation) {
          const hasOwnPhonetic = Boolean(result.phonetics?.us || result.phonetics?.uk);
          const merged: DictionaryLookupResult = {
            ...baseResult,
            word: result.word || term,
            lemma: fallbackLemma,
            resolvedFromLemma: fallbackLemma,
            inflections: result.inflections || baseResult.inflections || '',
            translation: result.translation || baseResult.translation || '',
            phonetics: hasOwnPhonetic ? result.phonetics : baseResult.phonetics || {},
          };
          const cacheKey =
            settings.syncServerEnabled && baseUrl && merged.provider === 'nas_dict'
              ? `sync_dict:${baseUrl}:${normalized}`
              : `online:en:${normalized}`;
          await persistDictEntry(cacheKey, merged);
          return merged;
        }
      }
      if (dictLemma && !result.lemma) {
        return { ...result, lemma: dictLemma };
      }
    }

    return result;
  })();

  inflightLookups.set(dedupeKey, task);
  try {
    return await task;
  } finally {
    inflightLookups.delete(dedupeKey);
  }
}

async function lookupDictionaryDirect(
  term: string,
  normalized: string,
  settings: WordFlowSettings,
  fallbackLemma?: string,
): Promise<DictionaryLookupResult> {
  const baseUrl = (settings.syncServerUrl || '').trim().replace(/\/+$/, '');
  const serverCacheKey = baseUrl ? `sync_dict:${baseUrl}:${normalized}` : '';

  if (settings.syncServerEnabled && serverCacheKey) {
    const cachedServer = await getCachedDictEntry(serverCacheKey);
    if (cachedServer) return cachedServer;
  }

  const onlineCacheKey = `online:en:${normalized}`;
  const cachedOnline = await getCachedDictEntry(onlineCacheKey);
  if (cachedOnline && !settings.syncServerEnabled) {
    return cachedOnline;
  }

  if (settings.syncServerEnabled && baseUrl) {
    const serverResult = await trySyncServerDictLookup(
      baseUrl,
      settings,
      normalized,
      fallbackLemma,
    );
    if (serverResult) {
      await persistDictEntry(serverCacheKey, serverResult);
      return serverResult;
    }
  }

  if (cachedOnline) {
    return cachedOnline;
  }

  const [dictPart, translation] = await Promise.all([
    normalized.includes(' ') ? Promise.resolve(null) : fetchFreeDictionary(normalized),
    fetchGoogleTranslation(normalized),
  ]);

  const result: DictionaryLookupResult = {
    word: dictPart?.word || term,
    translation: translation || '',
    phonetics: dictPart?.phonetics || {},
    definitions: dictPart?.definitions || [],
    provider: 'online',
    lookupStatus: dictPart?.definitions.length || translation ? 'ok' : 'not_found',
  };

  if (result.lookupStatus === 'ok') {
    await persistDictEntry(onlineCacheKey, result);
  }
  return result;
}

export interface NormalizedDefinitionItem {
  partOfSpeech: string;
  domain: string;
  texts: string[];
}

/**
 * Safely normalize definition entries from NAS dictionary (`{ partOfSpeech, domain, meaning }`),
 * Chrome Extension v5 backups, or FreeDictionary (`{ partOfSpeech, definitions: string[] }`).
 */
export function normalizeDefinitionItems(raw: unknown): NormalizedDefinitionItem[] {
  if (!Array.isArray(raw)) return [];
  const result: NormalizedDefinitionItem[] = [];
  for (const item of raw) {
    if (!item) continue;
    if (typeof item === 'string') {
      const text = item.trim();
      if (text) result.push({ partOfSpeech: '', domain: '', texts: [text] });
      continue;
    }
    if (typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const partOfSpeech = typeof obj['partOfSpeech'] === 'string' ? obj['partOfSpeech'].trim() : '';
    const domain = typeof obj['domain'] === 'string' ? obj['domain'].trim() : '';

    const texts: string[] = [];
    if (Array.isArray(obj['definitions'])) {
      for (const d of obj['definitions']) {
        if (typeof d === 'string' && d.trim()) texts.push(d.trim());
        else if (
          d &&
          typeof d === 'object' &&
          typeof (d as Record<string, unknown>)['definition'] === 'string'
        ) {
          const dt = String((d as Record<string, unknown>)['definition']).trim();
          if (dt) texts.push(dt);
        }
      }
    }
    if (typeof obj['meaning'] === 'string' && obj['meaning'].trim()) {
      texts.push(obj['meaning'].trim());
    }
    if (typeof obj['definition'] === 'string' && obj['definition'].trim()) {
      texts.push(obj['definition'].trim());
    }
    if (texts.length > 0) {
      result.push({ partOfSpeech, domain, texts });
    }
  }
  return result;
}

function parsePipeDelimitedDefinitions(rawTranslation: string): WordFlowDefinitionItem[] {
  const items: WordFlowDefinitionItem[] = [];
  for (const part of rawTranslation.split(/\s*\|\s*/)) {
    const trimmed = part.trim();
    if (!trimmed || /^原型:/.test(trimmed)) continue;
    let text = trimmed;
    let partOfSpeech = '';
    let domain = '';

    const posMatch = text.match(/^([a-zA-Z]+\.)\s*/);
    if (posMatch) {
      partOfSpeech = posMatch[1] || '';
      text = text.slice(posMatch[0].length);
    }
    const domainMatch = text.match(/^(\[[^\]]+\])\s*/);
    if (domainMatch) {
      domain = domainMatch[1] || '';
      text = text.slice(domainMatch[0].length);
    }
    if (text) {
      items.push({ partOfSpeech, domain, meaning: text, definitions: [text] });
    }
  }
  return items;
}

type RawServerDictEntry = {
  word?: string;
  lemma?: string;
  resolvedFromLemma?: string;
  inflections?: string;
  translation?: string;
  phonetic?: string;
  phonetics?: WordFlowPhonetics;
  definitions?: WordFlowDefinitionItem[];
};

function parseServerDictEntry(
  rawEntry: RawServerDictEntry,
  normalized: string,
  topResolvedFromLemma?: string,
): DictionaryLookupResult {
  const rawTranslation = rawEntry.translation || '';
  const rawInflections = rawEntry.inflections || '';
  const resolvedFromLemma = normalizeTerm(rawEntry.resolvedFromLemma || topResolvedFromLemma || '');
  const extractedLemma =
    normalizeTerm(rawEntry.lemma) ||
    resolvedFromLemma ||
    extractLemmaFromDictText(rawInflections || rawTranslation, rawEntry.word || normalized);
  const normalizedDefs = normalizeDefinitionItems(rawEntry.definitions).map((item) => ({
    partOfSpeech: item.partOfSpeech,
    domain: item.domain,
    meaning: item.texts.join(' ; '),
    definitions: item.texts,
  }));
  const finalDefs =
    normalizedDefs.length > 0
      ? normalizedDefs
      : rawTranslation
        ? parsePipeDelimitedDefinitions(rawTranslation)
        : [];

  let rawPhonetic = typeof rawEntry.phonetic === 'string' ? rawEntry.phonetic.trim() : '';
  if (rawPhonetic && /[\u4e00-\u9fa5]/.test(rawPhonetic)) {
    rawPhonetic = '';
  }
  const phonetics: WordFlowPhonetics =
    rawEntry.phonetics && (rawEntry.phonetics.us || rawEntry.phonetics.uk)
      ? rawEntry.phonetics
      : rawPhonetic
        ? { us: rawPhonetic, uk: rawPhonetic }
        : {};

  return {
    word: rawEntry.word || normalized,
    lemma: extractedLemma || undefined,
    resolvedFromLemma: resolvedFromLemma || undefined,
    inflections: rawInflections || undefined,
    translation: finalDefs.length > 0 ? '' : rawTranslation,
    phonetics,
    definitions: finalDefs,
    provider: 'nas_dict',
    lookupStatus: 'ok',
  };
}

async function trySyncServerDictLookup(
  baseUrl: string,
  settings: WordFlowSettings,
  normalized: string,
  fallbackLemma?: string,
): Promise<DictionaryLookupResult | null> {
  try {
    const headers = buildSyncServerHeaders({
      apiToken: settings.syncServerApiToken,
      basicAuthUser: settings.syncServerBasicAuthUser,
      basicAuthPass: settings.syncServerBasicAuthPass,
    });
    const fallbackParam =
      fallbackLemma && fallbackLemma !== normalized
        ? `&fallback=${encodeURIComponent(fallbackLemma)}`
        : '';
    const res = await fetchWithTimeout(
      `${baseUrl}/v1/dict/lookup?term=${encodeURIComponent(normalized)}${fallbackParam}`,
      NAS_TIMEOUT_MS,
      { headers },
    );
    if (!res.ok) return null;
    const data = (await res.json()) as {
      found?: boolean;
      resolvedFromLemma?: string;
      entry?: RawServerDictEntry;
    };
    if (!data?.found || !data.entry) return null;

    return parseServerDictEntry(data.entry, normalized, data.resolvedFromLemma);
  } catch {
    return null;
  }
}

export interface CollocationSuggestion {
  canonicalTerm: string;
  normalizedTerm: string;
  meaning: string;
  dictionary?: DictionaryLookupResult;
}

export async function detectSentenceCollocations(
  sentence: string,
  focusTerm: string,
  settings: WordFlowSettings,
  maxResults = 2,
): Promise<CollocationSuggestion[]> {
  const cleanSentence = String(sentence || '')
    .trim()
    .slice(0, 600);
  const cleanFocus = String(focusTerm || '')
    .trim()
    .slice(0, 120);
  const baseUrl = (settings.syncServerUrl || '').trim().replace(/\/+$/, '');
  if (!cleanSentence || !settings.syncServerEnabled || !baseUrl) {
    return [];
  }

  try {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...buildSyncServerHeaders({
        apiToken: settings.syncServerApiToken,
        basicAuthUser: settings.syncServerBasicAuthUser,
        basicAuthPass: settings.syncServerBasicAuthPass,
      }),
    };
    const res = await fetchWithTimeout(`${baseUrl}/v1/dict/collocations`, NAS_TIMEOUT_MS, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        sentence: cleanSentence,
        focusTerm: cleanFocus,
        maxResults,
      }),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as {
      items?: Array<{
        canonicalTerm?: string;
        normalizedTerm?: string;
        meaning?: string;
        entry?: RawServerDictEntry;
      }>;
    };
    if (!Array.isArray(data?.items)) return [];

    const out: CollocationSuggestion[] = [];
    for (const item of data.items) {
      const canonicalTerm = String(item?.canonicalTerm || '').trim();
      const norm = normalizeTerm(item?.normalizedTerm || canonicalTerm);
      if (!canonicalTerm || !norm) continue;
      let parsedDict: DictionaryLookupResult | undefined;
      if (item?.entry) {
        parsedDict = parseServerDictEntry(item.entry, norm);
        void persistDictEntry(`sync_dict:${baseUrl}:${norm}`, parsedDict).catch(() => {});
      }
      out.push({
        canonicalTerm,
        normalizedTerm: norm,
        meaning: String(item?.meaning || '').trim(),
        dictionary: parsedDict,
      });
    }
    return out;
  } catch {
    return [];
  }
}

async function fetchFreeDictionary(normalized: string): Promise<{
  word: string;
  phonetics: WordFlowPhonetics;
  definitions: WordFlowDefinitionItem[];
} | null> {
  try {
    const res = await fetchWithTimeout(
      `https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(normalized)}`,
      LOOKUP_TIMEOUT_MS,
    );
    if (!res.ok) return null;
    const list = (await res.json()) as Array<{
      word?: string;
      phonetic?: string;
      phonetics?: Array<{ text?: string; audio?: string }>;
      meanings?: Array<{
        partOfSpeech?: string;
        definitions?: Array<{ definition?: string }>;
      }>;
    }>;
    const first = list?.[0];
    if (!first) return null;

    const phonetics: WordFlowPhonetics = {};
    for (const p of first.phonetics || []) {
      const audio = p.audio || '';
      const text = p.text || '';
      if (audio.includes('-us')) {
        phonetics.us = phonetics.us || text;
        phonetics.audioUs = audio;
      } else if (audio.includes('-uk')) {
        phonetics.uk = phonetics.uk || text;
        phonetics.audioUk = audio;
      } else if (text && !phonetics.us) {
        phonetics.us = text;
      }
    }
    if (!phonetics.us && first.phonetic) phonetics.us = first.phonetic;

    const definitions: WordFlowDefinitionItem[] = (first.meanings || [])
      .map((m) => ({
        partOfSpeech: m.partOfSpeech || '',
        definitions: (m.definitions || [])
          .map((d) => d.definition || '')
          .filter(Boolean)
          .slice(0, 3),
      }))
      .filter((m) => m.definitions.length > 0)
      .slice(0, 4);

    return {
      word: first.word || normalized,
      phonetics,
      definitions,
    };
  } catch {
    return null;
  }
}

async function fetchGoogleTranslation(normalized: string): Promise<string> {
  try {
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=zh-CN&dt=t&q=${encodeURIComponent(normalized)}`;
    const res = await fetchWithTimeout(url, LOOKUP_TIMEOUT_MS);
    if (!res.ok) return '';
    const data = (await res.json()) as [Array<[string, ...unknown[]]>];
    if (!Array.isArray(data?.[0])) return '';
    return data[0]
      .map((seg) => (Array.isArray(seg) ? String(seg[0] || '') : ''))
      .join('')
      .trim();
  } catch {
    return '';
  }
}
