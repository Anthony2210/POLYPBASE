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

function auditHistoryEntries(entries, { omitStatus } = {}) {
  const reviews = Object.fromEntries(
    Object.entries(entries).map(([key, values]) => [
      key,
      Object.fromEntries(
        Object.keys(values)
          .filter((language) => `${key}.${language}` !== omitStatus)
          .map((language) => [
            language,
            {
              status: 'ai',
              source_sha256: sha256(values[language === 'ja' ? 'en' : 'fr']),
            },
          ]),
      ),
    ]),
  );
  return parseSections(
    new Map([
      [
        'src/i18n/sections/audit-history.ts',
        `export const auditHistory = ${JSON.stringify(entries)};`,
      ],
      ['src/i18n/status/audit-history.json', JSON.stringify(reviews)],
    ]),
  );
}

function auditHistory(values) {
  return auditHistoryEntries({ [exampleKey]: values });
}

const values = {
  fr: 'Mesure : {value}',
  en: 'Measurement: {value}',
  ja: '測定値：{value}',
};

test('catalogue translation guard accepts a complete section', () => {
  checkCatalogueTranslations(example, auditHistory(values));
});

test('catalogue translation guard checks the repository inventory', () => {
  checkCatalogueTranslations(manifest, readSections());
});

test('catalogue guard requires a translated link label outside the headline', () => {
  const withLink = structuredClone(example);
  withLink.actions[0].sentence_facts = ['value'];
  withLink.actions[0].facts.proof = {
    type: 'link',
    label_key: 'dnaFixtureLabel',
  };
  assert.throws(
    () => checkCatalogueTranslations(withLink, auditHistory(values)),
    /catalogue: missing dnaFixtureLabel/,
  );
  const inventory = auditHistoryEntries({
    [exampleKey]: values,
    dnaFixtureLabel: { fr: 'Preuve', en: 'Evidence', ja: '根拠資料' },
  });
  checkCatalogueTranslations(withLink, inventory);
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
    () =>
      auditHistoryEntries(
        { [exampleKey]: values },
        { omitStatus: `${exampleKey}.ja` },
      ),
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

const fallbackKey = 'auditFixtureFallbackText';
const variantKey = 'auditFixtureMovementText';
const movement = {
  ...example,
  actions: [
    {
      sentence_key: exampleKey,
      facts: {
        boxCode: { type: 'box_code', required: true },
        location: { type: 'location', required: false },
        count: { type: 'count', required: true },
      },
      sentence_facts: ['location', 'boxCode'],
      fallback_sentence_key: fallbackKey,
      sentence_variants: { move: variantKey },
    },
  ],
};
const movementEntries = {
  [exampleKey]: {
    fr: '{boxCode} à {location}',
    en: '{boxCode} at {location}',
    ja: '{location}の{boxCode}',
  },
  [fallbackKey]: {
    fr: 'Boîte {boxCode}',
    en: 'Box {boxCode}',
    ja: 'ボックス{boxCode}',
  },
  [variantKey]: {
    fr: '{boxCode} déplacée vers {location}',
    en: '{boxCode} moved to {location}',
    ja: '{boxCode}を{location}に移動',
  },
};

test('catalogue guard accepts projected primary, fallback and variant headlines', () => {
  checkCatalogueTranslations(movement, auditHistoryEntries(movementEntries));
});

test('catalogue guard checks an object variant against its own sentence facts', () => {
  const nameKey = 'auditFixtureNameChangedText';
  const withNameVariant = {
    ...example,
    actions: [
      {
        ...example.actions[0],
        sentence_variants: {
          name_changed: {
            sentence_key: nameKey,
            sentence_facts: ['before', 'after'],
          },
        },
      },
    ],
  };
  const entries = {
    [exampleKey]: values,
    [nameKey]: {
      fr: 'Nom changé : {before} → {after}',
      en: 'Name changed: {before} → {after}',
      ja: '学名を変更：{before} → {after}',
    },
  };
  checkCatalogueTranslations(withNameVariant, auditHistoryEntries(entries));
  entries[nameKey] = {
    fr: 'Nom changé : {before}',
    en: 'Name changed: {before}',
    ja: '学名を変更：{before}',
  };
  assert.throws(
    () =>
      checkCatalogueTranslations(withNameVariant, auditHistoryEntries(entries)),
    /auditFixtureNameChangedText\.fr: expected placeholders \[after,before\], got \[before\]/,
  );
});

test('catalogue guard accepts an empty sentence_facts array for a fact-free headline', () => {
  const action = { ...example.actions[0], sentence_facts: [] };
  const inventory = auditHistory({
    fr: 'Mesure',
    en: 'Measurement',
    ja: '測定',
  });
  checkCatalogueTranslations({ ...example, actions: [action] }, inventory);
});

for (const [kind, key, wrong, placeholders] of [
  [
    'fallback',
    fallbackKey,
    '{boxCode} {location}',
    /expected placeholders \[boxCode\], got \[boxCode,location\]/,
  ],
  [
    'variant',
    variantKey,
    '{boxCode}',
    /expected placeholders \[boxCode,location\], got \[boxCode\]/,
  ],
]) {
  test(`catalogue guard rejects a missing ${kind} key`, () => {
    const entries = { ...movementEntries };
    delete entries[key];
    assert.throws(
      () => checkCatalogueTranslations(movement, auditHistoryEntries(entries)),
      new RegExp(`audit-history: missing ${key}`),
    );
  });

  test(`catalogue guard rejects wrong ${kind} placeholders even when all locales agree`, () => {
    const entries = {
      ...movementEntries,
      [key]: { fr: wrong, en: wrong, ja: wrong },
    };
    assert.throws(
      () => checkCatalogueTranslations(movement, auditHistoryEntries(entries)),
      { message: new RegExp(`^${key}\\.fr: ${placeholders.source}$`) },
    );
  });

  test(`catalogue guard rejects a missing JA ${kind} translation`, () => {
    const { fr, en } = movementEntries[key];
    const entries = { ...movementEntries, [key]: { fr, en } };
    assert.throws(
      () => checkCatalogueTranslations(movement, auditHistoryEntries(entries)),
      new RegExp(`${key}\\.ja: missing translation`),
    );
  });

  test(`section parser rejects a missing JA ${kind} review record`, () => {
    assert.throws(
      () => auditHistoryEntries(movementEntries, { omitStatus: `${key}.ja` }),
      new RegExp(`${key}: missing ja`),
    );
  });
}

test('catalogue guard rejects a numeric detail placeholder in the primary headline', () => {
  const { fr, en, ja } = movementEntries[exampleKey];
  const entries = {
    ...movementEntries,
    [exampleKey]: {
      fr: `${fr} {count}`,
      en: `${en} {count}`,
      ja: `${ja} {count}`,
    },
  };
  assert.throws(
    () => checkCatalogueTranslations(movement, auditHistoryEntries(entries)),
    /expected placeholders \[boxCode,location\], got \[boxCode,count,location\]/,
  );
});

for (const [key, language, period] of [
  [exampleKey, 'fr', '.'],
  [fallbackKey, 'en', '.'],
  [variantKey, 'ja', '。'],
]) {
  test(`catalogue guard rejects a final period in ${key}.${language}`, () => {
    const translations = movementEntries[key];
    const entries = {
      ...movementEntries,
      [key]: {
        ...translations,
        [language]: `${translations[language]}${period} `,
      },
    };
    assert.throws(
      () => checkCatalogueTranslations(movement, auditHistoryEntries(entries)),
      new RegExp(`${key}\\.${language}: headline must not end with a period`),
    );
  });
}
