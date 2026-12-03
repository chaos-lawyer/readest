import { describe, expect, it } from 'vitest';
import { updatePhraseIndex } from '@/wordflow/phraseIndex';
import { matchPhrases } from '@/wordflow/phraseMatcher';
import { WF_STATUS, type WordFlowEntry } from '@/wordflow/types';

const entry = (normalizedTerm: string, isPhrase = 1): WordFlowEntry => ({
  stableId: normalizedTerm,
  normalizedTerm,
  displayForm: normalizedTerm,
  language: 'en',
  isPhrase,
  status: WF_STATUS.LEARNING,
  createdAt: 1,
  updatedAt: 1,
  lastSeenAt: 1,
});

describe('WordFlow phrase matching', () => {
  const index = updatePhraseIndex([
    entry('take into'),
    entry('take into account'),
    entry('into account'),
    entry("don't give up"),
    entry('one two', 0),
    entry('one two three four five six seven eight nine ten'),
  ]);

  it('takes the longest leftmost match and reports original UTF-16 offsets', () => {
    const text = '📖 Take  Into\u00a0Account; take into.';
    expect(matchPhrases(text, index)).toEqual([
      { term: 'take into account', start: 3, end: 21 },
      { term: 'take into', start: 23, end: 32 },
    ]);
    expect(matchPhrases('take into account', index)).toHaveLength(1);
    expect(
      matchPhrases(
        'take into account',
        updatePhraseIndex([entry('take into'), entry('into account')]),
      ),
    ).toEqual([{ term: 'take into', start: 0, end: 9 }]);
  });

  it('requires complete tokens and whitespace between them', () => {
    const exact = updatePhraseIndex([entry('take into account')]);
    for (const text of [
      'take into, account',
      'take into\n\naccount',
      'take into\u2029account',
      'mistake into account',
      'take into accounts',
      'étake into account',
      'take into account2',
      'take into-account',
    ]) {
      expect(matchPhrases(text, exact), text).toEqual([]);
    }
    expect(matchPhrases('Don’t give up', index)).toEqual([
      { term: "don't give up", start: 0, end: 13 },
    ]);
  });

  it('honors the phrase flag and the 2–9 word limit', () => {
    expect(matchPhrases('one two three four five six seven eight nine ten', index)).toEqual([]);
    const nine = 'one two three four five six seven eight nine';
    expect(matchPhrases(nine, updatePhraseIndex([entry(nine)]))).toHaveLength(1);
  });

  it('matches high-confidence inflections in either direction when lemma matching is enabled', () => {
    const text = 'Took into account. Giving up.';
    const variants = updatePhraseIndex([entry('take into account'), entry('gave up')]);
    expect(matchPhrases(text, variants, false)).toEqual([]);
    expect(matchPhrases(text, variants, true)).toEqual([
      { term: 'take into account', start: 0, end: 17 },
      { term: 'gave up', start: 19, end: 28 },
    ]);
    expect(matchPhrases('take into our account', variants, true)).toEqual([]);
    expect(matchPhrases('take into, accounts', variants, true)).toEqual([]);
  });

  it('prefers the longest occurrence, then its exact saved spelling, and skips ambiguous families', () => {
    const variants = updatePhraseIndex([
      entry('take into'),
      entry('took into account'),
      entry('take into account'),
    ]);
    expect(matchPhrases('Took into account', variants, true)[0]?.term).toBe('took into account');
    expect(matchPhrases('takes into account', variants, true)[0]?.term).toBe('take into');

    const longer = updatePhraseIndex([entry('take into'), entry('took into account')]);
    expect(matchPhrases('take into account', longer, true)[0]?.term).toBe('took into account');
  });

  it('keeps exact-only saved phrases out of the lemma trie', () => {
    const phrase = { ...entry('give up'), exactOnly: true };
    const exact = updatePhraseIndex([phrase]);
    expect(matchPhrases('gave up', exact, true)).toEqual([]);
    expect(matchPhrases('give up', exact, true)).toHaveLength(1);
    const relaxed = updatePhraseIndex([{ ...phrase, exactOnly: false }], exact);
    expect(relaxed).not.toBe(exact);
    expect(matchPhrases('gave up', relaxed, true)[0]?.term).toBe('give up');
  });

  it('reuses the trie for status changes and replaces it for additions and deletions', () => {
    const phrase = entry('take into account');
    const original = updatePhraseIndex([phrase]);
    expect(updatePhraseIndex([{ ...phrase, status: WF_STATUS.KNOWN }], original)).toBe(original);
    expect(updatePhraseIndex([phrase, entry('into account')], original)).not.toBe(original);
    expect(updatePhraseIndex([], original)).not.toBe(original);
  });
});
