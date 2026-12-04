import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const dist = resolve(
  process.argv[2] ?? fileURLToPath(new URL('../dist', import.meta.url)),
);
await readFile(join(dist, 'index.html'));
const entries = await readdir(dist, { recursive: true, withFileTypes: true });
let scripts = 0;
for (const entry of entries) {
  if (!entry.isFile()) continue;
  assert(
    !/styleguide/i.test(entry.name),
    `Styleguide asset shipped: ${entry.name}`,
  );
  if (/\.m?js$/.test(entry.name)) scripts++;
  if (!/\.(?:m?js|css|html|json|map)$/.test(entry.name)) continue;
  const content = await readFile(join(entry.parentPath, entry.name), 'utf8');
  assert(
    !/\/styleguide\b|labo-(light|dark)|Labo net styleguide|--ln-surface-canvas/.test(
      content,
    ),
    `Styleguide content shipped: ${entry.name}`,
  );
}
assert(scripts > 0, 'Release bundle check found no JavaScript');
console.log(
  'Release bundle contains no Labo net styleguide assets or content.',
);
