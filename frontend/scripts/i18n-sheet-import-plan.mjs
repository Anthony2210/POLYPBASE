import { posix } from 'node:path';
import { mainRows, TRANSLATIONS_HEADER } from './i18n-sheet-catalog.mjs';
import {
  placeholderNames,
  roles,
  sha256,
  sourceLanguages,
  statusDirectory,
} from './i18n-sections.mjs';
import {
  baseline,
  DONE,
  languages,
  readReviewNote,
  RETIRED_SECTION,
} from './i18n-sheet-review.mjs';

function correctionError(value, source) {
  if (typeof value !== 'string' || value.trim() === '')
    return 'approved text must be nonempty text';
  if (value.trimStart().startsWith('=')) return 'formulas are not allowed';
  if (value.includes('·'))
    return 'approved text contains a middle dot (U+00B7)';
  try {
    if (
      JSON.stringify(placeholderNames(value)) !==
      JSON.stringify(placeholderNames(source))
    )
      return 'approved text drops or adds {placeholders}';
  } catch {
    return 'approved text has malformed placeholder braces';
  }
  return null;
}

import {
  readReviewerRows,
  REMOVE,
  reviewerTabs,
} from './i18n-sheet-reviewer-tabs.mjs';

function reviewerDecisions(snapshots, inventory, retirements) {
  const values = [TRANSLATIONS_HEADER];
  const reviewNotes = [[]];
  const indices = new Map();
  const removals = [];
  const skipped = [];
  for (const [language, column] of languages) {
    const reviews = readReviewerRows(
      snapshots[reviewerTabs[language].title],
      language,
      {
        importOnly: true,
      },
    );
    for (const [key, review] of reviews) {
      if (review.decision === REMOVE) {
        const entry = inventory.entries.get(key);
        if (
          entry?.statuses.fr &&
          review.previous.source === baseline(entry, 'fr').source
        )
          removals.push({ key, language });
        else
          skipped.push({
            id: language,
            reason: 'removal request needs recheck after sync',
          });
      }
      if (!review.approved) continue;
      if (!indices.has(key)) {
        indices.set(key, values.length);
        values.push(['', key]);
        reviewNotes.push([]);
      }
      const index = indices.get(key);
      values[index][column] = review.value;
      values[index][column + 1] = DONE;
      reviewNotes[index][column] = review.rawNote;
    }
  }
  const plan = planImport({ values, reviewNotes }, inventory, retirements, {
    reviewerTabs: true,
  });
  return { ...plan, removals, skipped: [...plan.skipped, ...skipped] };
}

/** Plan only explicit Fait decisions with a current export baseline. The remarks column is never read. */
export function planImport(
  snapshot,
  inventory,
  retirements = {},
  { reviewerTabs = false } = {},
) {
  if (snapshot?.reviewers)
    return reviewerDecisions(snapshot.reviewers, inventory, retirements);
  const rows = mainRows(snapshot, { importOnly: true });
  const plans = [];
  const refused = [];
  const skipped = [];
  const seen = new Set();
  let retired = false;
  for (const [i, row] of rows.entries()) {
    if (!i) continue;
    if (row[0]) retired = row[0] === RETIRED_SECTION;
    if (retired || !row[1]) continue;
    const key = row[1];
    const entry = inventory.entries.get(key);
    if (seen.has(key)) {
      refused.push({ id: `row ${i + 1}`, reason: 'duplicate translation key' });
      continue;
    }
    seen.add(key);
    let changedFrench = false;
    const frenchNote = readReviewNote(
      snapshot.reviewNotes?.[i]?.[2],
      key,
      'fr',
    );
    for (const [language, column] of languages) {
      if (row[column + 1] !== DONE) continue;
      const id = `row ${i + 1} ${language}`;
      const oldStatus = entry?.statuses[language];
      if (!oldStatus) {
        const retirement = Object.hasOwn(retirements, key)
          ? retirements[key]
          : null;
        skipped.push({
          id,
          language,
          ...(retirement ? { retiredKey: key } : {}),
          reason:
            retirement === 'removed'
              ? 'key was retired without a replacement'
              : retirement
                ? `moved to ${retirement}`
                : 'unknown key or missing translation',
        });
        continue;
      }
      const note = readReviewNote(
        snapshot.reviewNotes?.[i]?.[column],
        key,
        language,
      );
      const current = baseline(entry, language);
      if (
        !note ||
        note.source !== current.source ||
        note.target !== current.target ||
        (reviewerTabs &&
          language === 'ja' &&
          note.french !== sha256(entry.values.fr)) ||
        (language === 'ja' &&
          frenchNote &&
          frenchNote.target !== sha256(entry.values.fr))
      ) {
        skipped.push({
          id,
          reason: 'missing or stale export baseline; recheck after sync',
        });
        continue;
      }
      const value = row[column];
      const oldValue = entry.values[language];
      const changed = value !== oldValue;
      if (changedFrench) {
        skipped.push({
          id,
          reason:
            'French source is being changed by this import; recheck translations after sync',
        });
        continue;
      }
      if (!changed && current.status === DONE) continue;
      if (
        language === 'ja' &&
        plans.at(-1)?.key === key &&
        plans.at(-1).language === 'en' &&
        plans.at(-1).action === 'correction'
      ) {
        skipped.push({
          id,
          reason:
            'English source is being changed by this import; recheck Japanese after sync',
        });
        continue;
      }
      const error = correctionError(value, entry.values.fr);
      if (error) {
        refused.push({ id, reason: error });
        continue;
      }
      const section = posix.basename(entry.path, '.ts');
      changedFrench = language === 'fr' && changed;
      plans.push({
        section,
        sectionPath: entry.path,
        statusPath: `${statusDirectory}/${section}.json`,
        key,
        language,
        action: changed ? 'correction' : 'done',
        oldValue,
        newValue: value,
        oldStatus,
        newStatus: {
          status: 'validated',
          source_sha256: sha256(
            language === 'fr' ? value : entry.values[sourceLanguages[language]],
          ),
          reviewer: roles[language],
          ...(changed ? { sheet_text_sha256: sha256(value) } : {}),
        },
        ...(changedFrench
          ? {
              resetStatuses: {
                en: { status: 'ai', source_sha256: sha256(value) },
                ...(entry.statuses.ja
                  ? {
                      ja: {
                        status: 'ai',
                        source_sha256: sha256(entry.values.en),
                      },
                    }
                  : {}),
              },
            }
          : {}),
      });
    }
  }
  const corrections = plans.filter((plan) => plan.action === 'correction');
  const explicitByPair = new Map(
    corrections.map((plan) => [`${plan.key}\u0000${plan.language}`, plan]),
  );
  const propagated = [];
  for (const correction of corrections) {
    const sourceEntry = inventory.entries.get(correction.key);
    for (const candidate of inventory.entries.values()) {
      if (
        candidate.key === correction.key ||
        candidate.values[correction.language] !== correction.oldValue ||
        candidate.values.fr !== sourceEntry.values.fr
      )
        continue;
      const pair = `${candidate.key}\u0000${correction.language}`;
      const explicit = explicitByPair.get(pair);
      if (explicit) {
        if (explicit.newValue !== correction.newValue) {
          skipped.push({
            id: `${candidate.key} ${correction.language}`,
            reason: `conflicting twin corrections for ${correction.key}`,
          });
        }
        continue;
      }
      const oldStatus = candidate.statuses[correction.language];
      const error = correctionError(correction.newValue, candidate.values.fr);
      if (error) continue;
      const section = posix.basename(candidate.path, '.ts');
      propagated.push({
        section,
        sectionPath: candidate.path,
        statusPath: `${statusDirectory}/${section}.json`,
        key: candidate.key,
        language: correction.language,
        action: 'correction',
        oldValue: candidate.values[correction.language],
        newValue: correction.newValue,
        oldStatus,
        newStatus: {
          ...correction.newStatus,
          source_sha256: sha256(
            candidate.values[sourceLanguages[correction.language]],
          ),
        },
        propagatedFrom: correction.key,
      });
    }
  }
  plans.push(
    ...propagated.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)),
  );
  return { plans, refused, skipped };
}
