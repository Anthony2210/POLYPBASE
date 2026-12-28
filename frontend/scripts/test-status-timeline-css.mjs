import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const css = (path) =>
  readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8');

test('a status timeline tooltip stacks above a dialog backdrop', () => {
  const token = /\.tooltip\s*\{[^}]*z-index:\s*var\((--[\w-]+)\)/.exec(
    css('components/StatusTimeline.module.css'),
  )?.[1];
  assert.ok(token, 'the tooltip names its stacking token');
  const tooltip = Number(
    new RegExp(`${token}:\\s*(\\d+)`).exec(css('styles/tokens.css'))?.[1],
  );
  const backdrop = Number(
    /\.modal-backdrop\s*\{[^}]*z-index:\s*(\d+)/.exec(
      css('styles/components/modals.css'),
    )?.[1],
  );
  assert.ok(backdrop > 0);
  assert.ok(tooltip > backdrop, `${tooltip} must exceed ${backdrop}`);
});
