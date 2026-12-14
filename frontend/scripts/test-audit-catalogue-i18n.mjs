import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  checkCatalogueTranslations,
  manifestPath,
} from './check-audit-catalogue-i18n.mjs';
import { parseSections, readSections, sha256 } from './i18n-sections.mjs';

const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
const exampleKey = 'auditFixtureText';
const example = {
  labels: {},
  groups: [],
  actions: [{ sentence_key: exampleKey, facts: { value: {} } }],
};

function auditHistory(values, { omitStatus } = {}) {
  const reviews = Object.fromEntries(
    Object.keys(values)
      .filter((language) => language !== omitStatus)
      .map((language) => [
        language,
        {
          status: 'ai',
          source_sha256: sha256(values[language === 'ja' ? 'en' : 'fr']),
        },
      ]),
  );
  return parseSections(
    new Map([
      [
        'src/i18n/sections/audit-history.ts',
        `export const auditHistory = ${JSON.stringify({ [exampleKey]: values })};`,
      ],
      [
        'src/i18n/status/audit-history.json',
        JSON.stringify({ [exampleKey]: reviews }),
      ],
    ]),
  );
}

const values = {
  fr: 'Mesure : {value}',
  en: 'Measurement: {value}',
  ja: '測定値：{value}',
};

test('catalogue translation guard accepts a complete section', () => {
  checkCatalogueTranslations(example, auditHistory(values));
  checkCatalogueTranslations(manifest, readSections());
});

test('catalogue guard rejects a missing JA sentence even with a matching sidecar', () => {
  const inventory = auditHistory({ fr: values.fr, en: values.en });
  assert.throws(
    () => checkCatalogueTranslations(example, inventory),
    /auditFixtureText\.ja: missing translation/,
  );
});

test('section parser rejects a missing review record', () => {
  assert.throws(
    () => auditHistory(values, { omitStatus: 'ja' }),
    /auditFixtureText: missing ja/,
  );
});

test('catalogue guard rejects consistent translations with the wrong placeholder', () => {
  const wrong = { fr: '{boxCode}', en: '{boxCode}', ja: '{boxCode}' };
  assert.throws(
    () => checkCatalogueTranslations(example, auditHistory(wrong)),
    /expected placeholders \[value\], got \[boxCode\]/,
  );
});
