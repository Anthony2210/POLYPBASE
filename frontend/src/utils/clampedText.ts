/**
 * A cut inside a word goes back to the previous space only when this many
 * characters or fewer would be removed: about one ordinary word. A longer
 * word, a URL, or text without spaces is cut where it stops fitting, so the
 * last line stays filled.
 */
export const CLAMP_WORD_BACKTRACK_LIMIT = 20;

/**
 * User-perceived characters of `text`. A cut between two of them never splits
 * a surrogate pair, a combining mark or an emoji sequence. Without
 * `Intl.Segmenter`, code points are the fallback.
 */
export function textGraphemes(text: string): string[] {
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    const segmenter = new Intl.Segmenter(undefined, {
      granularity: 'grapheme',
    });
    return Array.from(segmenter.segment(text), ({ segment }) => segment);
  }
  return Array.from(text);
}

const SPACE = /^\s+$/u;

/**
 * The visible prefix when the first `fitCount` graphemes are the most that
 * fit beside the control.
 */
export function clampedPrefix(graphemes: string[], fitCount: number): string {
  const count = Math.max(0, Math.min(fitCount, graphemes.length));
  const insideWord =
    count > 0 &&
    count < graphemes.length &&
    !SPACE.test(graphemes[count - 1]) &&
    !SPACE.test(graphemes[count]);
  const cut = graphemes.slice(0, count).join('').trimEnd();
  if (!insideWord) return cut;
  let space = count - 1;
  while (space >= 0 && !SPACE.test(graphemes[space])) space -= 1;
  if (space < 0 || count - space - 1 > CLAMP_WORD_BACKTRACK_LIMIT) return cut;
  // Never go back to an empty prefix.
  return graphemes.slice(0, space).join('').trimEnd() || cut;
}
