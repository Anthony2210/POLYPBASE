import { sha256, sourceLanguages } from './i18n-sections.mjs';

export const DONE = 'Fait';
export const PENDING = 'À vérifier';
export const REJECTED = 'Refusé';
export const REMARK_COLUMN = 6;
export const RETIRED_SECTION = "Retirées de l'app";
export const languages = [
  ['fr', 2],
  ['en', 4],
  ['ja', 7],
];

export function baseline(entry, language) {
  const record = entry.statuses[language];
  const source = sha256(entry.values[sourceLanguages[language]] ?? '');
  const text = entry.values[language] ?? '';
  const status = !text
    ? ''
    : record?.status === 'validated' && record.source_sha256 === source
      ? DONE
      : PENDING;
  return { source, target: sha256(text), status };
}

const notePrefix = 'i18n-review-v1:';
const digest = /^[0-9a-f]{64}$/;

function noteFields(note) {
  if (typeof note !== 'string' || !note.startsWith(notePrefix)) return null;
  try {
    return JSON.parse(note.slice(notePrefix.length));
  } catch {
    return null;
  }
}

export const reviewKey = (note) => noteFields(note)?.[0];

export function readReviewNote(note, key, language) {
  const fields = noteFields(note);
  if (Array.isArray(fields)) {
    const [identity, lang, source, target, status, french, reopened] = fields;
    if (
      identity === key &&
      lang === language &&
      typeof source === 'string' &&
      digest.test(source) &&
      typeof target === 'string' &&
      digest.test(target) &&
      (french == null || (typeof french === 'string' && digest.test(french))) &&
      (reopened == null || typeof reopened === 'boolean') &&
      ['', DONE, PENDING].includes(status)
    )
      return {
        source,
        target,
        status,
        ...(french ? { french } : {}),
        ...(reopened ? { reopened } : {}),
      };
  }
  return null;
}

export function writeReviewNote(
  key,
  language,
  { source, target, status, french, reopened },
) {
  const fields = [key, language, source, target, status];
  if (french || reopened) fields.push(french ?? null, reopened ?? false);
  return notePrefix + JSON.stringify(fields);
}

export function reviewStatus(value) {
  if (typeof value !== 'string') return '';
  const status = value.trim().toLowerCase();
  if (['fait', 'done'].includes(status)) return DONE;
  if (status === 'refusé') return REJECTED;
  if (['à vérifier', 'en attente'].includes(status)) return PENDING;
  return '';
}
