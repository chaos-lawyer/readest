import { isTauriAppPlatform } from '@/services/environment';
import { normalizeTerm } from './normalization';
import { getDictCache, setDictCache } from './storage';
import type {
  DictionaryLookupResult,
  WordFlowDefinitionItem,
  WordFlowPhonetics,
  WordFlowSettings,
} from './types';

const LOOKUP_TIMEOUT_MS = 5500;
const NAS_TIMEOUT_MS = 3000;

async function platformFetch(input: string, init?: RequestInit): Promise<Response> {
  if (isTauriAppPlatform()) {
    try {
      const mod = await import('@tauri-apps/plugin-http');
      return await mod.fetch(input, init);
    } catch {
      // Fallback to standard fetch if Tauri HTTP plugin isn't available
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

  const baseUrl = (settings.nasDictUrl || '').trim().replace(/\/+$/, '');
  const nasCacheKey = baseUrl ? `nas:${baseUrl}:${normalized}` : '';

  if (settings.nasDictEnabled && nasCacheKey) {
    const cachedNas = await getDictCache(nasCacheKey);
    if (cachedNas) return cachedNas;
  }

  const onlineCacheKey = `online:en:${normalized}`;
  const cachedOnline = await getDictCache(onlineCacheKey);
  if (cachedOnline && !settings.nasDictEnabled) {
    return cachedOnline;
  }

  if (settings.nasDictEnabled && baseUrl) {
    const nasResult = await tryNasLookup(baseUrl, settings.nasDictToken || '', normalized);
    if (nasResult) {
      await setDictCache(nasCacheKey, nasResult);
      return nasResult;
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
    await setDictCache(onlineCacheKey, result);
  }
  return result;
}

export async function testNasDictionaryConnection(
  nasUrl: string,
  token: string,
): Promise<{ ok: boolean; message: string }> {
  const baseUrl = nasUrl.trim().replace(/\/+$/, '');
  if (!baseUrl) return { ok: false, message: '请先填写 NAS 词典地址' };
  try {
    const headers: Record<string, string> = {};
    if (token.trim()) headers['Authorization'] = `Bearer ${token.trim()}`;
    const res = await fetchWithTimeout(`${baseUrl}/v1/health`, NAS_TIMEOUT_MS, { headers });
    if (res.ok) {
      return { ok: true, message: 'NAS 词典连接正常' };
    }
    const lookupRes = await fetchWithTimeout(`${baseUrl}/v1/lookup?term=hello`, NAS_TIMEOUT_MS, {
      headers,
    });
    if (lookupRes.ok) return { ok: true, message: 'NAS 词典查询接口可用' };
    return { ok: false, message: `连接失败 (HTTP ${lookupRes.status})` };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : '无法连接 NAS 词典服务',
    };
  }
}

async function tryNasLookup(
  baseUrl: string,
  token: string,
  normalized: string,
): Promise<DictionaryLookupResult | null> {
  try {
    const headers: Record<string, string> = {};
    if (token.trim()) headers['Authorization'] = `Bearer ${token.trim()}`;
    const res = await fetchWithTimeout(
      `${baseUrl}/v1/lookup?term=${encodeURIComponent(normalized)}`,
      NAS_TIMEOUT_MS,
      { headers },
    );
    if (!res.ok) return null;
    const data = (await res.json()) as {
      found?: boolean;
      entry?: {
        word?: string;
        translation?: string;
        phonetics?: WordFlowPhonetics;
        definitions?: WordFlowDefinitionItem[];
      };
    };
    if (!data?.found || !data.entry) return null;
    return {
      word: data.entry.word || normalized,
      translation: data.entry.translation || '',
      phonetics: data.entry.phonetics || {},
      definitions: Array.isArray(data.entry.definitions) ? data.entry.definitions : [],
      provider: 'nas_dict',
      lookupStatus: 'ok',
    };
  } catch {
    return null;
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
