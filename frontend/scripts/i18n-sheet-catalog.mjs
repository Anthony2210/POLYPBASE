import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { sha256, sourceLanguages } from './i18n-sections.mjs';
import {
  baseline,
  DONE,
  languages,
  PENDING,
  readReviewNote,
  REJECTED,
  REMARK_COLUMN,
  RETIRED_SECTION,
  reviewStatus,
  writeReviewNote,
} from './i18n-sheet-review.mjs';

const journeyOrder = JSON.parse(
  readFileSync(
    new URL('../src/i18n/sheet-section-order.json', import.meta.url),
    'utf8',
  ),
);

export const TRANSLATIONS_TAB_TITLE = 'Traductions i18n';
export const SECTIONS_TAB_TITLE = 'Sections';
export const TRANSLATIONS_HEADER = [
  'Section',
  'Keys',
  '🇫🇷',
  'Validation 🇫🇷',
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
// The product owner keeps a full copy of the pre-sync reference under one of
// these titles. Migration refuses to run when neither is present.
export const ARCHIVE_TITLES = [
  `${TRANSLATIONS_TAB_TITLE} (archive 2026-11, avant bot)`,
  `${TRANSLATIONS_TAB_TITLE} (archive 2026-11)`,
];

export function readSheetSectionMetadata(directory) {
  return JSON.parse(
    readFileSync(resolve(directory, 'src/i18n/sheet-sections.json'), 'utf8'),
  );
}

function progress(start, end, validation, text, sep) {
  if (end < start) return `=REPT("░"${sep}10)&" "&TEXT(0${sep}"0%")`;
  const tab = `'${TRANSLATIONS_TAB_TITLE}'!`;
  const fraction = `(COUNTIFS(${tab}${validation}${start}:${validation}${end}${sep}"Fait"${sep}${tab}${text}${start}:${text}${end}${sep}"<>")/${end - start + 1})`;
  const bars = `ROUND(${fraction}*10${sep}0)`;
  return `=REPT("█"${sep}${bars})&REPT("░"${sep}10-${bars})&" "&TEXT(${fraction}${sep}"0%")`;
}

export function formulaSeparator(locale) {
  const decimal = new Intl.NumberFormat(locale.replaceAll('_', '-'))
    .formatToParts(1.1)
    .find(({ type }) => type === 'decimal')?.value;
  return decimal === ',' ? ';' : ',';
}

export function mainRows(values, { importOnly = false } = {}) {
  const rows = Array.isArray(values) ? values : values?.values;
  if (!Array.isArray(rows))
    throw new Error('Expected an array of translation rows');
  const legacy = TRANSLATIONS_HEADER.filter((_, i) => i !== 3);
  if (
    !importOnly &&
    rows[0]?.length === legacy.length &&
    legacy.every((name, i) => rows[0][i] === name)
  )
    return [TRANSLATIONS_HEADER, ...rows.slice(1).map(insertFrenchStatus)];
  if (
    rows.length &&
    (rows[0].length !== TRANSLATIONS_HEADER.length ||
      !TRANSLATIONS_HEADER.every(
        (header, i) =>
          (importOnly && i === REMARK_COLUMN) || rows[0][i] === header,
      ))
  )
    throw new Error('Unexpected translations tab header');
  return rows;
}

const insertFrenchStatus = (row) => [...row.slice(0, 3), '', ...row.slice(3)];

export function snapshotByKey(rows, notes) {
  const normalized = mainRows(rows);
  const byKey = new Map();
  const retired = [];
  let isRetired = false;
  let section = '';
  for (const [i, row] of normalized.entries()) {
    if (!i) continue;
    if (row[0]) {
      isRetired = row[0] === RETIRED_SECTION;
      section = row[0];
    }
    if (!row[1]) {
      if (row.slice(2).some((cell) => cell !== '') || notes[i]?.some(Boolean))
        throw new Error(`Translation row ${i + 1} has work without a key`);
      continue;
    }
    const prior = {
      row,
      section,
      notes:
        normalized === rows || !notes[i]
          ? notes[i]
          : insertFrenchStatus(notes[i]),
    };
    if (isRetired) {
      retired.push(prior);
      continue;
    }
    if (byKey.has(row[1]))
      throw new Error(
        'Translations tab contains duplicate keys; resolve before syncing',
      );
    byKey.set(row[1], prior);
  }
  return { byKey, retired };
}

function archiveKeyOrder(rows) {
  const positions = new Map();
  for (const [, key] of rows.slice(1)) {
    if (key && !positions.has(key)) positions.set(key, positions.size);
  }
  return positions;
}

const legacyHeader = [
  'section',
  'key',
  'language',
  'reason',
  'FR source',
  'current text',
  'reviewer role',
  'Validation',
  'Correction',
  'Remarks',
];

function legacyReviews(rows) {
  if (!rows.length) return new Map();
  const index = legacyHeader.map((name) => rows[0].indexOf(name));
  if (index.includes(-1))
    throw new Error(
      'Unexpected legacy review tab header; resolve before removing it',
    );
  const result = new Map();
  for (const row of rows.slice(1)) {
    const [, key, language, , fr, text, , rawStatus, correction, remark] =
      index.map((i) => row[i]);
    if (!key || !languages.some(([lang]) => lang === language)) continue;
    const id = `${key} ${language}`;
    if (result.has(id))
      throw new Error('Duplicate legacy review row; resolve before syncing');
    result.set(id, {
      key,
      language,
      fr,
      text,
      status: reviewStatus(rawStatus),
      correction,
      remark,
    });
  }
  return result;
}

const hasLegacyReview = (review) =>
  Boolean(
    review.status === DONE ||
      review.status === REJECTED ||
      (review.correction ?? '') !== '' ||
      (review.remark ?? '') !== '',
  );
const targetHash = (value) =>
  typeof value === 'string' ? sha256(value) : null;

function pendingReview(old, key, language, column, current) {
  if (!old) return null;
  const text = old.row[column] ?? '';
  const status = reviewStatus(old.row[column + 1]);
  const previous = readReviewNote(old.notes?.[column], key, language);
  if (!previous && text === '' && !status) return null;
  const changedText = targetHash(text) !== (previous?.target ?? current.target);
  if (
    !changedText &&
    (previous
      ? previous.status === status
      : !status || current.status === status)
  )
    return null;
  if (
    !changedText &&
    status === current.status &&
    targetHash(text) === current.target
  )
    return null;
  const sourceColumn = sourceLanguages[language] === 'fr' ? 2 : 4;
  const oldSource = previous?.source ?? targetHash(old.row[sourceColumn] ?? '');
  return {
    text,
    status,
    stale:
      oldSource !== current.source ||
      (previous !== null &&
        previous.target !== current.target &&
        targetHash(text) !== current.target),
    edited: changedText,
  };
}

function mergeReview(review, legacy, entry, language, previous, current) {
  if (!legacy || !hasLegacyReview(legacy)) return review;
  if (
    legacy.status !== DONE &&
    legacy.status !== REJECTED &&
    (legacy.correction ?? '') === ''
  )
    return review;
  const text =
    legacy.correction === '' || legacy.correction == null
      ? (legacy.text ?? '')
      : legacy.correction;
  const status = legacy.status || PENDING;
  if (
    review &&
    ((review.edited && review.text !== text) ||
      (review.status !== status && review.status !== PENDING))
  )
    throw new Error(
      'Main and legacy reviews disagree; reconcile them before removing the legacy tabs',
    );
  const stale =
    legacy.fr !== entry.values.fr ||
    (language === 'ja' && targetHash(previous?.row[4]) !== current.source) ||
    legacy.text !== entry.values[language];
  return { text, status, stale: stale || Boolean(review?.stale) };
}

function appendRemark(current, language, oldRemark) {
  if (oldRemark == null || oldRemark === '' || oldRemark === current)
    return current;
  if (current === '') return oldRemark;
  return `${current}\n[${language.toUpperCase()}] ${oldRemark}`;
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
export function buildCatalogTabs(
  inventory,
  metadata,
  {
    previousTranslations = [],
    previousSections = [],
    archiveRows = [],
    locale = 'en_US',
    legacyRows = [],
    legacyBackupRows = [],
    reviewNotes = [],
    order = journeyOrder,
  } = {},
) {
  const remarks = remarksByName(previousSections);
  const { byKey: previous, retired } = snapshotByKey(
    previousTranslations,
    reviewNotes,
  );
  const legacy = legacyReviews(legacyRows);
  for (const [id, review] of legacyReviews(legacyBackupRows)) {
    if (!legacy.has(id)) legacy.set(id, review);
  }
  for (const review of legacy.values()) {
    if (
      hasLegacyReview(review) &&
      !inventory.entries.get(review.key)?.statuses[review.language]
    )
      throw new Error(
        'A legacy review has no matching repository translation; resolve it before removing the legacy tabs',
      );
  }
  for (const [key, prior] of previous) {
    if (inventory.entries.has(key)) continue;
    if (
      (prior.row[REMARK_COLUMN] ?? '') !== '' ||
      languages.some(([language, column]) => {
        const note = readReviewNote(prior.notes?.[column], key, language);
        if (!note)
          return (
            language !== 'ja' ||
            (prior.row[column] ?? '') !== '' ||
            (prior.row[column + 1] ?? '') !== ''
          );
        return (
          note.target !== targetHash(prior.row[column] ?? '') ||
          note.status !== (prior.row[column + 1] ?? '')
        );
      })
    )
      retired.push(prior);
  }
  const archiveOrder = archiveKeyOrder(archiveRows);
  const translations = [TRANSLATIONS_HEADER];
  const notes = [[]];
  const sections = [SECTIONS_HEADER];
  const merges = [];
  const sourceChanges = [];
  const pending = new Map();
  const names = new Set();
  const unknownSections = [...inventory.sections.keys()]
    .filter((slug) => !order.includes(slug))
    .sort();
  const separator = formulaSeparator(locale);
  for (const slug of [...new Set(order)]
    .filter((slug) => inventory.sections.has(slug))
    .concat(unknownSections)) {
    const labels = metadata[slug];
    if (
      !Array.isArray(labels) ||
      ![2, 4].includes(labels.length) ||
      labels.some((label) => typeof label !== 'string' || !label.trim())
    )
      throw new Error(`Missing or invalid sheet section metadata for ${slug}`);
    const [name, description] = labels;
    if (name === RETIRED_SECTION || names.has(name))
      throw new Error(`Duplicate sheet section name for ${slug}`);
    names.add(name);
    const { entries } = inventory.sections.get(slug);

    const start = translations.length + 1;
    for (const key of [...entries.keys()]
      .sort()
      .sort(
        (a, b) =>
          (archiveOrder.get(a) ?? archiveOrder.size) -
          (archiveOrder.get(b) ?? archiveOrder.size),
      )) {
      const entry = entries.get(key);
      const old = previous.get(key);
      const row = [
        translations.length + 1 === start ? name : '',
        key,
        '',
        '',
        '',
        '',
        old?.row[REMARK_COLUMN] ?? '',
        '',
        '',
      ];
      const rowNotes = Array.from(
        { length: TRANSLATIONS_HEADER.length },
        (_, column) => old?.notes?.[column] ?? '',
      );
      for (const [language, column] of languages) {
        const current = baseline(entry, language);
        const oldLegacy = legacy.get(`${key} ${language}`);
        const mainReview = pendingReview(old, key, language, column, current);
        const review = mergeReview(
          mainReview,
          oldLegacy,
          entry,
          language,
          old,
          current,
        );
        row[column] = review?.text ?? entry.values[language] ?? '';
        const frenchBefore = readReviewNote(old?.notes?.[2], key, 'fr');
        const frenchChanged =
          frenchBefore && frenchBefore.target !== targetHash(entry.values.fr);
        const stale =
          review && (review.stale || (language !== 'fr' && frenchChanged));
        row[column + 1] = review
          ? stale
            ? PENDING
            : review.status || PENDING
          : current.status;
        if (stale) sourceChanges.push({ key, language });
        if (review) {
          if (!entry.statuses[language])
            throw new Error(`No matching translation for ${key} (${language})`);
          const original = readReviewNote(old?.notes?.[column], key, language);
          pending.set(`${key} ${language}`, {
            text: row[column],
            status: review.status,
            verified:
              !stale &&
              mainReview?.status === DONE &&
              mainReview.text === review.text &&
              original?.source === current.source &&
              original.target === current.target,
          });
        }
        row[REMARK_COLUMN] = appendRemark(
          row[REMARK_COLUMN],
          language,
          oldLegacy?.remark,
        );
        if (entry.statuses[language])
          rowNotes[column] = writeReviewNote(key, language, current);
      }
      translations.push(row);
      notes.push(rowNotes);
    }
    const end = translations.length;
    if (end > start) merges.push([start, end]);
    sections.push([
      name,
      description,
      progress(start, end, 'F', 'E', separator),
      progress(start, end, 'I', 'H', separator),
      remarks.get(name) ?? '',
      true,
      entries.size ? start : '',
      entries.size ? end : '',
    ]);
  }
  if (retired.length) {
    const start = translations.length + 1;
    for (const [i, prior] of retired.entries()) {
      const row = Array.from(
        { length: TRANSLATIONS_HEADER.length },
        (_, column) => prior.row[column] ?? '',
      );
      row[0] = i === 0 ? RETIRED_SECTION : '';
      translations.push(row);
      notes.push(prior.notes ?? []);
    }
    if (translations.length > start) merges.push([start, translations.length]);
  }
  return {
    translations,
    sections,
    merges,
    reviewNotes: notes,
    unknownSections,
    sourceChanges,
    pending,
  };
}
