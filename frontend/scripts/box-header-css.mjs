import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// BoxHeader.module.css keeps its untokenized values as `--box-header-*`
// properties on `.header`. Tests read the module with those values inlined so
// they assert the rendered sizes, not the indirection.
export function readBoxHeaderCss() {
  const source = readFileSync(
    new URL('../src/components/BoxHeader.module.css', import.meta.url),
    'utf8',
  );
  const definitions = new Map();
  for (const [, name, value] of source.matchAll(
    /^\s*(--box-header-[\w-]+):\s*([^;]+);/gm,
  )) {
    if (name === '--box-header-accent') continue;
    assert.equal(definitions.has(name), false, `${name} defined twice`);
    assert.doesNotMatch(value, /var\(--box-header-/, `${name} is circular`);
    definitions.set(name, value.trim());
  }
  return source.replace(/var\((--box-header-[\w-]+)\)/g, (match, name) => {
    if (name === '--box-header-accent') return match;
    assert.ok(definitions.has(name), `${name} is not defined`);
    return definitions.get(name);
  });
}
