import postcss from 'postcss';
import { readFileSync } from 'node:fs';

const ANCHOR = /^(?::where\(\.root\) ?)?:global\(/;

function unwrapSelector(selector) {
  const flat = selector
    .replace(/\s+/g, ' ')
    .replace(/(?<=\S):where\(\.root\)/g, '')
    .trim();
  const anchor = flat.match(ANCHOR);
  if (!anchor) return flat;
  let depth = 1;
  let cursor = anchor[0].length;
  while (depth > 0) {
    if (cursor >= flat.length)
      throw new Error(`Unbalanced :global() in ${selector}`);
    if (flat[cursor] === '(') depth += 1;
    if (flat[cursor] === ')') depth -= 1;
    cursor += 1;
  }
  return (
    flat.slice(anchor[0].length, cursor - 1).trim() + flat.slice(cursor)
  ).trim();
}

/**
 * Returns a CSS Module source with its `:where(.root)` anchors and
 * `:global(...)` wrappers removed, one selector per line, so source tests can
 * match the global selectors that the module styles.
 */
export function globalSelectorText(source) {
  const root = postcss.parse(source);
  root.walkRules((rule) => {
    rule.selector = rule.selectors.map(unwrapSelector).join(',\n');
  });
  return root.toString();
}

export function componentStyleText(name) {
  return globalSelectorText(
    readFileSync(
      new URL(`../src/components/${name}.module.css`, import.meta.url),
      'utf8',
    ),
  );
}

/** Location page CSS Modules that replaced `styles/pages/zones.css`. */
export const LOCATION_STYLE_MODULES = [
  'LocationPage',
  'ZonesView',
  'ZoneMovementHistory',
  'ZoneProbeCharts',
].map((name) => `src/components/${name}.module.css`);

/** Returns the global selector text of every location page module. */
export function locationStylesText() {
  return LOCATION_STYLE_MODULES.map((file) =>
    globalSelectorText(
      readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'),
    ),
  ).join('\n');
}
