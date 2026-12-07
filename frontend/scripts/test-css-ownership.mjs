import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  allowlistKeys,
  analyzeCssOwnership,
  buildAllowlist,
} from './css-ownership.mjs';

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
