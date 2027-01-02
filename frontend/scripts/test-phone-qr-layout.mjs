import { globalSelectorText } from './css-module-text.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (path) =>
  readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8');
const labelsCss = globalSelectorText(read('components/LabelsView.module.css'));
const labels = read('components/LabelsView.tsx');
const phoneMedia =
  '@media (max-width: 759px), (max-width: 900px) and (orientation: portrait)';

function mediaBlock(source, header) {
  const start = source.lastIndexOf(header);
  assert.notEqual(start, -1, `Missing ${header}`);
  const opening = source.indexOf('{', start);
  let depth = 1;
  let end = opening + 1;
  for (; depth && end < source.length; end += 1) {
    if (source[end] === '{') depth += 1;
    if (source[end] === '}') depth -= 1;
  }
  assert.equal(depth, 0);
  return source.slice(opening + 1, end - 1);
}

function rule(source, selector) {
  const rules = [
    ...source
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .matchAll(/([^{}]+)\{([^{}]*)\}/g),
  ];
  const match = rules.find((entry) => entry[1].trim() === selector);
  assert.ok(match, `Missing ${selector}`);
  return match[2];
}

const phoneLabels = mediaBlock(labelsCss, phoneMedia);

test('phone selection dock clears raised navigation and the safe area', () => {
  const clearance =
    'var(--phone-nav-clearance, calc(100px + env(safe-area-inset-bottom)))';
  const flat = (value) => value.replace(/\s+/g, '');
  assert.ok(
    flat(rule(phoneLabels, '.labels-page .label-selection-dock')).includes(
      flat(`bottom: calc(${clearance} + var(--space-3))`),
    ),
  );
  const page = rule(phoneLabels, '.labels-page');
  assert.ok(
    flat(page).includes(
      flat(`--label-selection-clearance: calc(150px + ${clearance})`),
    ),
  );
  assert.match(page, /padding-bottom:\s*var\(--label-selection-clearance\)/);
  assert.match(
    rule(phoneLabels, '.labels-page :is(.label-species-group, .label-box-row)'),
    /scroll-margin-block-end:\s*var\(--label-selection-clearance\)/,
  );
});

test('phone clear and print retain touch targets and allow translated labels to wrap', () => {
  assert.match(
    rule(phoneLabels, '.labels-page .label-selection-summary'),
    /white-space:\s*normal/,
  );

  const buttons = rule(
    phoneLabels,
    '.labels-page .label-selection-actions button',
  );
  assert.match(buttons, /min-height:\s*var\(--touch-target\)/);
  assert.match(buttons, /white-space:\s*normal/);
  assert.match(buttons, /overflow-wrap:\s*anywhere/);
  assert.doesNotMatch(
    phoneLabels,
    /(?:label-selection-clear|label-selection-print)[^{}]*\{[^}]*display:\s*none/,
  );
});

test('collapsed species rows retain their hidden attribute', () => {
  assert.match(
    labels,
    /className="label-species-rows"[^>]*hidden=\{!isExpanded\}/,
  );
});

test('clear and print preserve existing selection and preparation state contracts', () => {
  assert.doesNotMatch(labels, /selectedLabels\.length > 0 \? \(/);
  assert.match(labels, /<div className="label-selection-dock">/);
  assert.match(
    labels,
    /className="[^"]*\blabel-selection-clear\b[^"]*"[\s\S]*?onClick=\{onClearQrLabelSelection\}/,
  );
  assert.match(
    labels,
    /className="primary-button label-selection-print"[\s\S]*?disabled=\{isPreparing \|\| !selectedLabels\.length\}[\s\S]*?onClick=\{\(\) => void handlePrint\(\)\}/,
  );
  assert.match(
    labels,
    /if \(preparingRef\.current \|\| !selectedLabels\.length\) return/,
  );
  assert.match(
    labels,
    /const result = await printQrLabels\(selectedLabels, printSettings\)/,
  );
  assert.match(
    labels,
    /setPrintFailure\(\s*result\.status === 'failed'\s*\? \{ \.\.\.result, batch: selectedLabels\.length > 1 \}\s*: null,?\s*\)/,
  );
});
