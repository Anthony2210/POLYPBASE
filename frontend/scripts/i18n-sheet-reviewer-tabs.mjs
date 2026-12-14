import { readFileSync } from 'node:fs';
import { posix } from 'node:path';
import { lengthLimit } from './check-i18n-copy.mjs';
import { sha256, sourceLanguages } from './i18n-sections.mjs';
import { collectUsage, readUsageSources } from './i18n-usage.mjs';
import {
  ARCHIVE_TITLES,
  buildCatalogTabs,
  formulaSeparator,
  snapshotByKey,
  TRANSLATIONS_HEADER,
} from './i18n-sheet-catalog.mjs';
import {
  baseline,
  DONE,
  languages,
  PENDING,
  REJECTED,
  readReviewNote,
  REMARK_COLUMN,
  RETIRED_SECTION,
  reviewKey,
  writeReviewNote,
} from './i18n-sheet-review.mjs';

export const REMOVE = 'À supprimer';
export const REFERENCE_MARKER = 'polypbase:i18n-reviewer-tabs:v1';
export const REVIEWER_HEADER_ROW = 2;
const priorities = ['daily', 'administration', 'rare'];
const screens = JSON.parse(
  readFileSync(
    new URL('../src/i18n/sheet-screens.json', import.meta.url),
    'utf8',
  ),
);

export const reviewerTabs = Object.fromEntries(
  languages.map(([language]) => {
    const french = language === 'fr';
    const header = french
      ? [
          'OK',
          'Où dans l’application',
          'Texte à modifier',
          'Longueur / max',
          'Note',
        ]
      : [
          'OK',
          'Where in the app',
          'Source text',
          'Text to edit',
          'Length / max',
          'Note',
        ];
    return [
      language,
      {
        title: { fr: '🇫🇷 À relire', en: '🇬🇧 To review', ja: '🇯🇵 To review' }[
          language
        ],
        header,
        text: header.length - 3,
        length: header.length - 2,
        note: header.length - 1,
        approved: french ? 'OK' : true,
        instructions: french
          ? 'Modifiez le texte, puis choisissez OK pour le valider ou À supprimer pour proposer son retrait. Gardez les variables {…}. Les notes restent ici.'
          : 'Edit the translation, then tick OK after checking it against the source. Keep {…} placeholders. Notes stay here.',
        left: french ? 'Restant' : 'Left',
      },
    ];
  }),
);

export const reviewerTitles = Object.values(reviewerTabs).map(
  ({ title }) => title,
);
export const columnName = (column) => 'ABCDEF'[column];

export function readReviewerRows(
  snapshot,
  language,
  { importOnly = false } = {},
) {
  const { header, text, note, approved } = reviewerTabs[language];
  const rows = snapshot?.values;
  const headerColumns = importOnly ? [0, 1, text] : header.keys();
  if (
    !rows ||
    [...headerColumns].some((i) => rows[REVIEWER_HEADER_ROW]?.[i] !== header[i])
  )
    throw new Error(`Unexpected reviewer tab header (${language})`);
  const reviews = new Map();
  for (const [i, row] of rows.entries()) {
    if (i <= REVIEWER_HEADER_ROW) continue;
    const rawNote = snapshot.reviewNotes?.[i]?.[1];
    const decision = row[0] ?? '';
    const value = row[text] ?? '';
    const remark = importOnly ? '' : (row[note] ?? '');
    if (!rawNote && decision === '' && value === '' && remark === '') continue;
    const key = reviewKey(rawNote);
    const previous = readReviewNote(rawNote, key, language);
    if (typeof key !== 'string' || !key || !previous || reviews.has(key))
      throw new Error(
        'Missing, invalid or duplicate reviewer baseline in row ' +
          (i + 1) +
          ' (' +
          language +
          ')',
      );
    if (
      ![approved, '', ...(language === 'fr' ? [REMOVE] : [false])].includes(
        decision,
      )
    )
      throw new Error(
        `Invalid reviewer decision in row ${i + 1} (${language})`,
      );
    reviews.set(key, {
      value,
      remark,
      previous,
      rawNote,
      decision,
      approved: decision === approved,
    });
  }
  return reviews;
}

export const usageByKey = (directory, inventory) =>
  collectUsage(readUsageSources(directory), new Set(inventory.entries.keys()))
    .references;

function screenLabels(references, language, fallback) {
  const column = language === 'fr' ? 1 : 0;
  const labels = (references ?? []).map((reference) => {
    const component = posix
      .basename(reference.split(':')[0])
      .replace(/\.[^.]+$/, '');
    return Object.hasOwn(screens, component)
      ? screens[component][column]
      : fallback;
  });
  return [...new Set(labels)].sort().join(' / ') || fallback;
}

function referenceRows(inventory, catalog) {
  const active = new Map();
  for (const [i, row] of catalog.translations.entries()) {
    if (row[0] === RETIRED_SECTION) break;
    if (i) active.set(row[1], i);
  }
  const sectionOrder = new Map();
  for (const [key] of active) {
    const slug = posix.basename(inventory.entries.get(key).path, '.ts');
    if (!sectionOrder.has(slug)) sectionOrder.set(slug, sectionOrder.size);
  }
  return { active, sectionOrder };
}

function archiveReviewerRows(catalog, previous, reviews, inventory) {
  const retired = catalog.translations.findIndex(
    ([section]) => section === RETIRED_SECTION,
  );
  const start = retired < 0 ? catalog.translations.length : retired;
  const indices = new Map(
    catalog.translations.slice(start).map((row, i) => [row[1], start + i]),
  );
  for (const [language, column] of languages) {
    for (const [key, review] of reviews[language]) {
      if (inventory.entries.get(key)?.statuses[language]) continue;
      const prior = previous.byKey.get(key);
      if (!prior || inventory.entries.has(key))
        throw new Error(
          'Reviewer row has no matching reference translation (' +
            language +
            ')',
        );
      if (!indices.has(key)) {
        const row = [...prior.row];
        row[0] = indices.size ? '' : RETIRED_SECTION;
        indices.set(key, catalog.translations.length);
        catalog.translations.push(row);
        catalog.reviewNotes.push([...prior.notes]);
      }
      const i = indices.get(key);
      catalog.translations[i][column] = review.value;
      catalog.translations[i][column + 1] = review.approved
        ? DONE
        : review.decision === REMOVE
          ? REMOVE
          : PENDING;
      catalog.reviewNotes[i][column] = review.rawNote;
      catalog.reviewNotes[i][column + 1] = String(review.remark);
    }
  }
  if (retired >= 0)
    catalog.merges = catalog.merges.filter(([from]) => from !== start + 1);
  if (catalog.translations.length > start + 1)
    catalog.merges.push([start + 1, catalog.translations.length]);
}

function createLayout(language, entries, separator) {
  const spec = reviewerTabs[language];
  const values = [[spec.instructions], [spec.left], spec.header];
  const reviewNotes = [[], [], []];
  const data = [];
  const blocks = [];
  const formulas = [];
  const groups = [];
  let previousGroup;
  for (const entry of entries) {
    const group = [entry.slug, entry.screen].join(':');
    if (group !== previousGroup) {
      groups.push(values.length);
      blocks.push([values.length + 1, values.length + 1]);
      values.push(['', entry.screen]);
      reviewNotes.push([]);
      previousGroup = group;
    }
    const index = values.length;
    const target = columnName(spec.text) + (index + 1);
    values.push([
      entry.decision,
      entry.screen,
      ...(language === 'fr' ? [] : [entry.source]),
      entry.value,
      `=LEN(${target})&" / ${entry.max}"`,
      entry.remark,
    ]);
    const notes = [];
    notes[1] = entry.note;
    reviewNotes.push(notes);
    data.push({ index, max: entry.max });
    blocks.at(-1)[1]++;
    formulas.push([index, spec.length]);
  }
  const approved = language === 'fr' ? ['"OK"', `"${REMOVE}"`] : ['TRUE'];
  values[1][1] =
    '=ROWS(A4:A' +
    Math.max(4, values.length) +
    ')-' +
    (groups.length + (entries.length ? 0 : 1)) +
    approved
      .map(
        (decision) =>
          '-COUNTIF(A4:A' +
          Math.max(4, values.length) +
          separator +
          decision +
          ')',
      )
      .join('');
  formulas.push([1, 1]);
  return {
    ...spec,
    language,
    values,
    reviewNotes,
    data,
    groups,
    formulas,
    blocks,
  };
}

/** Django rows are not rebuilt; local and inline legacy keys are not Django. */
const isDjangoRow = (key) => key.startsWith('django:');

/**
 * Reviewer work on a row that has no current repository key: a Correction (the
 * shared correction cell) or a remark (a cell note). A bare `Fait` status is not
 * work, because the archive keeps it and the old approval is never carried as
 * checked.
 */
const hasReviewerWork = (prior) =>
  (prior.row[REMARK_COLUMN] ?? '') !== '' ||
  (prior.notes ?? []).some((note) => (note ?? '') !== '');

/**
 * Classify the pre-migration reference rows that have no current repository
 * key, so the first sync can run against the live workbook:
 *
 * - a renamed key (`key-retirements.json` points to a current key) carries its
 *   correction and remark to that key as unverified work to recheck;
 * - a Django row is skipped;
 * - a retired or unknown key with a Correction or a remark blocks the migration,
 *   so nothing is dropped silently;
 * - a retired or unknown key with no work is skipped and reported.
 *
 * Rows that carry no reviewer work are left out of the rebuilt tabs, which is
 * safe because the archive tab keeps the full old reference.
 */
function migrateReferenceRows(previous, inventory, retirements) {
  const byKey = new Map();
  const skipped = [];
  const blockers = [];
  const renames = [];
  for (const [key, prior] of previous.byKey) {
    if (inventory.entries.has(key)) {
      byKey.set(key, { row: [...prior.row], notes: [...(prior.notes ?? [])] });
      continue;
    }
    const destination = retirements[key];
    if (
      destination &&
      destination !== 'removed' &&
      inventory.entries.has(destination)
    ) {
      renames.push({ destination, prior });
      continue;
    }
    if (isDjangoRow(key)) continue;
    if (hasReviewerWork(prior)) blockers.push({ key, section: prior.section });
    else skipped.push({ key, section: prior.section });
  }
  for (const { destination, prior } of renames) {
    let existing = byKey.get(destination);
    if (!existing) {
      const row = Array(TRANSLATIONS_HEADER.length).fill('');
      row[1] = destination;
      existing = { row, notes: Array(TRANSLATIONS_HEADER.length).fill('') };
      byKey.set(destination, existing);
    }
    for (const [column, note] of (prior.notes ?? []).entries()) {
      if (!note) continue;
      existing.notes[column] = [existing.notes[column], note]
        .filter(Boolean)
        .join('\n');
    }
    const correction = prior.row[REMARK_COLUMN] ?? '';
    if (correction) {
      const note = `${prior.row[1]}: ${correction}`;
      existing.notes[REMARK_COLUMN] = [existing.notes[REMARK_COLUMN], note]
        .filter(Boolean)
        .join('\n');
    }
  }
  const rows = [TRANSLATIONS_HEADER];
  const notes = [[]];
  for (const { row, notes: rowNotes } of byKey.values()) {
    rows.push(row);
    notes.push(rowNotes);
  }
  for (const prior of previous.retired) {
    rows.push([...prior.row]);
    notes.push([...(prior.notes ?? [])]);
  }
  return { rows, notes, skipped, blockers };
}

/** Generate the reference and reviewer queues together, preserving work by key. */
export function buildReviewerWorkbook(
  inventory,
  metadata,
  state = {},
  references = new Map(),
) {
  const oldNotes = state.reviewNotes ?? [];
  const migrated = oldNotes[0]?.[0] === REFERENCE_MARKER;
  const snapshots = state.previousReviewers ?? {};
  if (
    migrated !==
      reviewerTitles.every((title) => Object.hasOwn(snapshots, title)) ||
    (!migrated && Object.keys(snapshots).length)
  )
    throw new Error(
      'Reviewer tabs and reference migration marker disagree; recover the workbook before syncing',
    );
  const previous = snapshotByKey(state.previousTranslations ?? [], oldNotes);
  let catalogState = state;
  let retiredSkipped = [];
  if (!migrated) {
    if (previous.byKey.size && !ARCHIVE_TITLES.includes(state.archiveTitle))
      throw new Error(
        'The archive tab is missing; keep a copy of the reference under an accepted archive title before the first sync',
      );
    const migration = migrateReferenceRows(
      previous,
      inventory,
      state.retirements ?? {},
    );
    if (migration.blockers.length)
      throw new Error(
        'Reviewer work on keys with no current repository key; triage before syncing:\n' +
          migration.blockers
            .map(({ key, section }) => `- ${key} (${section || 'no section'})`)
            .join('\n'),
      );
    retiredSkipped = migration.skipped;
    catalogState = {
      ...state,
      previousTranslations: migration.rows,
      reviewNotes: migration.notes,
    };
  }
  const catalog = buildCatalogTabs(inventory, metadata, catalogState);
  const { active, sectionOrder } = referenceRows(inventory, catalog);
  const reviews = Object.fromEntries(
    languages.map(([language]) => [
      language,
      migrated
        ? readReviewerRows(snapshots[reviewerTabs[language].title], language)
        : new Map(),
    ]),
  );
  if (migrated && catalog.pending.size)
    throw new Error(
      'Review work was found outside the reviewer tabs; reconcile it before syncing',
    );

  const reviewerLayouts = {};
  catalog.reviewNotes[0][0] = REFERENCE_MARKER;
  for (const [language, column] of languages) {
    const entries = [];
    for (const [key, index] of active) {
      const entry = inventory.entries.get(key);
      if (!entry.statuses[language]) continue;
      const row = catalog.translations[index];
      const current = baseline(entry, language);
      const french = language === 'ja' ? sha256(entry.values.fr) : undefined;
      const oldReview = reviews[language].get(key);
      const migration = catalog.pending.get(`${key} ${language}`);
      const stale =
        oldReview &&
        (oldReview.previous.source !== current.source ||
          oldReview.previous.french !== french ||
          oldReview.previous.target !== current.target);
      const value =
        oldReview?.value ?? migration?.text ?? entry.values[language] ?? '';
      let remark = oldReview
        ? oldReview.remark
        : migrated
          ? (previous.byKey.get(key)?.notes?.[column + 1] ?? '')
          : row[REMARK_COLUMN];
      const oldSourceColumn = language === 'ja' ? 4 : 2;
      const visibleSourceUnchanged =
        language === 'fr' ||
        previous.byKey.get(key)?.row[oldSourceColumn] ===
          entry.values[sourceLanguages[language]];
      const migratedApproval =
        migration?.verified &&
        migration.status === DONE &&
        visibleSourceUnchanged;
      if (
        migration?.status === REJECTED ||
        (migration?.status === DONE && !migratedApproval)
      ) {
        const message =
          language === 'fr'
            ? `Ancienne décision à vérifier : ${migration.status}`
            : 'Previous decision needs review: ' +
              (migration.status === DONE ? 'Approved' : 'Declined');
        remark = [remark, message].filter(Boolean).join('\n');
      }
      const edited =
        value !== (entry.values[language] ?? '') &&
        (!oldReview ||
          typeof value !== 'string' ||
          sha256(value) !== oldReview.previous.target);
      const requestedRemoval = oldReview?.decision === REMOVE;
      if (requestedRemoval && stale)
        remark = [
          remark,
          'Demande de suppression à vérifier après modification du texte.',
        ]
          .filter(Boolean)
          .join('\n');
      const reopened = Boolean(
        (migration ||
          oldReview?.previous.reopened ||
          (requestedRemoval && stale)) &&
          current.status === DONE &&
          (!oldReview?.approved || stale),
      );
      const removal = requestedRemoval && !stale;
      row[column] = entry.values[language] ?? '';
      row[column + 1] = current.status;
      catalog.reviewNotes[index][column + 1] = String(remark);
      if (oldReview?.approved && stale && (edited || current.status !== DONE))
        catalog.sourceChanges.push({ key, language });
      if (current.status === DONE && !edited && !removal && !reopened) continue;
      const slug = posix.basename(entry.path, '.ts');
      const [name, , priority = 'rare', english = name] = metadata[slug];
      const rank = priorities.indexOf(priority);
      if (rank < 0) throw new Error(`Invalid reviewer priority for ${slug}`);
      const decision = removal
        ? REMOVE
        : (oldReview?.approved && !stale) || migratedApproval
          ? reviewerTabs[language].approved
          : language === 'fr'
            ? ''
            : false;
      entries.push({
        key,
        slug,
        rank,
        decision,
        value,
        remark,
        source: entry.values[sourceLanguages[language]],
        screen: screenLabels(
          references.get(key),
          language,
          language === 'fr' ? name : english,
        ),
        max: lengthLimit(key),
        note: writeReviewNote(key, language, { ...current, french, reopened }),
      });
    }
    entries.sort(
      (a, b) =>
        a.rank - b.rank ||
        sectionOrder.get(a.slug) - sectionOrder.get(b.slug) ||
        (a.key < b.key ? -1 : 1),
    );
    const layout = createLayout(
      language,
      entries,
      formulaSeparator(state.locale ?? 'en_US'),
    );
    reviewerLayouts[layout.title] = layout;
  }
  // Existing retirement rows and newly retired reviewer work stay in the reference.
  archiveReviewerRows(catalog, previous, reviews, inventory);
  return { ...catalog, reviewerLayouts, retiredSkipped };
}
