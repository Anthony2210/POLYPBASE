import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { sha256, sourceLanguages } from './i18n-sections.mjs';

export const TRANSLATIONS_TAB_TITLE = 'Traductions i18n';
export const SECTIONS_TAB_TITLE = 'Sections';
export const TRANSLATIONS_HEADER = [
  'Section',
  'Keys',
  '🇫🇷',
  '🇬🇧',
  'Validation 🇬🇧',
  'Correction',
  '🇯🇵',
  'Validation 🇯🇵',
];
export const SECTIONS_HEADER = [
  'Section',
  'Description',
  'Statut de traduction 🇬🇧',
  'Statut de traduction 🇯🇵',
  'Remarques',
  'included',
  'start_row',
  'end_row',
];

export function readSheetSectionMetadata(directory) {
  return JSON.parse(
    readFileSync(resolve(directory, 'src/i18n/sheet-sections.json'), 'utf8'),
  );
}

function progress(start, end, validation, text) {
  if (end < start) return '=REPT("░",10)&" "&TEXT(0,"0%")';
  const tab = `'${TRANSLATIONS_TAB_TITLE}'!`;
  const fraction = `(COUNTIFS(${tab}${validation}${start}:${validation}${end},"Fait",${tab}${text}${start}:${text}${end},"<>")/${end - start + 1})`;
  const bars = `ROUND(${fraction}*10,0)`;
  return `=REPT("█",${bars})&REPT("░",10-${bars})&" "&TEXT(${fraction},"0%")`;
}

function validation(entry, language) {
  if (!entry.values[language]) return '';
  const record = entry.statuses[language];
  return record?.status === 'validated' &&
    record.source_sha256 === sha256(entry.values[sourceLanguages[language]])
    ? 'Fait'
    : 'À vérifier';
}

function remarksByName(previousRows) {
  const remarks = new Map();
  if (!previousRows.length) return remarks;
  const section = previousRows[0].indexOf('Section');
  const remarksColumn = previousRows[0].indexOf('Remarques');
  if (section < 0 || remarksColumn < 0)
    throw new Error('Sections tab must contain Section and Remarques headers');
  for (const row of previousRows.slice(1)) {
    const name = row[section];
    const remark = row[remarksColumn];
    if (!name || remark == null || remark === '') continue;
    if (remarks.has(name) && remarks.get(name) !== remark)
      throw new Error('Sections tab has conflicting Remarques for a section');
    remarks.set(name, remark);
  }
  return remarks;
}

/** Build both catalog grids; only the two progress columns contain formulas. */
export function buildCatalogTabs(inventory, metadata, previousRows = []) {
  const remarks = remarksByName(previousRows);
  const translations = [TRANSLATIONS_HEADER];
  const sections = [SECTIONS_HEADER];
  const names = new Set();
  for (const slug of [...inventory.sections.keys()].sort()) {
    const labels = metadata[slug];
    if (
      !Array.isArray(labels) ||
      labels.length !== 2 ||
      labels.some((label) => typeof label !== 'string' || !label.trim())
    )
      throw new Error(`Missing or invalid sheet section metadata for ${slug}`);
    const [name, description] = labels;
    if (names.has(name))
      throw new Error(`Duplicate sheet section name for ${slug}`);
    names.add(name);
    const { entries } = inventory.sections.get(slug);

    const start = translations.length + 1;
    for (const key of [...entries.keys()].sort()) {
      const entry = entries.get(key);
      translations.push([
        translations.length + 1 === start ? name : '',
        key,
        entry.values.fr,
        entry.values.en ?? '',
        validation(entry, 'en'),
        '',
        entry.values.ja ?? '',
        validation(entry, 'ja'),
      ]);
    }
    const end = translations.length;
    sections.push([
      name,
      description,
      progress(start, end, 'E', 'D'),
      progress(start, end, 'H', 'G'),
      remarks.get(name) ?? '',
      true,
      entries.size ? start : '',
      entries.size ? end : '',
    ]);
  }
  return { translations, sections };
}
