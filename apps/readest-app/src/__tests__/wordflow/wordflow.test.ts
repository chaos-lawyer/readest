import { describe, expect, it, vi } from 'vitest';
import {
  areSameWordFamily,
  expandInflectedForms,
  extractLemmaFromDictText,
  resolveCanonicalLemma,
} from '@/wordflow/lemmatizer';
import {
  extractSentenceFromNode,
  isEnglishPhrase,
  normalizeTerm,
  stringHash,
} from '@/wordflow/normalization';
import { detectSentenceCollocations, normalizeDefinitionItems } from '@/wordflow/dictionary';
import { attachWordFlowToDocument, detachWordFlowFromDocument } from '@/wordflow/highlighter';
import { updatePhraseIndex } from '@/wordflow/phraseIndex';
import { matchPhrases } from '@/wordflow/phraseMatcher';
import { buildStatusMaps, resolveTermStatus, useWordFlowStore } from '@/wordflow/store';
import {
  allocationToEntrySenses,
  buildSyncServerHeaders,
  fetchServerColors,
  normalizeSyncServerUrl,
  sanitizeAnkiSenses,
  testSyncServerConnection,
  translateSentenceViaServer,
} from '@/wordflow/syncServer';
import { WF_STATUS, type WordFlowEntry } from '@/wordflow/types';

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

  it('fetches server-managed vocabulary level colors via /v1/colors', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ok: true,
          preset: 'editorial',
          updatedAt: 123456,
          rgba: {
            new: 'rgba(91, 127, 166, 0.22)',
            learning: 'rgba(217, 119, 6, 0.26)',
            recognized: 'rgba(194, 106, 74, 0.26)',
            familiar: 'rgba(61, 139, 110, 0.22)',
            known: 'rgba(140, 133, 123, 0.18)',
          },
        }),
        { status: 200 },
      ),
    );

    const res = await fetchServerColors({
      url: 'https://wf.example.com',
      apiToken: 'tok',
    });
    expect(res?.preset).toBe('editorial');
    expect(res?.colors.learning).toBe('rgba(217, 119, 6, 0.26)');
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

  it('lemmatizes regular/irregular inflections and protects ambiguous/non-inflected words', () => {
    expect(resolveCanonicalLemma('running')).toBe('run');
    expect(resolveCanonicalLemma('stopped')).toBe('stop');
    expect(resolveCanonicalLemma('making')).toBe('make');
    expect(resolveCanonicalLemma('studied')).toBe('study');
    expect(resolveCanonicalLemma('went')).toBe('go');
    expect(resolveCanonicalLemma('children')).toBe('child');
    expect(resolveCanonicalLemma("children's")).toBe('child');
    expect(resolveCanonicalLemma('better')).toBe('good');
    expect(resolveCanonicalLemma("it's")).toBe("it's");
    expect(resolveCanonicalLemma('news')).toBe('news');
    expect(resolveCanonicalLemma('building')).toBe('building');
    expect(resolveCanonicalLemma('left')).toBe('left');
    expect(extractLemmaFromDictText('原型: failed 是 fail 的过去式', 'failed')).toBe('fail');
    expect(expandInflectedForms('go')).toContain('went');
    expect(areSameWordFamily('run', 'running')).toBe(true);
  });

  it('resolves inflected word statuses in chapter DOM with exact-first and lemma-fallback', () => {
    const now = Date.now();
    const entries: WordFlowEntry[] = [
      {
        stableId: 'entry:develop',
        normalizedTerm: 'develop',
        displayForm: 'develop',
        lemma: 'develop',
        language: 'en',
        status: WF_STATUS.KNOWN,
        isPhrase: 0,
        createdAt: now,
        updatedAt: now,
        lastSeenAt: now,
      },
      {
        stableId: 'entry:go',
        normalizedTerm: 'go',
        displayForm: 'go',
        lemma: 'go',
        language: 'en',
        status: WF_STATUS.FAMILIAR,
        isPhrase: 0,
        createdAt: now,
        updatedAt: now,
        lastSeenAt: now,
      },
      {
        stableId: 'entry:build',
        normalizedTerm: 'build',
        displayForm: 'build',
        lemma: 'build',
        language: 'en',
        status: WF_STATUS.KNOWN,
        isPhrase: 0,
        createdAt: now,
        updatedAt: now,
        lastSeenAt: now,
      },
      {
        stableId: 'entry:building',
        normalizedTerm: 'building',
        displayForm: 'building',
        lemma: 'building',
        exactOnly: true,
        language: 'en',
        status: WF_STATUS.LEARNING,
        isPhrase: 0,
        createdAt: now,
        updatedAt: now,
        lastSeenAt: now,
      },
      {
        stableId: 'entry:studied',
        normalizedTerm: 'studied',
        displayForm: 'studied',
        lemma: 'study',
        language: 'en',
        status: WF_STATUS.RECOGNIZED,
        isPhrase: 0,
        createdAt: now,
        updatedAt: now,
        lastSeenAt: now,
      },
    ];

    const { statusMap, lemmaStatusMap } = buildStatusMaps(entries);
    expect(resolveTermStatus('developed', statusMap, lemmaStatusMap, true)).toBe(WF_STATUS.KNOWN);
    expect(resolveTermStatus('went', statusMap, lemmaStatusMap, true)).toBe(WF_STATUS.FAMILIAR);
    expect(resolveTermStatus('building', statusMap, lemmaStatusMap, true)).toBe(WF_STATUS.LEARNING);
    expect(resolveTermStatus('studying', statusMap, lemmaStatusMap, true)).toBe(
      WF_STATUS.RECOGNIZED,
    );
    expect(resolveTermStatus('developed', statusMap, lemmaStatusMap, false)).toBe(
      WF_STATUS.UNSAVED_NEW,
    );

    const doc = document.implementation.createHTMLDocument('chapter-lemma');
    doc.body.innerHTML = '<p>They developed a building and went studying.</p>';

    useWordFlowStore.setState({
      initialized: true,
      settings: {
        ...useWordFlowStore.getState().settings,
        enabled: true,
        highlightNewWords: true,
        lemmaMatchingEnabled: true,
      },
      statusMap,
      lemmaStatusMap,
      activeLookup: null,
    });

    attachWordFlowToDocument(doc, { bookKey: 'book-2', bookTitle: 'Lemma Book' });
    const byTerm = new Map(
      Array.from(doc.body.querySelectorAll<HTMLElement>('.wf-word')).map((el) => [
        el.dataset['wfTerm'],
        Number(el.dataset['wfStatus']),
      ]),
    );
    expect(byTerm.get('developed')).toBe(WF_STATUS.KNOWN);
    expect(byTerm.get('building')).toBe(WF_STATUS.LEARNING);
    expect(byTerm.get('went')).toBe(WF_STATUS.FAMILIAR);
    expect(byTerm.get('studying')).toBe(WF_STATUS.RECOGNIZED);

    detachWordFlowFromDocument(doc);
  });

  it('translates sentences in real time via Sync Server /v1/translate', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ translation: '他迅速地跑了过去。', cached: false }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const translated = await translateSentenceViaServer(
      { url: 'https://sync.example.com/', apiToken: 'secret-token' },
      {
        text: 'He ran quickly across the room.',
        focusTerm: 'ran',
        contextStableId: 'ctx-123',
      },
    );

    expect(translated).toBe('他迅速地跑了过去。');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(url).toBe('https://sync.example.com/v1/translate');
    expect(init?.method).toBe('POST');
    const body = JSON.parse(String(init?.body || '{}'));
    expect(body).toMatchObject({
      text: 'He ran quickly across the room.',
      sourceLang: 'en',
      focusTerm: 'ran',
      contextStableId: 'ctx-123',
    });
    fetchSpy.mockRestore();
  });

  it('fetches synced accent theme alongside vocab colors from /v1/colors', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ok: true,
          preset: 'morandi',
          accent: 'rose',
          updatedAt: 12345,
          rgba: {
            new: 'rgba(124, 152, 182, 0.24)',
            learning: 'rgba(212, 163, 115, 0.3)',
            recognized: 'rgba(201, 138, 124, 0.28)',
            familiar: 'rgba(132, 169, 140, 0.26)',
            known: 'rgba(163, 163, 163, 0.18)',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const result = await fetchServerColors({
      url: 'https://sync.example.com/',
      apiToken: 'secret-token',
    });
    expect(result?.preset).toBe('morandi');
    expect(result?.accent).toBe('rose');
    fetchSpy.mockRestore();
  });

  it('sanitizes synced ankiSenses and converts AnkiAllocation for offline display', () => {
    expect(sanitizeAnkiSenses(undefined)).toBeUndefined();
    expect(
      sanitizeAnkiSenses([
        { stableId: 's1', meaning: '河岸', contextStableIds: ['c1', '', 'c2'], paused: false },
        { stableId: '', meaning: 'invalid' },
        { stableId: 's2', meaning: '堤岸', contextStableIds: ['c3'], paused: true },
      ]),
    ).toEqual([
      {
        stableId: 's1',
        meaning: '河岸',
        contextStableIds: ['c1', 'c2'],
        paused: false,
        mastered: false,
      },
      { stableId: 's2', meaning: '堤岸', contextStableIds: ['c3'], paused: true, mastered: false },
    ]);

    expect(
      allocationToEntrySenses({
        revision: 'rev-1',
        senses: [
          { stableId: 's1', meaning: '河岸', paused: false, mastered: true },
          { stableId: 's2', meaning: '生气', paused: true },
        ],
        assignments: { c1: 's1', c2: 's1', c3: 's2' },
        unassignedContextIds: ['c4'],
      }),
    ).toEqual([
      {
        stableId: 's1',
        meaning: '河岸',
        contextStableIds: ['c1', 'c2'],
        paused: false,
        mastered: true,
      },
      { stableId: 's2', meaning: '生气', contextStableIds: ['c3'], paused: true, mastered: false },
    ]);
  });

  it('matches discontinuous slot collocations in chapter DOM without swallowing filler words', () => {
    expect(isEnglishPhrase('take sb. for granted')).toBe(true);
    expect(isEnglishPhrase("make up one's mind")).toBe(true);
    expect(isEnglishPhrase('abandon oneself to')).toBe(true);
    expect(isEnglishPhrase('eat sth.')).toBe(false);

    const now = Date.now();
    const entries: WordFlowEntry[] = [
      {
        stableId: 'entry:take-granted',
        normalizedTerm: 'take sb. for granted',
        displayForm: 'take sb. for granted',
        lemma: 'take sb. for granted',
        language: 'en',
        status: WF_STATUS.LEARNING,
        isPhrase: 1,
        createdAt: now,
        updatedAt: now,
        lastSeenAt: now,
      },
      {
        stableId: 'entry:ominous',
        normalizedTerm: 'ominous',
        displayForm: 'ominous',
        lemma: 'ominous',
        language: 'en',
        status: WF_STATUS.RECOGNIZED,
        isPhrase: 0,
        createdAt: now,
        updatedAt: now,
        lastSeenAt: now,
      },
    ];

    const phraseIndex = updatePhraseIndex(entries);
    const rawMatches = matchPhrases('He took my ominous warning for granted.', phraseIndex, true);
    expect(rawMatches).toEqual([
      {
        term: 'take sb. for granted',
        start: 3,
        end: 38,
        spans: [
          { start: 3, end: 7 },
          { start: 27, end: 38 },
        ],
      },
    ]);

    const { statusMap, lemmaStatusMap } = buildStatusMaps(entries);
    const doc = document.implementation.createHTMLDocument('chapter-colloc');
    doc.body.innerHTML = '<p>He took my ominous warning for granted.</p>';

    useWordFlowStore.setState({
      initialized: true,
      settings: {
        ...useWordFlowStore.getState().settings,
        enabled: true,
        highlightNewWords: true,
        phraseHighlightEnabled: true,
        lemmaMatchingEnabled: true,
      },
      statusMap,
      lemmaStatusMap,
      phraseIndex,
      activeLookup: null,
    });

    attachWordFlowToDocument(doc, { bookKey: 'book-colloc', bookTitle: 'Collocation Book' });
    const spans = Array.from(doc.body.querySelectorAll<HTMLElement>('.wf-word'));
    expect(
      spans.map((el) => [el.textContent, el.dataset['wfTerm'], el.dataset['wfPhrase'] || '0']),
    ).toEqual([
      ['He', 'he', '0'],
      ['took', 'take sb. for granted', '1'],
      ['my', 'my', '0'],
      ['ominous', 'ominous', '0'],
      ['warning', 'warning', '0'],
      ['for granted', 'take sb. for granted', '1'],
    ]);

    // Clicking the second skeleton span opens the unified collocation entry with the full sentence
    spans[5]!.click();
    const lookup = useWordFlowStore.getState().activeLookup;
    expect(lookup?.term).toBe('take sb. for granted');
    expect(lookup?.displayForm).toBe('took … for granted');
    expect(lookup?.sentence).toBe('He took my ominous warning for granted.');

    detachWordFlowFromDocument(doc);
  });

  it('detects sentence collocations via Sync Server /v1/dict/collocations', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          dictionaryRevision: 'rev-1',
          items: [
            {
              canonicalTerm: 'take sb. for granted',
              normalizedTerm: 'take sb. for granted',
              meaning: '视某人为理所当然',
              entry: {
                word: 'take sb. for granted',
                translation: '视某人为理所当然',
                definitions: [{ partOfSpeech: 'v.', meaning: '视某人为理所当然' }],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const items = await detectSentenceCollocations('He took my warning for granted.', 'granted', {
      ...useWordFlowStore.getState().settings,
      syncServerEnabled: true,
      syncServerUrl: 'https://sync.example.com',
      syncServerApiToken: 'tok',
    });
    expect(items).toHaveLength(1);
    expect(items[0]?.canonicalTerm).toBe('take sb. for granted');
    expect(items[0]?.meaning).toBe('视某人为理所当然');
    expect(items[0]?.dictionary?.definitions[0]?.meaning).toBe('视某人为理所当然');
    fetchSpy.mockRestore();
  });
});
