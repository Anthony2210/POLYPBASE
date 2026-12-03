import { readFileSync } from 'node:fs';

// Compatibility for legacy source-based contracts: keep asserting the same
// literal geometry after a global value moves to the root token sheet. Only
// resolve explicitly requested root tokens; component overrides are not parsed.
const source = readFileSync(
  new URL('../src/styles/tokens.css', import.meta.url),
  'utf8',
);
const rootValues = new Map(
  Array.from(
    source.matchAll(/^\s*(--[\w-]+):\s*([^;]+);/gm),
    ([, name, value]) => [name, value.trim()],
  ),
);

export const resolveTypography = (text) =>
  resolveStyleValues(text, (name) =>
    /^(?:--font-(?:size-|weight-)|--line-height-)/.test(name),
  );

export const resolveControlSizes = (text) =>
  resolveStyleValues(text, (name) =>
    ['--control-height-base', '--touch-target'].includes(name),
  );

export function resolveStyleValues(text, accepts) {
  return text.replace(/var\((--[\w-]+)\)/g, (original, name) => {
    if (!accepts(name)) return original;
    if (!rootValues.has(name))
      throw new Error(`Unknown root style token: ${name}`);
    return rootValues.get(name);
  });
}
