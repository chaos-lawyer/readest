import { isTauriAppPlatform } from '@/services/environment';
import type { WordFlowSettings } from './types';

const TRANSLATION_TIMEOUT_MS = 15_000;

async function translationFetch(url: string, init: RequestInit = {}): Promise<Response> {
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

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  fetchImpl: FetchFn = translationFetch,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TRANSLATION_TIMEOUT_MS);
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function translateWithGoogle(
  sentence: string,
  fetchImpl: FetchFn = translationFetch,
): Promise<string> {
  const text = sentence.trim();
  if (!text) return '';
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=zh-CN&dt=t&q=${encodeURIComponent(text)}`;
  const res = await fetchWithTimeout(url, {}, fetchImpl);
  if (!res.ok) {
    throw new Error(`Google 翻译请求失败 (HTTP ${res.status})`);
  }
  const data = (await res.json()) as [Array<[string, ...unknown[]]>];
  if (!Array.isArray(data?.[0])) return '';
  return data[0]
    .map((seg) => (Array.isArray(seg) ? String(seg[0] || '') : ''))
    .join('')
    .trim();
}

export async function translateWithAi(
  sentence: string,
  settings: Pick<
    WordFlowSettings,
    'aiTranslationUrl' | 'aiTranslationApiKey' | 'aiTranslationModel'
  >,
  fetchImpl: FetchFn = translationFetch,
): Promise<string> {
  const text = sentence.trim();
  if (!text) return '';

  const baseUrl = (settings.aiTranslationUrl || '').trim().replace(/\/+$/, '');
  const apiKey = (settings.aiTranslationApiKey || '').trim();
  const model = (settings.aiTranslationModel || '').trim() || 'gpt-4o-mini';

  if (!baseUrl) throw new Error('请先填写 AI 翻译 Base URL');
  if (!apiKey) throw new Error('请先填写 AI 翻译 API Key');

  const endpoint = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`;

  const res = await fetchWithTimeout(
    endpoint,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0.2,
        messages: [
          {
            role: 'system',
            content:
              'You are a concise English-to-Chinese translator. Translate the given English sentence into natural Simplified Chinese. Output ONLY the translation without explanation or quotes.',
          },
          { role: 'user', content: text },
        ],
      }),
    },
    fetchImpl,
  );

  if (res.status === 401 || res.status === 403) {
    throw new Error(`AI 翻译鉴权失败 (HTTP ${res.status})，请检查 API Key`);
  }
  if (!res.ok) {
    throw new Error(`AI 翻译请求失败 (HTTP ${res.status})`);
  }

  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const raw = String(data?.choices?.[0]?.message?.content || '').trim();
  return raw.replace(/^["“]+|["”]+$/g, '').trim();
}

export async function translateSentence(
  sentence: string,
  settings: WordFlowSettings,
  fetchImpl: FetchFn = translationFetch,
): Promise<string> {
  if (settings.sentenceTranslationProvider === 'ai') {
    return translateWithAi(sentence, settings, fetchImpl);
  }
  return translateWithGoogle(sentence, fetchImpl);
}

export async function testSentenceTranslation(
  settings: WordFlowSettings,
  fetchImpl: FetchFn = translationFetch,
): Promise<{ ok: boolean; message: string }> {
  try {
    const sample = await translateSentence('Knowledge is power.', settings, fetchImpl);
    if (!sample) return { ok: false, message: '翻译返回为空' };
    return { ok: true, message: `翻译正常：${sample}` };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : '翻译测试失败',
    };
  }
}
