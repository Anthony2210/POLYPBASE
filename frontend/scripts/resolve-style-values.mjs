import { readFileSync } from 'node:fs';

// Compatibility for legacy source-based contracts: keep asserting the same
// literal geometry after a global value moves to the root token sheet. Only
// resolve explicitly requested root tokens; component overrides are not parsed.
const source = readFileSync(
  new URL('../src/styles/tokens.css', import.meta.url),
  'utf8',
);
const screenRoot = source.match(/:root\s*\{([^}]*)\}/)?.[1] ?? source;
const rootValues = new Map(
  Array.from(
    screenRoot.matchAll(/^\s*(--[\w-]+):\s*([^;]+);/gm),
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
  const resolveToken = (name, seen) => {
    if (!rootValues.has(name))
      throw new Error(`Unknown root style token: ${name}`);
    if (seen.has(name)) throw new Error(`Circular root style token: ${name}`);
    const nextSeen = new Set(seen);
    nextSeen.add(name);
    return rootValues
      .get(name)
      .replace(/var\((--[\w-]+)\)/g, (original, nested) =>
        accepts(nested) ? resolveToken(nested, nextSeen) : original,
      );
  };
  return text.replace(/var\((--[\w-]+)\)/g, (original, name) => {
    if (!accepts(name)) return original;
    return resolveToken(name, new Set());
  });
}
