import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { placeholderNames, readSections } from './i18n-sections.mjs';

export const manifestPath = new URL(
  '../../backend/apps/audit/action_catalogue.json',
  import.meta.url,
);

export function checkCatalogueTranslations(manifest, inventory) {
  const section = inventory.sections.get('audit-history');
  if (!section) throw new Error('Missing audit-history section');

  function checkString(
    key,
    expected,
    { headline = false, entries = section.entries } = {},
  ) {
    const entry = entries.get(key);
    if (!entry) {
      const source =
        entries === section.entries ? 'audit-history' : 'catalogue';
      throw new Error(`${source}: missing ${key}`);
    }
    for (const language of ['fr', 'en', 'ja']) {
      const label = `${key}.${language}`;
      const value = entry.values[language]?.trim();
      if (!value) throw new Error(`${label}: missing translation`);
      if (!entry.statuses[language])
        throw new Error(`${label}: missing status record`);
      if (headline && /[.。．｡]$/u.test(value))
        throw new Error(`${label}: headline must not end with a period`);
      const actual = placeholderNames(value);
      if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        throw new Error(
          `${label}: expected placeholders [${expected}], got [${actual}]`,
        );
      }
    }
  }

  const headline = { headline: true };
  for (const {
    sentence_key,
    facts,
    sentence_facts = Object.keys(facts),
    fallback_sentence_key,
    sentence_variants = {},
  } of manifest.actions) {
    for (const spec of Object.values(facts)) {
      if (spec.type === 'link')
        checkString(spec.label_key, [], { entries: inventory.entries });
    }
    const expected = [...sentence_facts].sort();
    checkString(sentence_key, expected, headline);
    if (fallback_sentence_key !== undefined) {
      const required = expected.filter((name) => facts[name].required === true);
      checkString(fallback_sentence_key, required, headline);
    }
    for (const variant of Object.values(sentence_variants)) {
      if (typeof variant === 'string') {
        checkString(variant, expected, headline);
      } else {
        checkString(
          variant.sentence_key,
          [...variant.sentence_facts].sort(),
          headline,
        );
      }
    }
  }
  for (const key of Object.values(manifest.labels)) checkString(key, []);
  for (const { label_key } of manifest.groups) checkString(label_key, []);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    checkCatalogueTranslations(
      JSON.parse(readFileSync(manifestPath, 'utf8')),
      readSections(),
    );
    console.log('Audit catalogue FR/EN/JA sentences and review records match.');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
