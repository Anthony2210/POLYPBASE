import type { TranslationKey } from '../i18n';
import { auditActionCatalogue } from './auditActionCatalogue.generated';
import {
  getJournalEntryKey,
  isJournalChangePair,
  type JournalEntry,
  type JournalScalar,
} from './auditJournal';

/** Each line of a group is less than this far from the next one. */
export const JOURNAL_BUNDLE_MAX_GAP_MS = 10 * 60 * 1000;
/** Fewer repeated lines stay as they are. */
export const JOURNAL_BUNDLE_MIN_SIZE = 3;

/**
 * An action whose repeated lines can be grouped. `change` returns what the
 * lines of one group must share (the same change), or `null` when the line
 * cannot be grouped.
 */
type JournalBundleRule = {
  titleKey: TranslationKey;
  field: string;
  change: (
    entry: JournalEntry,
  ) => { before: JournalScalar; after: JournalScalar } | null;
};

const BUNDLE_RULES: Readonly<Record<string, JournalBundleRule>> = {
  box_planned_weekday_updated: {
    titleKey: 'auditJournalBundlePlannedWeekdayUpdatedText',
    field: 'planned_weekday',
    change: (entry) => {
      const pair = entry.details.planned_weekday;
      return isJournalChangePair(pair) ? pair : null;
    },
  },
};

const CORRECTION_CODES: ReadonlySet<string> = new Set(
  auditActionCatalogue.actions
    .filter((action) => action.correction)
    .map((action) => action.code),
);

export type JournalStreamRow = { key: string; entry: JournalEntry };

export type JournalBundle = {
  kind: 'bundle';
  /** The key of its newest line, so loading older lines keeps it. */
  key: string;
  actionCode: string;
  titleKey: TranslationKey;
  field: string;
  /** The old value, only when every line had the same one. */
  before: JournalScalar | undefined;
  after: JournalScalar;
  rows: JournalStreamRow[];
};

export type JournalStreamItem =
  | ({ kind: 'row' } & JournalStreamRow)
  | JournalBundle;

type Candidate = {
  rule: JournalBundleRule;
  signature: string;
  before: JournalScalar;
  after: JournalScalar;
  time: number;
};

function candidateFor(entry: JournalEntry): Candidate | null {
  const rule = BUNDLE_RULES[entry.action_code];
  if (!rule || CORRECTION_CODES.has(entry.action_code)) return null;
  // Unknown and imported authors have no key: their lines stay apart.
  const authorKey = entry.person.key;
  if (!authorKey || !entry.box || entry.sentence_facts_missing) return null;
  const change = rule.change(entry);
  const time = new Date(entry.created_at).getTime();
  if (!change || Number.isNaN(time)) return null;
  return {
    rule,
    signature: JSON.stringify([authorKey, entry.action_code, change.after]),
    before: change.before,
    after: change.after,
    time,
  };
}

/**
 * Group the consecutive repeated lines of one shown day. The lines keep their
 * order and keys; only how they are shown changes. `startIndex` is the
 * position of the day's first line in the loaded list, so keys stay stable
 * when older lines are loaded.
 */
export function bundleJournalEntries(
  entries: readonly JournalEntry[],
  startIndex = 0,
): JournalStreamItem[] {
  const items: JournalStreamItem[] = [];
  let run: Array<JournalStreamRow & { candidate: Candidate }> = [];

  function flush() {
    if (run.length >= JOURNAL_BUNDLE_MIN_SIZE) {
      const first = run[0].candidate;
      const sameBefore = run.every(({ candidate }) =>
        Object.is(candidate.before, first.before),
      );
      items.push({
        kind: 'bundle',
        key: `bundle:${run[0].key}`,
        actionCode: run[0].entry.action_code,
        titleKey: first.rule.titleKey,
        field: first.rule.field,
        before: sameBefore ? first.before : undefined,
        after: first.after,
        rows: run.map(({ key, entry }) => ({ key, entry })),
      });
    } else {
      for (const { key, entry } of run) items.push({ kind: 'row', key, entry });
    }
    run = [];
  }

  entries.forEach((entry, offset) => {
    const key = getJournalEntryKey(entry, startIndex + offset);
    const candidate = candidateFor(entry);
    const previous = run[run.length - 1]?.candidate;
    const continues =
      candidate !== null &&
      previous !== undefined &&
      candidate.signature === previous.signature &&
      Math.abs(previous.time - candidate.time) < JOURNAL_BUNDLE_MAX_GAP_MS;
    if (!continues) flush();
    if (candidate) {
      run.push({ key, entry, candidate });
    } else {
      items.push({ kind: 'row', key, entry });
    }
  });
  flush();
  return items;
}

/**
 * Whether a search term occurs in a grouped box code, with the same rules as
 * the note match: terms split on whitespace, case ignored, accents kept.
 */
export function journalBundleMatchesSearch(
  bundle: JournalBundle,
  search: string,
): boolean {
  const terms = search
    .split(/\s+/)
    .filter(Boolean)
    .map((term) => term.toUpperCase());
  if (terms.length === 0) return false;
  return bundle.rows.some(({ entry }) =>
    [entry.box?.code, entry.box?.formerly].some(
      (code) =>
        typeof code === 'string' &&
        terms.some((term) => code.toUpperCase().includes(term)),
    ),
  );
}
