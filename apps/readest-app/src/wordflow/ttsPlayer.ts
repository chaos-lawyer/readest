import { extractSyncServerConfig, synthesizeExampleTtsViaServer } from './syncServer';
import type { WordFlowSettings } from './types';

export type ReadestTtsAccent = 'en-US' | 'en-GB';
export type ReadestTtsSpeed = 'normal' | 'slow';
export type ReadestTtsState = 'idle' | 'loading' | 'playing' | 'error';

export interface ReadestTtsPrefs {
  accent: ReadestTtsAccent;
  speed: ReadestTtsSpeed;
}

const PREFS_STORAGE_KEY = 'wordflow_readest_tts_prefs_v1';
const MAX_BLOB_CACHE = 30;

const blobUrlCache = new Map<string, string>();
const inflightMap = new Map<string, Promise<string>>();

let activeAudio: HTMLAudioElement | null = null;
let activeStateCb: ((state: ReadestTtsState, errorMsg?: string) => void) | null = null;
let playbackToken = 0;

function normalizeAccent(accent?: string): ReadestTtsAccent {
  return accent === 'en-GB' ? 'en-GB' : 'en-US';
}

function normalizeSpeed(speed?: string): ReadestTtsSpeed {
  return speed === 'slow' ? 'slow' : 'normal';
}

export function getReadestTtsPrefs(): ReadestTtsPrefs {
  if (typeof window === 'undefined') return { accent: 'en-US', speed: 'normal' };
  try {
    const raw = window.localStorage.getItem(PREFS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<ReadestTtsPrefs>;
      return {
        accent: normalizeAccent(parsed?.accent),
        speed: normalizeSpeed(parsed?.speed),
      };
    }
  } catch {
    // Ignore storage quota or restricted WebView errors
  }
  return { accent: 'en-US', speed: 'normal' };
}

export function setReadestTtsPrefs(next: Partial<ReadestTtsPrefs>): ReadestTtsPrefs {
  const cur = getReadestTtsPrefs();
  const merged: ReadestTtsPrefs = {
    accent: next.accent !== undefined ? normalizeAccent(next.accent) : cur.accent,
    speed: next.speed !== undefined ? normalizeSpeed(next.speed) : cur.speed,
  };
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(merged));
    } catch {
      // Ignore storage errors
    }
  }
  return merged;
}

function putBlobCache(key: string, url: string): void {
  if (blobUrlCache.has(key)) {
    const prev = blobUrlCache.get(key);
    if (prev && prev !== url) URL.revokeObjectURL(prev);
    blobUrlCache.delete(key);
  } else if (blobUrlCache.size >= MAX_BLOB_CACHE) {
    const oldestKey = blobUrlCache.keys().next().value;
    if (oldestKey !== undefined) {
      const oldestUrl = blobUrlCache.get(oldestKey);
      if (oldestUrl) URL.revokeObjectURL(oldestUrl);
      blobUrlCache.delete(oldestKey);
    }
  }
  blobUrlCache.set(key, url);
}

export function clearReadestTtsCache(): void {
  for (const url of blobUrlCache.values()) {
    URL.revokeObjectURL(url);
  }
  blobUrlCache.clear();
}

export function stopReadestExampleTts(): void {
  playbackToken += 1;
  if (activeAudio) {
    try {
      activeAudio.pause();
      activeAudio.src = '';
    } catch {
      // Ignore media pause errors
    }
    activeAudio = null;
  }
  if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
    try {
      window.speechSynthesis.cancel();
    } catch {
      // Ignore speechSynthesis errors
    }
  }
  if (activeStateCb) {
    const cb = activeStateCb;
    activeStateCb = null;
    cb('idle');
  }
}

async function fetchOrReuseBlobUrl(params: {
  text: string;
  contextStableId?: string;
  accent: ReadestTtsAccent;
  speed: ReadestTtsSpeed;
  settings: WordFlowSettings;
}): Promise<string> {
  const cacheKey = JSON.stringify({
    url: params.settings.syncServerUrl.trim().replace(/\/+$/, ''),
    text: params.text,
    contextStableId: params.text ? '' : params.contextStableId || '',
    accent: params.accent,
    speed: params.speed,
  });

  const cached = blobUrlCache.get(cacheKey);
  if (cached) {
    blobUrlCache.delete(cacheKey);
    blobUrlCache.set(cacheKey, cached);
    return cached;
  }

  const inflight = inflightMap.get(cacheKey);
  if (inflight) return inflight;

  const promise = (async () => {
    const res = await synthesizeExampleTtsViaServer(extractSyncServerConfig(params.settings), {
      text: params.text,
      contextStableId: params.contextStableId,
      accent: params.accent,
      speed: params.speed,
    });
    const blob = new Blob([res.audioBytes], { type: res.mimeType });
    const url = URL.createObjectURL(blob);
    putBlobCache(cacheKey, url);
    return url;
  })();

  inflightMap.set(cacheKey, promise);
  try {
    return await promise;
  } finally {
    inflightMap.delete(cacheKey);
  }
}

export async function playReadestExampleTts({
  text,
  contextStableId,
  settings,
  accent,
  speed,
  onStateChange,
}: {
  text: string;
  contextStableId?: string;
  settings: WordFlowSettings;
  accent?: ReadestTtsAccent;
  speed?: ReadestTtsSpeed;
  onStateChange?: (state: ReadestTtsState, errorMsg?: string) => void;
}): Promise<{ ok: boolean; errorMsg?: string }> {
  const cleanText = String(text || '').trim();
  const cleanContextId = String(contextStableId || '').trim();
  if (!cleanText && !cleanContextId) {
    return { ok: false, errorMsg: '例句文本为空' };
  }

  const prefs = getReadestTtsPrefs();
  const effAccent = accent !== undefined ? normalizeAccent(accent) : prefs.accent;
  const effSpeed = speed !== undefined ? normalizeSpeed(speed) : prefs.speed;

  stopReadestExampleTts();
  const myToken = ++playbackToken;
  activeStateCb = onStateChange || null;

  if (settings.syncServerEnabled && settings.syncServerUrl?.trim()) {
    onStateChange?.('loading');
    try {
      const audioUrl = await fetchOrReuseBlobUrl({
        text: cleanText,
        contextStableId: cleanContextId,
        accent: effAccent,
        speed: effSpeed,
        settings,
      });
      if (myToken !== playbackToken) return { ok: false };

      const audio = new Audio(audioUrl);
      activeAudio = audio;
      onStateChange?.('playing');

      const finish = () => {
        if (activeAudio === audio) activeAudio = null;
        if (activeStateCb === onStateChange) activeStateCb = null;
        if (myToken === playbackToken) onStateChange?.('idle');
      };
      audio.addEventListener('ended', finish, { once: true });
      audio.addEventListener(
        'error',
        () => {
          if (activeAudio === audio) activeAudio = null;
          if (activeStateCb === onStateChange) activeStateCb = null;
          if (myToken === playbackToken) onStateChange?.('error', '音频播放失败');
        },
        { once: true },
      );

      await audio.play();
      return { ok: true };
    } catch (err) {
      if (myToken !== playbackToken) return { ok: false };
      if (activeStateCb === onStateChange) activeStateCb = null;
      const msg = err instanceof Error ? err.message : '例句语音生成失败';
      onStateChange?.('error', msg);
      return { ok: false, errorMsg: msg };
    }
  }

  // Offline / local fallback using Web Speech API
  if (typeof window !== 'undefined' && 'speechSynthesis' in window && cleanText) {
    try {
      const utter = new SpeechSynthesisUtterance(cleanText);
      utter.lang = effAccent;
      utter.rate = effSpeed === 'slow' ? 0.8 : 1.0;
      onStateChange?.('playing');
      utter.onend = () => {
        if (activeStateCb === onStateChange) activeStateCb = null;
        if (myToken === playbackToken) onStateChange?.('idle');
      };
      utter.onerror = () => {
        if (activeStateCb === onStateChange) activeStateCb = null;
        if (myToken === playbackToken) onStateChange?.('idle');
      };
      window.speechSynthesis.speak(utter);
      return { ok: true };
    } catch {
      // Ignore speechSynthesis errors on unsupported WebViews
    }
  }

  if (activeStateCb === onStateChange) activeStateCb = null;
  onStateChange?.('error', '未启用同步服务端且当前环境不支持系统朗读');
  return { ok: false, errorMsg: '未启用同步服务端且当前环境不支持系统朗读' };
}
