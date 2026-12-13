import { afterEach, describe, expect, it, vi } from 'vitest';
import { captureAnkiExample, requestAnkiAllocation } from '@/wordflow/syncServer';
import type { WordFlowContext, WordFlowEntry } from '@/wordflow/types';

vi.mock('@/services/environment', () => ({
  isTauriAppPlatform: () => false,
}));

const config = { url: 'https://sync.example', apiToken: 'test' };
const entry: WordFlowEntry = {
  stableId: 'cross',
  language: 'en',
  normalizedTerm: 'cross',
  displayForm: 'cross',
  status: 1,
  isPhrase: 0,
  createdAt: 1,
  updatedAt: 2,
  lastSeenAt: 2,
};
const context: WordFlowContext = {
  stableId: 'alice',
  entryStableId: 'cross',
  sentence: 'Alice felt cross.',
  fingerprint: 'alice',
  createdAt: 1,
  updatedAt: 2,
};

afterEach(() => vi.unstubAllGlobals());

describe('WordFlow example allocation', () => {
  it('submits only the selected example for atomic capture', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      Response.json({
        ok: true,
        allocation: { revision: 'v' },
        contextStableId: 'canonical-alice',
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const result = await captureAnkiExample(config, entry, context, {
      contextStableIds: ['alice'],
      targetSenseId: 'angry',
      revision: 'old',
    });
    expect(result.contextStableId).toBe('canonical-alice');
    const [url, request] = fetchMock.mock.calls[0]!;
    expect(url).toBe('https://sync.example/v1/sync/example-assignment');
    expect(JSON.parse(request.body)).toMatchObject({
      entry: { stableId: 'cross' },
      context: { stableId: 'alice', sentence: 'Alice felt cross.' },
      assignment: { contextStableIds: ['alice'], targetSenseId: 'angry', revision: 'old' },
    });
  });

  it('preserves conflict codes for a stale allocation', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          Response.json(
            { detail: { code: 'assignment_changed', message: '例句分配已更新' } },
            { status: 409 },
          ),
        ),
    );
    await expect(
      requestAnkiAllocation(config, entry, { contextStableIds: ['alice'], meaning: '生气' }),
    ).resolves.toEqual({ code: 'assignment_changed', message: '例句分配已更新' });
  });
});
