import { describe, expect, it, vi } from 'vitest';
import {
  extractSentenceFromNode,
  isEnglishPhrase,
  normalizeTerm,
  stringHash,
} from '@/wordflow/normalization';
import { normalizeDefinitionItems } from '@/wordflow/dictionary';
import { attachWordFlowToDocument, detachWordFlowFromDocument } from '@/wordflow/highlighter';
import { useWordFlowStore } from '@/wordflow/store';
import {
  buildSyncServerHeaders,
  normalizeSyncServerUrl,
  testSyncServerConnection,
} from '@/wordflow/syncServer';
import { WF_STATUS } from '@/wordflow/types';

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

  it('normalizes Sync Server URL and builds Lucky Basic Auth + X-API-Key headers', () => {
    expect(normalizeSyncServerUrl('https://wf.example.com///')).toBe('https://wf.example.com');
    expect(() => normalizeSyncServerUrl('ftp://wf.example.com')).toThrow();

    const luckyHeaders = buildSyncServerHeaders({
      apiToken: 'wf-token',
      basicAuthUser: 'lucky',
      basicAuthPass: 'pass123',
    });
    expect(luckyHeaders['Authorization']).toBe(`Basic ${btoa('lucky:pass123')}`);
    expect(luckyHeaders['X-API-Key']).toBe('wf-token');

    const directHeaders = buildSyncServerHeaders({ apiToken: 'wf-token' });
    expect(directHeaders['Authorization']).toBe('Bearer wf-token');
    expect(directHeaders['X-API-Key']).toBe('wf-token');
  });

  it('tests Sync Server connection via /v1/sync/status', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true, counts: { entries: 42 }, dict: { enabled: true } }), {
        status: 200,
      }),
    );

    const res = await testSyncServerConnection({
      url: 'https://wf.example.com',
      apiToken: 'tok',
      basicAuthUser: 'u',
      basicAuthPass: 'p',
    });
    expect(res.ok).toBe(true);
    expect(res.dictEnabled).toBe(true);
    expect(res.message).toContain('42');
    fetchSpy.mockRestore();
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
});
