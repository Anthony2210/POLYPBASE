import { posix } from 'node:path';
import { mainRows } from './i18n-sheet-catalog.mjs';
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

/** Plan only explicit Fait decisions with a current export baseline. The remarks column is never read. */
export function planImport(snapshot, inventory, retirements = {}) {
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
  return { plans, refused, skipped };
}
