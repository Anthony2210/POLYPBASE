import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

// Direct unit tests for the probe reading status helpers in utils/dateFormat.ts.

function load(path) {
  const { outputText } = ts.transpileModule(
    readFileSync(new URL(path, import.meta.url), 'utf8'),
    {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
      },
    },
  );
  const exports = {};
  vm.runInNewContext(outputText, {
    exports,
    Intl,
    Date,
    require: () => ({}),
  });
  return exports;
}

const dateFormat = load('../src/utils/dateFormat.ts');
const now = Date.UTC(2026, 9, 29, 12, 38);

test('elapsed time uses completed minutes, hours and days, never the fallback threshold', () => {
  for (const [minutes, count, unit] of [
    [0, 0, 'minute'],
    [59, 59, 'minute'],
    [60, 1, 'hour'],
    [540, 9, 'hour'],
    [1439, 23, 'hour'],
    [1440, 1, 'day'],
    [3000, 2, 'day'],
  ]) {
    const result = dateFormat.getProbeElapsedTime(
      new Date(now - minutes * 60000).toISOString(),
      now,
    );
    assert.equal(result.count, count);
    assert.equal(result.unit, unit);
  }
  for (const value of [null, undefined, '', 'invalid'])
    assert.equal(dateFormat.getProbeElapsedTime(value, now), null);
  assert.equal(
    dateFormat.getProbeElapsedTime(new Date(now + 60000).toISOString(), now)
      .count,
    0,
  );
});

test('reading dates display full weekday and month without the year in both UI languages', () => {
  const date = new Date(2026, 9, 29, 3, 38).toISOString();
  assert.match(
    dateFormat.formatProbeReadingTime(date, 'fr-FR'),
    /jeudi 29 octobre, à 03:38/,
  );
  assert.match(
    dateFormat.formatProbeReadingTime(date, 'en-GB'),
    /Thursday 29 October.*03:38/,
  );
  assert.doesNotMatch(dateFormat.formatProbeReadingTime(date, 'fr-FR'), /2026/);
});
