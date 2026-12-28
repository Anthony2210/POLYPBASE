import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  CLAMP_WORD_BACKTRACK_LIMIT,
  clampedPrefix,
  textGraphemes,
} from './clampedText';

describe('textGraphemes', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('keeps emoji sequences, combining marks and surrogate pairs whole', () => {
    const family = '👨‍👩‍👧';
    const flag = '🇯🇵';
    const accent = 'é';
    const astral = '𠮷';
    expect(textGraphemes(`a${family}${flag}${accent}${astral}`)).toEqual([
      'a',
      family,
      flag,
      accent,
      astral,
    ]);
  });

  it('falls back to code points without Intl.Segmenter', () => {
    vi.stubGlobal('Intl', { ...Intl, Segmenter: undefined });
    expect(textGraphemes('a𠮷b')).toEqual(['a', '𠮷', 'b']);
  });
});

describe('clampedPrefix', () => {
  const cut = (text: string, fitCount: number) =>
    clampedPrefix(textGraphemes(text), fitCount);

  it('goes back to the previous space when the cut word is short', () => {
    const text = 'Polyps were counted under the lamp today';
    // The cut falls inside "under".
    expect(cut(text, 'Polyps were counted un'.length)).toBe(
      'Polyps were counted',
    );
  });

  it('keeps a cut that falls between words', () => {
    const text = 'Polyps were counted under the lamp';
    expect(cut(text, 'Polyps were '.length)).toBe('Polyps were');
  });

  it('cuts inside a long URL after a short word', () => {
    const url = `https://example.test/${'culture-observation-'.repeat(10)}`;
    const text = `Voir ${url}`;
    const fit = 60;
    expect(cut(text, fit)).toBe(text.slice(0, fit));
  });

  it('cuts inside a long word that follows a sentence', () => {
    const text = `Counted today. Demo${'Polypbase'.repeat(20)}`;
    const fit = 'Counted today. '.length + CLAMP_WORD_BACKTRACK_LIMIT + 1;
    expect(cut(text, fit)).toBe(text.slice(0, fit));
    // One grapheme shorter, the removed part is one ordinary word.
    expect(cut(text, fit - 1)).toBe('Counted today.');
  });

  it('cuts Japanese text with one early space where it stops fitting', () => {
    const text = `観察 ${'ポリプの観察記録です。'.repeat(10)}`;
    expect(cut(text, 40)).toBe(Array.from(text).slice(0, 40).join(''));
  });

  it('never splits an emoji sequence at the cut', () => {
    const family = '👨‍👩‍👧';
    const text = `${'あ'.repeat(30)}${family}${'い'.repeat(30)}`;
    const graphemes = textGraphemes(text);
    expect(clampedPrefix(graphemes, 31)).toBe(`${'あ'.repeat(30)}${family}`);
    expect(clampedPrefix(graphemes, 30)).toBe('あ'.repeat(30));
  });

  it('never goes back to an empty prefix', () => {
    expect(cut(' Polypbase', 4)).toBe(' Pol');
  });
});
