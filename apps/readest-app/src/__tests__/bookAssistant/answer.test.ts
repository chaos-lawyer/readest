import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_AI_SETTINGS } from '@/services/ai/constants';
import { answerBookQuestion } from '@/services/ai/bookAssistant/answer';
import type { BookPassage, createBookContext } from '@/services/ai/bookAssistant/bookContext';

const http = vi.hoisted(() => vi.fn<typeof fetch>());
vi.mock('@/services/ai/utils/httpFetch', () => ({ getAIFetch: () => http }));

const passage = { cfi: 'epubcfi(/6/2!/4/2/1:0)', text: 'The grounds for the claim.' };
const settings = {
  ...DEFAULT_AI_SETTINGS,
  enabled: true,
  provider: 'openrouter' as const,
  openrouterApiKey: 'test-key',
  openrouterBaseUrl: 'https://local.example/v1',
  openrouterModel: 'reading-model',
  systemPrompt: 'Explain terms in plain language.',
};

function response(...choices: object[]) {
  return new Response(
    choices.map((choice) => 'data: ' + JSON.stringify({ choices: [choice] }) + '\n\n').join('') +
      'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

function fixture() {
  const readChapter = vi.fn(async () => ({ passages: [passage], next: null }));
  const context = { readChapter } as unknown as ReturnType<typeof createBookContext>;
  const controller = new AbortController();
  const onText = vi.fn<(value: string) => void>();
  const onSources = vi.fn<(sources: Record<string, BookPassage>) => void>();
  return {
    readChapter,
    controller,
    options: {
      settings,
      bookTitle: 'A Book',
      currentTitle: 'Second chapter',
      mode: 'analysis' as const,
      history: [],
      question: 'Explain the present chapter',
      context,
      signal: controller.signal,
      onText,
      onSources,
    },
  };
}

afterEach(() => http.mockReset());

describe('book assistant model transport', () => {
  it('executes a streamed chapter tool and sends its evidence back before streaming cited text', async () => {
    const { readChapter, options } = fixture();
    http.mockResolvedValueOnce(
      response({
        index: 0,
        delta: {
          tool_calls: [
            {
              index: 0,
              id: 'call_1',
              type: 'function',
              function: { name: 'read_chapter', arguments: '{}' },
            },
          ],
        },
        finish_reason: 'tool_calls',
      }),
    );
    http.mockResolvedValueOnce(
      response(
        { index: 0, delta: { content: 'The grounds ' }, finish_reason: null },
        { index: 0, delta: { content: 'are stated here [S1].' }, finish_reason: 'stop' },
      ),
    );

    await expect(answerBookQuestion(options)).resolves.toBe('The grounds are stated here [S1].');
    expect(readChapter).toHaveBeenCalledOnce();
    expect(options.onText).toHaveBeenNthCalledWith(1, 'The grounds ');
    expect(options.onSources).toHaveBeenLastCalledWith({ S1: passage });
    expect(String(http.mock.calls[0]?.[0])).toBe('https://local.example/v1/chat/completions');
    expect(String(http.mock.calls[0]?.[1]?.body)).toContain(settings.systemPrompt);
    const evidence = String(http.mock.calls[1]?.[1]?.body);
    expect(evidence).toContain(passage.text);
    expect(evidence).not.toContain(passage.cfi);
  });

  it('forwards stop to the provider and prevents additional model steps', async () => {
    const { options, controller, readChapter } = fixture();
    http.mockImplementationOnce(async (_url, init) => {
      controller.abort();
      throw init?.signal?.reason;
    });
    await expect(answerBookQuestion(options)).resolves.toBe('');
    expect(http).toHaveBeenCalledOnce();
    expect(readChapter).not.toHaveBeenCalled();
  });
});
