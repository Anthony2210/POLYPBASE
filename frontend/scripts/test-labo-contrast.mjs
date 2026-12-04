import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { measurePairs, readPalette, themes } from '../src/labo/contrast.mjs';

const css = await readFile(
  new URL('../src/labo/colors.css', import.meta.url),
  'utf8',
);
for (const theme of themes) {
  test(`${theme} meets WCAG contrast for every supported pair`, () => {
    const measured = measurePairs(readPalette(css, theme));
    const failures = measured
      .filter(({ ratio, minimum }) => ratio < minimum)
      .map(
        ({ foreground, background, ratio, minimum }) =>
          `${foreground} on ${background}: ${ratio.toFixed(3)}:1 (minimum ${minimum}:1)`,
      );
    assert.deepEqual(failures, []);
  });
}
