import { describe, expect, it } from 'vitest';

import type { JournalEntry } from './auditJournal';
import { groupJournalEntriesByDay } from './auditJournal';
import {
  bundleJournalEntries,
  type JournalBundle,
  type JournalStreamItem,
  journalBundleMatchesSearch,
} from './journalBundles';

const START = Date.parse('2026-12-14T10:00:00Z');

function weekdayChange(
  index: number,
  overrides: Partial<JournalEntry> & { minutesAgo?: number } = {},
): JournalEntry {
  const { minutesAgo = index, ...rest } = overrides;
  const code = `JRN-AAA-1.${String(index + 1).padStart(3, '0')}`;
  return {
    created_at: new Date(START - minutesAgo * 60_000).toISOString(),
    person: { name: 'Mina Member', key: 'author-a' },
    action_code: 'box_planned_weekday_updated',
    group: 'boxes',
    sentence_key: 'auditActionBoxPlannedWeekdayUpdatedText',
    facts: { boxCode: code },
    details: { planned_weekday: { before: 1, after: 2 } },
    box: { code, href: `/boxes/${code}`, formerly: null, species: null },
    location: null,
    comparison: null,
    proof_link: null,
    ...rest,
  };
}

function shape(items: JournalStreamItem[]) {
  return items.map((item) =>
    item.kind === 'bundle' ? item.rows.length : 'row',
  );
}

function bundles(items: JournalStreamItem[]): JournalBundle[] {
  return items.filter((item): item is JournalBundle => item.kind === 'bundle');
}

describe('bundleJournalEntries', () => {
  it('keeps 2 lines apart and groups from 3 lines, up to 30', () => {
    const two = [0, 1].map((index) => weekdayChange(index));
    expect(shape(bundleJournalEntries(two))).toEqual(['row', 'row']);

    const three = [0, 1, 2].map((index) => weekdayChange(index));
    expect(shape(bundleJournalEntries(three))).toEqual([3]);

    const thirty = Array.from({ length: 30 }, (_, index) =>
      weekdayChange(index),
    );
    const [bundle] = bundles(bundleJournalEntries(thirty));
    expect(bundle.rows).toHaveLength(30);
    expect(bundle.rows.map((row) => row.entry)).toEqual(thirty);
    expect(bundle.after).toBe(2);
    expect(bundle.before).toBe(1);
  });

  it('groups lines 9 min 59 s apart and cuts at 10 min', () => {
    const at = (seconds: number, index: number) =>
      weekdayChange(index, {
        created_at: new Date(START - seconds * 1000).toISOString(),
      });
    const close = [at(0, 0), at(599, 1), at(1198, 2)];
    expect(shape(bundleJournalEntries(close))).toEqual([3]);

    const cut = [at(0, 0), at(599, 1), at(1199, 2), at(1200, 3), at(1201, 4)];
    // 599 s then 600 s: the third line starts a new run.
    expect(shape(bundleJournalEntries(cut))).toEqual(['row', 'row', 3]);
  });

  it('keeps two people with the same name apart, and never groups unknown or imported authors', () => {
    const other = { name: 'Mina Member', key: 'author-b' };
    const mixed = [
      weekdayChange(0),
      weekdayChange(1, { person: other }),
      weekdayChange(2),
      weekdayChange(3, { person: other }),
    ];
    expect(shape(bundleJournalEntries(mixed))).toEqual([
      'row',
      'row',
      'row',
      'row',
    ]);

    const unknown = [0, 1, 2].map((index) =>
      weekdayChange(index, {
        person: { label_key: 'auditPersonUnknownAuthor' },
      }),
    );
    expect(shape(bundleJournalEntries(unknown))).toEqual(['row', 'row', 'row']);

    const nameOnly = [0, 1, 2].map((index) =>
      weekdayChange(index, { person: { name: 'Mina Member' } }),
    );
    expect(shape(bundleJournalEntries(nameOnly))).toEqual([
      'row',
      'row',
      'row',
    ]);
  });

  it('cuts a run at another action in the middle', () => {
    const entries = [
      weekdayChange(0),
      weekdayChange(1),
      weekdayChange(2, {
        action_code: 'box_details_updated',
        sentence_key: 'auditActionBoxDetailsUpdatedText',
        details: { note: 'Synthetic' },
      }),
      weekdayChange(3),
      weekdayChange(4),
      weekdayChange(5),
    ];
    expect(shape(bundleJournalEntries(entries))).toEqual([
      'row',
      'row',
      'row',
      3,
    ]);
  });

  it('groups only the same new day, and shows the old day only when it is shared', () => {
    const differentNewDay = [
      weekdayChange(0),
      weekdayChange(1),
      weekdayChange(2, {
        details: { planned_weekday: { before: 1, after: 3 } },
      }),
    ];
    expect(shape(bundleJournalEntries(differentNewDay))).toEqual([
      'row',
      'row',
      'row',
    ]);

    const mixedOldDay = [
      weekdayChange(0),
      weekdayChange(1, {
        details: { planned_weekday: { before: null, after: 2 } },
      }),
      weekdayChange(2, {
        details: { planned_weekday: { before: 5, after: 2 } },
      }),
    ];
    const [bundle] = bundles(bundleJournalEntries(mixedOldDay));
    expect(bundle.rows).toHaveLength(3);
    expect(bundle.before).toBeUndefined();
    expect(bundle.after).toBe(2);
  });

  it('never groups a correction, another action or a line without its box', () => {
    const corrections = [0, 1, 2].map((index) =>
      weekdayChange(index, { action_code: 'box_movement_corrected' }),
    );
    expect(shape(bundleJournalEntries(corrections))).toEqual([
      'row',
      'row',
      'row',
    ]);
    const boxless = [0, 1, 2].map((index) =>
      weekdayChange(index, { box: null, sentence_facts_missing: true }),
    );
    expect(shape(bundleJournalEntries(boxless))).toEqual(['row', 'row', 'row']);
  });

  it('cuts at midnight in the display time zone', () => {
    // 22:55 to 23:05 UTC crosses midnight in Europe/Paris (UTC+1).
    const entries = [
      weekdayChange(0, { created_at: '2026-12-14T23:04:00Z' }),
      weekdayChange(1, { created_at: '2026-12-14T23:01:00Z' }),
      weekdayChange(2, { created_at: '2026-12-14T22:59:00Z' }),
      weekdayChange(3, { created_at: '2026-12-14T22:57:00Z' }),
      weekdayChange(4, { created_at: '2026-12-14T22:55:00Z' }),
    ];
    const paris = groupJournalEntriesByDay(entries, 'Europe/Paris', 'fr-FR');
    let offset = 0;
    const perDay = paris.map((day) => {
      const items = bundleJournalEntries(day.entries, offset);
      offset += day.entries.length;
      return shape(items);
    });
    expect(perDay).toEqual([['row', 'row'], [3]]);

    const utc = groupJournalEntriesByDay(entries, 'UTC', 'fr-FR');
    expect(utc).toHaveLength(1);
    expect(shape(bundleJournalEntries(utc[0].entries))).toEqual([5]);
  });

  it('keeps the group key when older lines extend it', () => {
    const firstPage = [0, 1, 2].map((index) => weekdayChange(index));
    const bothPages = [...firstPage, weekdayChange(3), weekdayChange(4)];
    const [before] = bundles(bundleJournalEntries(firstPage));
    const [after] = bundles(bundleJournalEntries(bothPages));
    expect(after.key).toBe(before.key);
    expect(after.rows.slice(0, 3).map((row) => row.key)).toEqual(
      before.rows.map((row) => row.key),
    );
    expect(after.rows).toHaveLength(5);
  });
});

describe('journalBundleMatchesSearch', () => {
  it('matches a grouped current or former box code, case ignored', () => {
    const entries = [0, 1, 2].map((index) => weekdayChange(index));
    entries[2] = weekdayChange(2, {
      box: {
        code: 'JRN-AAA-1.003',
        href: '/boxes/JRN-AAA-1.003',
        formerly: 'JRN-OLD-9.003',
        species: null,
      },
    });
    const [bundle] = bundles(bundleJournalEntries(entries));
    expect(journalBundleMatchesSearch(bundle, 'aaa-1.002')).toBe(true);
    expect(journalBundleMatchesSearch(bundle, 'old-9')).toBe(true);
    expect(journalBundleMatchesSearch(bundle, 'Mina')).toBe(false);
    expect(journalBundleMatchesSearch(bundle, '')).toBe(false);
  });
});
