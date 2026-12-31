import type { JournalEntry, JournalScalar } from './auditJournal';
import { isJournalChangePair } from './auditJournal';

/** Detail and comparison fields that hold the free text of an action. */
export const JOURNAL_NOTE_FIELDS: ReadonlySet<string> = new Set([
  'note',
  'notes',
]);

/**
 * The note of a journal row, as shown in its bubble. A side is `null` when it
 * holds no text; the text `0` is a note like any other.
 */
export type JournalNote =
  | { kind: 'single'; text: string }
  | { kind: 'change'; before: string | null; after: string | null };

/** From this many characters, the bubble uses the reading variant. */
export const JOURNAL_NOTE_READING_MIN_LENGTH = 120;

/** Physical measurements whose note is called an observation, like records. */
const MEASUREMENT_ACTION_CODES: ReadonlySet<string> = new Set([
  'manual_salinity_corrected',
  'manual_salinity_recorded',
  'manual_temperature_recorded',
]);

function noteText(value: JournalScalar | undefined): string | null {
  if (value === null || value === undefined || typeof value === 'boolean') {
    return null;
  }
  const text = String(value);
  return text.trim() === '' ? null : text;
}

function fromPair(
  before: JournalScalar | undefined,
  after: JournalScalar | undefined,
): JournalNote | null {
  const beforeText = noteText(before);
  const afterText = noteText(after);
  if (beforeText === null && afterText === null) return null;
  if (beforeText === afterText && afterText !== null) {
    return { kind: 'single', text: afterText };
  }
  return { kind: 'change', before: beforeText, after: afterText };
}

/**
 * Read the note of a row from its details, then from its comparison when the
 * screen shows comparison details. Presentation only: the projection decides
 * which notes reach the browser.
 */
export function getJournalNote(
  entry: JournalEntry,
  includeComparison: boolean,
): JournalNote | null {
  for (const field of JOURNAL_NOTE_FIELDS) {
    if (!(field in entry.details)) continue;
    const value = entry.details[field];
    if (isJournalChangePair(value)) {
      const note = fromPair(value.before, value.after);
      if (note) return note;
      continue;
    }
    const text = noteText(value);
    if (text !== null) return { kind: 'single', text };
  }
  if (includeComparison && entry.comparison?.available) {
    const { before, after } = entry.comparison;
    for (const field of JOURNAL_NOTE_FIELDS) {
      if (!(field in before) && !(field in after)) continue;
      const note = fromPair(before[field], after[field]);
      if (note) return note;
    }
  }
  return null;
}

export function getJournalNoteTexts(note: JournalNote): string[] {
  if (note.kind === 'single') return [note.text];
  return [note.before, note.after].filter(
    (text): text is string => text !== null,
  );
}

/** Records and physical measurements carry an observation; others a note. */
export function isJournalObservation(entry: JournalEntry): boolean {
  return (
    entry.group === 'measurements' ||
    MEASUREMENT_ACTION_CODES.has(entry.action_code)
  );
}

export function isLongJournalNote(note: JournalNote): boolean {
  const texts = getJournalNoteTexts(note);
  return (
    texts.some((text) => text.includes('\n')) ||
    texts.reduce((total, text) => total + text.length, 0) >=
      JOURNAL_NOTE_READING_MIN_LENGTH
  );
}

/**
 * Whether a search term occurs in the note, with the journal search rules:
 * terms are split on whitespace and matched as case-insensitive substrings,
 * with accents kept (the server compares with `icontains`).
 */
export function journalNoteMatchesSearch(
  note: JournalNote,
  search: string,
): boolean {
  const terms = search
    .split(/\s+/)
    .filter(Boolean)
    .map((term) => term.toUpperCase());
  if (terms.length === 0) return false;
  const texts = getJournalNoteTexts(note).map((text) => text.toUpperCase());
  return terms.some((term) => texts.some((text) => text.includes(term)));
}
