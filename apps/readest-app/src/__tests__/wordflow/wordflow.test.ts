import { describe, expect, it, vi } from 'vitest';
import {
  extractSentenceFromNode,
  isEnglishPhrase,
  normalizeTerm,
  stringHash,
} from '@/wordflow/normalization';
import { buildAnkiNoteFields, testAnkiConnection } from '@/wordflow/ankiSync';
import { normalizeDefinitionItems } from '@/wordflow/dictionary';
import { attachWordFlowToDocument, detachWordFlowFromDocument } from '@/wordflow/highlighter';
import { translateWithAi, translateWithGoogle } from '@/wordflow/sentenceTranslation';
import { useWordFlowStore } from '@/wordflow/store';
import { WF_STATUS } from '@/wordflow/types';
import { buildWebDavAuthHeaders, resolveWebDavFileUrl } from '@/wordflow/webdavSync';

describe('WordFlow Readest module', () => {
  it('normalizes terms, detects English phrases, and hashes consistently', () => {
    expect(normalizeTerm('  Don\u2019t   Give Up ')).toBe("don't give up");
    expect(isEnglishPhrase('in the long run')).toBe(true);
    expect(isEnglishPhrase('ubiquitous')).toBe(false);
    expect(stringHash('Hello world.')).toBe(stringHash('Hello world.'));
  });

  it('extracts the surrounding sentence from a DOM node', () => {
    const doc = document.implementation.createHTMLDocument('chapter');
    doc.body.innerHTML =
      '<p>First sentence here. The ubiquitous sparrow sang loudly in the morning! Another line follows.</p>';
    const p = doc.body.querySelector('p')!;
    const sentence = extractSentenceFromNode(p, 'ubiquitous');
    expect(sentence).toContain('ubiquitous');
  });

  it('highlights English words in chapter DOM and triggers lookup on click', () => {
    const doc = document.implementation.createHTMLDocument('chapter');
    doc.body.innerHTML = '<p>An ubiquitous apple appeared.</p>';

    useWordFlowStore.setState({
      initialized: true,
      settings: {
        ...useWordFlowStore.getState().settings,
        enabled: true,
        highlightNewWords: true,
      },
      statusMap: new Map([
        ['apple', WF_STATUS.LEARNING],
        ['appeared', WF_STATUS.KNOWN],
      ]),
      activeLookup: null,
    });

    attachWordFlowToDocument(doc, { bookKey: 'book-1', bookTitle: 'Demo Book' });

    const words = Array.from(doc.body.querySelectorAll<HTMLElement>('.wf-word'));
    expect(words.map((el) => el.dataset['wfTerm'])).toEqual([
      'an',
      'ubiquitous',
      'apple',
      'appeared',
    ]);
    expect(words[1]?.dataset['wfStatus']).toBe(String(WF_STATUS.UNSAVED_NEW));
    expect(words[2]?.dataset['wfStatus']).toBe(String(WF_STATUS.LEARNING));
    expect(words[3]?.dataset['wfStatus']).toBe(String(WF_STATUS.KNOWN));

    words[2]!.click();
    const lookup = useWordFlowStore.getState().activeLookup;
    expect(lookup?.term).toBe('apple');
    expect(lookup?.bookTitle).toBe('Demo Book');
    expect(lookup?.sentence).toContain('apple');

    detachWordFlowFromDocument(doc);
  });

  it('resolves WebDAV target URLs and encodes Basic Auth headers', () => {
    expect(resolveWebDavFileUrl('https://nas.local:5006/wordflow/')).toEqual({
      fileUrl: 'https://nas.local:5006/wordflow/wordflow_backup.json',
      dirUrl: 'https://nas.local:5006/wordflow',
    });
    expect(resolveWebDavFileUrl('https://dav.jianguoyun.com/dav/wf.json')).toEqual({
      fileUrl: 'https://dav.jianguoyun.com/dav/wf.json',
      dirUrl: 'https://dav.jianguoyun.com/dav',
    });
    expect(resolveWebDavFileUrl('https://dav.jianguoyun.com/dav/')).toEqual({
      fileUrl: 'https://dav.jianguoyun.com/dav/WordFlow/wordflow_backup.json',
      dirUrl: 'https://dav.jianguoyun.com/dav/WordFlow',
    });
    const auth = buildWebDavAuthHeaders('user', 'pass123');
    expect(auth['Authorization']).toBe(`Basic ${btoa('user:pass123')}`);
  });

  it('normalizes NAS/extension meaning-style and FreeDictionary definitions safely', () => {
    const normalized = normalizeDefinitionItems([
      { partOfSpeech: 'n.', domain: '[计]', meaning: '缓冲区' },
      { partOfSpeech: 'verb', definitions: ['to run', 'to operate'] },
      { partOfSpeech: 'adj.' },
      'plain text definition',
    ]);
    expect(normalized).toEqual([
      { partOfSpeech: 'n.', domain: '[计]', texts: ['缓冲区'] },
      { partOfSpeech: 'verb', domain: '', texts: ['to run', 'to operate'] },
      { partOfSpeech: '', domain: '', texts: ['plain text definition'] },
    ]);
  });

  it('builds WordFlow Card fields and sends Basic Auth + API Key to AnkiConnect', async () => {
    const fields = buildAnkiNoteFields(
      {
        stableId: 'entry:test-1',
        normalizedTerm: 'ephemeral',
        displayForm: 'ephemeral',
        language: 'en',
        status: WF_STATUS.LEARNING,
        isPhrase: 0,
        translation: '短暂的',
        definitions: [{ partOfSpeech: 'adj.', domain: '[文]', meaning: '转瞬即逝的' }],
        phonetics: { us: '/ɪˈfem.ər.əl/' },
        customDefinition: '朝生暮死',
        createdAt: 1,
        updatedAt: 1,
        lastSeenAt: 1,
      },
      [
        {
          stableId: 'ctx:1',
          entryStableId: 'entry:test-1',
          sentence: 'Fame is ephemeral in modern media.',
          fingerprint: 'fp1',
          createdAt: 10,
          updatedAt: 10,
        },
      ],
    );
    expect(fields.WordFlowId).toBe('entry:test-1');
    expect(fields.Word).toBe('ephemeral');
    expect(fields.UserNote).toBe('朝生暮死');
    expect(fields.Definitions).toContain('短暂的');
    expect(fields.Definitions).toContain('转瞬即逝的');
    expect(fields.LatestExample).toContain('current-word-highlight');

    let capturedAuth = '';
    let capturedBody = '';
    const mockFetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      capturedAuth = (init?.headers as Record<string, string>)?.['Authorization'] || '';
      capturedBody = String(init?.body || '');
      return {
        ok: true,
        status: 200,
        json: async () => ({ result: 6, error: null }),
      } as Response;
    }) as typeof fetch;

    const conn = await testAnkiConnection(
      {
        ankiConnectUrl: 'https://anki.example.com',
        ankiDeckName: 'WordFlow',
        ankiBasicAuthUser: 'alice',
        ankiBasicAuthPass: 'secret',
        ankiApiKey: 'my-key',
      },
      mockFetch,
    );
    expect(conn.ok).toBe(true);
    expect(conn.version).toBe(6);
    expect(capturedAuth).toBe(`Basic ${btoa('alice:secret')}`);
    expect(JSON.parse(capturedBody)).toMatchObject({
      action: 'version',
      version: 6,
      key: 'my-key',
    });
  });

  it('translates sentences via Google and OpenAI-compatible AI endpoints', async () => {
    const googleMock = (async () =>
      ({
        ok: true,
        status: 200,
        json: async () => [
          [
            ['知识就是', 'Knowledge is '],
            ['力量。', 'power.'],
          ],
        ],
      }) as Response) as typeof fetch;
    const googleRes = await translateWithGoogle('Knowledge is power.', googleMock);
    expect(googleRes).toBe('知识就是力量。');

    const aiMock = (async () =>
      ({
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { content: '“知识就是力量。”' } }],
        }),
      }) as Response) as typeof fetch;
    const aiRes = await translateWithAi(
      'Knowledge is power.',
      {
        aiTranslationUrl: 'https://api.example.com/v1',
        aiTranslationApiKey: 'sk-test',
        aiTranslationModel: 'gpt-4o-mini',
      },
      aiMock,
    );
    expect(aiRes).toBe('知识就是力量。');
  });

  it('triggers hover lookup on desktop mouse pointerover after configured delay', () => {
    vi.useFakeTimers();
    try {
      const doc = document.implementation.createHTMLDocument('chapter-hover');
      doc.body.innerHTML = '<p>A serendipity moment.</p>';

      useWordFlowStore.setState({
        initialized: true,
        settings: {
          ...useWordFlowStore.getState().settings,
          enabled: true,
          hoverLookupEnabled: true,
          hoverDelayMs: 200,
        },
        statusMap: new Map(),
        activeLookup: null,
        isLookupPinned: false,
      });

      attachWordFlowToDocument(doc, { bookKey: 'book-hover', bookTitle: 'Hover Book' });
      const target = doc.body.querySelector<HTMLElement>('.wf-word[data-wf-term="serendipity"]')!;
      const ev = new Event('pointerover', { bubbles: true }) as PointerEvent;
      Object.defineProperty(ev, 'pointerType', { value: 'mouse' });
      target.dispatchEvent(ev);

      expect(useWordFlowStore.getState().activeLookup).toBeNull();
      vi.advanceTimersByTime(220);

      const lookup = useWordFlowStore.getState().activeLookup;
      expect(lookup?.term).toBe('serendipity');
      expect(lookup?.trigger).toBe('hover');
      expect(lookup?.anchorRect).toBeDefined();

      detachWordFlowFromDocument(doc);
    } finally {
      vi.useRealTimers();
    }
  });
});
