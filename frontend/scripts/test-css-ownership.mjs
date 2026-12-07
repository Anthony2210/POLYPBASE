import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  allowlistKeys,
  analyzeCssOwnership,
  buildAllowlist,
} from './css-ownership.mjs';

const frontendRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);

const fixturesRoot = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'css-ownership',
);

const runCase = async (name, keys) => {
  const frontendRoot = path.join(fixturesRoot, name);
  const allowlist = JSON.parse(
    await readFile(path.join(frontendRoot, 'allowlist.json'), 'utf8'),
  );
  return analyzeCssOwnership({
    frontendRoot,
    allowlistKeys: keys ?? allowlistKeys(allowlist),
  });
};

test('valid fixture: layered, token-based CSS reports no violations', async () => {
  const result = await runCase('valid');
  assert.deepEqual(result.violations, []);
  assert.deepEqual(result.legacy, []);
  assert.deepEqual(result.stale, []);
  assert.ok(result.files.includes('src/styles/tokens.css'));
  assert.ok(result.files.includes('src/components/widget.module.css'));
});

test('legacy fixture: allowlisted file + property + value entries pass', async () => {
  const result = await runCase('legacy');
  assert.deepEqual(result.violations, []);
  assert.equal(result.legacy.length, 7);
  assert.deepEqual(result.stale, []);
  const files = new Set(result.legacy.map((violation) => violation.file));
  assert.deepEqual([...files], ['src/components/legacy.css']);
});

test('legacy fixture: allowlist regenerates from the same keys', async () => {
  const empty = await runCase('legacy', new Set());
  const rebuilt = buildAllowlist(empty.violations);
  const committed = JSON.parse(
    await readFile(path.join(fixturesRoot, 'legacy', 'allowlist.json'), 'utf8'),
  );
  assert.deepEqual(rebuilt.entries, committed.entries);
});

test('violations fixture: each new violation type is flagged', async () => {
  const result = await runCase('violations');
  const flagged = result.violations
    .map(
      (violation) =>
        `${violation.kind}:${violation.property}=${violation.value}`,
    )
    .sort();
  assert.deepEqual(flagged, [
    'font-size:font-size=14px',
    'radius:border-radius=8px',
    'raw-color:color=#123456',
    'shadow:box-shadow=0 4px 8px rgb(0 0 0 / 30%)',
    'unlayered-global:@global=body',
    'unlayered-rule:@layer=.new-panel',
    'z-index:z-index=50',
  ]);
});

test('violations fixture: allowlisted values stay legacy, not violations', async () => {
  const result = await runCase('violations');
  const legacyKeys = result.legacy.map(
    (violation) => `${violation.property}=${violation.value}`,
  );
  assert.ok(legacyKeys.includes('color=#fff'));
  assert.ok(legacyKeys.includes('font-size=13px'));
  assert.ok(legacyKeys.includes('@layer=.legacy-panel'));
  assert.ok(
    result.violations.every(
      (violation) =>
        !legacyKeys.includes(`${violation.property}=${violation.value}`),
    ),
  );
  assert.equal(result.stale.length, 4);
});

test('metrics: per-file and total lines and distinct values', async () => {
  const result = await runCase('valid');
  const card = result.metrics.perFile['src/styles/components/card.css'];
  assert.ok(card.lines > 0);
  assert.deepEqual(card.fontSizes, ['var(--font-size-ui-100)']);
  assert.deepEqual(card.colors.sort(), [
    '1px solid var(--color-line)',
    'var(--color-ink)',
    'var(--color-surface)',
  ]);
  assert.deepEqual(card.radii.sort(), ['0', 'var(--radius-md)']);
  assert.deepEqual(card.shadows, ['var(--shadow-float)']);
  assert.deepEqual(card.zIndexes, ['0']);
  assert.deepEqual(card.spacings, ['var(--space-2)']);
  const print = result.metrics.perFile['src/styles/responsive/print.css'];
  assert.deepEqual(print.fontSizes, ['9pt']);
  const totals = result.metrics.totals;
  assert.equal(totals.files, 5);
  assert.equal(totals.fontSizes, 2);
  assert.equal(totals.colors, 4);
  assert.equal(totals.radii, 3);
  assert.equal(totals.shadows, 1);
  assert.equal(totals.zIndexes, 1);
  assert.equal(totals.spacings, 2);
  assert.ok(totals.lines >= 49);
});

test('palette fixture: --palette-* outside the tokens layer is flagged', async () => {
  const result = await runCase('palette');
  const flagged = result.violations.map(
    (violation) => `${violation.kind}:${violation.property}=${violation.value}`,
  );
  assert.deepEqual(flagged.sort(), [
    'palette-definition:--palette-oops=auto',
    'palette-reference:color=var(--palette-blue-500)',
  ]);
  // The theme itself may map palette primitives onto semantic roles.
  assert.ok(
    !result.violations.some(
      (violation) => violation.file === 'src/styles/tokens.css',
    ),
  );
});

test('bypass fixture: custom properties and var() fallbacks are inspected', async () => {
  const result = await runCase('bypass');
  const flagged = result.violations
    .filter(
      (violation) => violation.file === 'src/styles/components/bypass.css',
    )
    .map(
      (violation) =>
        `${violation.kind}:${violation.property}=${violation.value}`,
    )
    .sort();
  assert.deepEqual(flagged, [
    'font-size:--card-font-size=14px',
    'radius:--card-radius=8px',
    'radius:border-radius=var(--card-radius, 8px)',
    'raw-color:--card-accent=#f00',
    'raw-color:--card-tint=color-mix(in srgb, #f00 50%, white)',
    'raw-color:--fallback-accent=var(--card-accent, #0f0)',
    'raw-color:background-image=linear-gradient(#f00, #00f)',
    'raw-color:color=var(--color-ink, #f00)',
    'shadow:--card-shadow=0 2px 4px',
    'z-index:--card-z=5',
  ]);
});

test('bypass fixture: module-local raw radius used by border-radius fails', async () => {
  const result = await runCase('bypass');
  assert.deepEqual(
    result.violations.filter(
      (violation) => violation.file === 'src/components/card.module.css',
    ),
    [
      {
        file: 'src/components/card.module.css',
        property: '--card-radius',
        value: '8px',
        kind: 'radius',
      },
    ],
  );
});

test('bypass fixture: radius token and module-local layout lengths pass', async () => {
  const result = await runCase('bypass');
  assert.deepEqual(
    result.violations.filter(
      (violation) => violation.file === 'src/components/radius-ok.module.css',
    ),
    [],
  );
  // The var-only gradient and token-based shorthands in bypass.css pass.
  assert.ok(
    !result.violations.some(
      (violation) =>
        violation.property === 'background-image' &&
        violation.value.includes('var(--color-primary)'),
    ),
  );
});

test('check-css.mjs --json prints a machine-readable report and passes', () => {
  const run = spawnSync(
    process.execPath,
    [path.join('scripts', 'check-css.mjs'), '--json'],
    { cwd: frontendRoot, encoding: 'utf8' },
  );
  assert.equal(run.status, 0, run.stderr);
  const report = JSON.parse(run.stdout);
  assert.equal(report.violations.length, 0);
  assert.equal(report.files, Object.keys(report.metrics.perFile).length);
  assert.ok(report.files > 0);
  for (const bucket of [
    'lines',
    'fontSizes',
    'colors',
    'radii',
    'shadows',
    'zIndexes',
    'spacings',
  ]) {
    assert.ok(bucket in report.metrics.totals, `missing total ${bucket}`);
  }
  const allowlist = JSON.parse(
    readFileSync(
      path.join(frontendRoot, 'scripts', 'css-ownership-allowlist.json'),
      'utf8',
    ),
  );
  const entries = Object.values(allowlist.entries).reduce(
    (total, properties) =>
      total +
      Object.values(properties).reduce((sum, values) => sum + values.length, 0),
    0,
  );
  assert.equal(report.allowlist.entries, entries);
  assert.equal(report.legacy.total, entries);
});
