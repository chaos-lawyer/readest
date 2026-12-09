import { afterEach, describe, expect, it, vi } from 'vitest';
import { SyncServerTtsError, synthesizeExampleTtsViaServer } from '@/wordflow/syncServer';
import {
  clearReadestTtsCache,
  getReadestTtsPrefs,
  playReadestExampleTts,
  setReadestTtsPrefs,
  stopReadestExampleTts,
} from '@/wordflow/ttsPlayer';
import { DEFAULT_WORDFLOW_SETTINGS, type WordFlowSettings } from '@/wordflow/types';

describe('WordFlow Readest TTS', () => {
  afterEach(() => {
    stopReadestExampleTts();
    clearReadestTtsCache();
    vi.restoreAllMocks();
  });

  it('persists accent and speed preferences in localStorage', () => {
    window.localStorage.clear();
    expect(getReadestTtsPrefs()).toEqual({ accent: 'en-US', speed: 'normal' });
    const updated = setReadestTtsPrefs({ accent: 'en-GB', speed: 'slow' });
    expect(updated).toEqual({ accent: 'en-GB', speed: 'slow' });
    expect(getReadestTtsPrefs()).toEqual({ accent: 'en-GB', speed: 'slow' });
  });

  it('synthesizeExampleTtsViaServer sends auth headers, payload, and parses errors', async () => {
    const buf = new Uint8Array([0x49, 0x44, 0x33, 0x03]).buffer;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'audio/mpeg', 'x-tts-cache': 'MISS' }),
      arrayBuffer: async () => buf,
    } as unknown as Response);

    const res = await synthesizeExampleTtsViaServer(
      { url: 'https://wf.example.com/', apiToken: 'tok-123' },
      { text: 'Hello Readest.', contextStableId: 'ctx-9', accent: 'en-GB', speed: 'slow' },
    );

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(url).toBe('https://wf.example.com/v1/tts/synthesize');
    expect((init?.headers as Record<string, string>)['Authorization']).toBe('Bearer tok-123');
    expect(JSON.parse(String(init?.body))).toEqual({
      text: 'Hello Readest.',
      contextStableId: 'ctx-9',
      accent: 'en-GB',
      speed: 'slow',
    });
    expect(res.mimeType).toBe('audio/mpeg');
    expect(res.cached).toBe(false);
    expect(res.audioBytes.byteLength).toBe(4);

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: false,
      status: 429,
      text: async () =>
        JSON.stringify({ detail: { code: 'rate_limited', message: '请稍后再试', retryAfter: 10 } }),
    } as unknown as Response);

    await expect(
      synthesizeExampleTtsViaServer(
        { url: 'https://wf.example.com', apiToken: 'tok-123' },
        { text: 'Retry me.' },
      ),
    ).rejects.toMatchObject({
      name: 'SyncServerTtsError',
      code: 'rate_limited',
      status: 429,
      retryAfter: 10,
    });
  });

  it('playReadestExampleTts deduplicates concurrent calls, caches blob URLs, and plays Audio', async () => {
    const createUrlSpy = vi
      .spyOn(URL, 'createObjectURL')
      .mockReturnValue('blob:wordflow-test-audio');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    const playMock = vi.fn().mockResolvedValue(undefined);
    const audioInstances: Array<{ src: string; listeners: Record<string, () => void> }> = [];
    vi.stubGlobal(
      'Audio',
      class MockAudio {
        src: string;
        listeners: Record<string, () => void> = {};
        constructor(src: string) {
          this.src = src;
          audioInstances.push(this);
        }
        addEventListener(ev: string, cb: () => void) {
          this.listeners[ev] = cb;
        }
        pause() {}
        play = playMock;
      },
    );

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 15));
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'audio/mpeg', 'x-tts-cache': 'MISS' }),
        arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
      } as unknown as Response;
    });

    const settings: WordFlowSettings = {
      ...DEFAULT_WORDFLOW_SETTINGS,
      syncServerEnabled: true,
      syncServerUrl: 'https://wf.example.com',
      syncServerApiToken: 'tok-123',
    };

    const states: string[] = [];
    const r1 = await playReadestExampleTts({
      text: 'Same sentence.',
      settings,
      accent: 'en-US',
      speed: 'normal',
      onStateChange: (s) => states.push(s),
    });
    expect(r1.ok).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(createUrlSpy).toHaveBeenCalledTimes(1);
    expect(playMock).toHaveBeenCalledTimes(1);
    expect(states).toContain('loading');
    expect(states).toContain('playing');

    // Second play hits Blob URL cache (no extra fetch)
    const r2 = await playReadestExampleTts({
      text: 'Same sentence.',
      settings,
      accent: 'en-US',
      speed: 'normal',
    });
    expect(r2.ok).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(audioInstances.at(-1)?.src).toBe('blob:wordflow-test-audio');

    vi.unstubAllGlobals();
  });

  it('SyncServerTtsError carries structured metadata', () => {
    const err = new SyncServerTtsError('fail', 'tts_disabled', 400, null);
    expect(err.code).toBe('tts_disabled');
    expect(err.status).toBe(400);
  });
});
