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
  const strings = new Map(
    manifest.actions.map(({ sentence_key, facts }) => [
      sentence_key,
      Object.keys(facts).sort(),
    ]),
  );
  for (const key of Object.values(manifest.labels)) strings.set(key, []);
  for (const { label_key } of manifest.groups) strings.set(label_key, []);
  for (const [key, expected] of strings) {
    const entry = section.entries.get(key);
    if (!entry) throw new Error(`audit-history: missing ${key}`);
    for (const language of ['fr', 'en', 'ja']) {
      const label = `${key}.${language}`;
      if (!entry.values[language]?.trim())
        throw new Error(`${label}: missing translation`);
      if (!entry.statuses[language])
        throw new Error(`${label}: missing status record`);
      const actual = placeholderNames(entry.values[language]);
      if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        throw new Error(
          `${label}: expected placeholders [${expected}], got [${actual}]`,
        );
      }
    }
  }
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
