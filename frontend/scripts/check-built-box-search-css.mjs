import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';

const assets = new URL('../dist/assets/', import.meta.url);
const files = (await readdir(assets)).filter((name) => name.endsWith('.css'));
const css = (
  await Promise.all(
    files.map((name) => readFile(new URL(name, assets), 'utf8')),
  )
).join('\n');

assert(
  /\.box-search-controls\s*\{[^}]*display:\s*flex\b/.test(css),
  'Built CSS is missing the box search controls layout',
);
assert(
  /\[data-box-status\][^{}]*\{[^}]*border-inline-start:[^}]*var\(--search-box-state\b/.test(
    css,
  ),
  'Built CSS is missing the box search result status band',
);
for (const status of ['active', 'pending_review', 'inactive']) {
  assert(
    new RegExp(
      `\\[data-box-status=["']?${status}["']?\\]\\s*\\{[^}]*--search-box-state:`,
    ).test(css),
    `Built CSS is missing the status band color for ${status}`,
  );
}
console.log('Built CSS includes the box search controls and status bands.');
