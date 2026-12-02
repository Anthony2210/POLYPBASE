import assert from 'node:assert/strict';
import test from 'node:test';
import { loadI18n } from './i18n-runtime-test-helper.mjs';

const { fr, en } = loadI18n().translations;

test('legacy CSV permission copy stays available for separate review', () => {
  assert.match(fr.csvErrorPermission, /^Accès refusé\./);
  assert.match(en.csvErrorPermission, /^Access denied\./);
});
