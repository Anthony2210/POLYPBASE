import assert from 'node:assert/strict';
import test from 'node:test';

import {
  isCheckedFrontendFile,
  LEGACY_STATE_PATTERNS,
  parseAddedLinesFromDiff,
  scanSource,
} from './check-state-patterns.mjs';

test('parseAddedLinesFromDiff extracts exact added line numbers', () => {
  const diff = [
    'diff --git a/frontend/src/components/Demo.tsx b/frontend/src/components/Demo.tsx',
    '--- a/frontend/src/components/Demo.tsx',
    '+++ b/frontend/src/components/Demo.tsx',
    '@@ -10,0 +11,2 @@',
    '+<span className="loader-block" />',
    '+<div className="empty-state">Nothing</div>',
    '@@ -25,1 +27,1 @@',
    '-<p>old</p>',
    '+<section className="login-notice" />',
  ].join('\n');

  const added = parseAddedLinesFromDiff(diff);
  assert.deepEqual(
    [...added].sort((a, b) => a - b),
    [11, 12, 27],
  );
});

test('scanSource fails on added legacy patterns and only warns on unchanged lines', () => {
  const source = [
    'export function Demo() {',
    '  return (',
    '    <div>',
    '      <div className="empty-state">Existing legacy</div>',
    '      <span className="loader-block" />',
    '      <SkeletonRows count={4} />',
    '      <section className="login-notice" />',
    '      <div className="probe-series-status" />',
    '    </div>',
    '  );',
    '}',
  ].join('\n');

  const { errors, warnings } = scanSource(
    source,
    'frontend/src/components/Demo.tsx',
    new Set([5, 6, 7, 8]),
  );

  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].line, 4);
  assert.equal(warnings[0].id, 'legacy-empty-state-class');

  assert.equal(errors.length, 4);
  assert.deepEqual(
    errors.map((e) => e.id),
    [
      'legacy-loader-block',
      'legacy-skeleton-rows',
      'legacy-login-notice',
      'legacy-probe-error-div',
    ],
  );
});

test('scanSource accepts shared state components without false positives', () => {
  const source = [
    "import { EmptyState, InlineError, LoadingState, StaleDataBanner } from './states';",
    'export function Clean() {',
    '  return (',
    '    <>',
    '      <LoadingState isLoading label="Loading" shape="row" count={4} />',
    '      <EmptyState className="box-inventory-empty" title="Empty" />',
    '      <InlineError className="probe-series-status" title="Err" message="Msg" />',
    '      <StaleDataBanner updatedAt={new Date()} onRetry={() => {}} t={(k) => k} />',
    '    </>',
    '  );',
    '}',
  ].join('\n');

  const { errors, warnings } = scanSource(
    source,
    'frontend/src/components/Clean.tsx',
    new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]),
  );

  assert.equal(errors.length, 0);
  assert.equal(warnings.length, 0);
});

test('isCheckedFrontendFile excludes tests and shared state library files', () => {
  assert.equal(
    isCheckedFrontendFile('frontend/src/components/ZonesView.tsx'),
    true,
  );
  assert.equal(
    isCheckedFrontendFile('frontend/src/components/ZonesView.test.tsx'),
    false,
  );
  assert.equal(
    isCheckedFrontendFile('frontend/src/components/states/LoadingBlock.tsx'),
    false,
  );
  assert.equal(
    isCheckedFrontendFile('frontend/src/components/PageLoader.tsx'),
    false,
  );
  assert.ok(LEGACY_STATE_PATTERNS.length >= 8);
});
