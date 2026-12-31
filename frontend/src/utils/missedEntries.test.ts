import { afterEach, describe, expect, it } from 'vitest';

import { ApiError } from '../api/client';
import type { BoxMovement, ThermalZoneSummary } from '../types';
import {
  defaultRecordDay,
  fillableWeeks,
  formatDayRange,
  insertionTimelines,
  movementRefusal,
  parseCount,
  parseMissingWeeks,
  placeMissedWeeks,
  recordRefusal,
  sameDestinationAsNext,
  type MissingWeek,
} from './missedEntries';

const week = (
  week_start: string,
  overrides: Partial<MissingWeek> = {},
): MissingWeek => ({
  week_start,
  iso_week: '',
  can_fill: true,
  cannot_fill_reason: null,
  admin_only: false,
  ...overrides,
});

const row = (id: string, orderDate: string) => ({ id, orderDate });

afterEach(() => {
  document.documentElement.lang = 'fr';
});

describe('fillableWeeks', () => {
  it('keeps what the server allows, Admin-only weeks on desktop only', () => {
    const data = {
      box_id: 1,
      reference_date: '2026-12-31',
      missing_weeks: [
        week('2026-12-21'),
        week('2026-12-14', { can_fill: false, cannot_fill_reason: 'inactive' }),
        week('2026-11-30', { admin_only: true }),
      ],
    };
    expect(fillableWeeks(data, true).map((w) => w.week_start)).toEqual([
      '2026-12-21',
      '2026-11-30',
    ]);
    expect(fillableWeeks(data, false).map((w) => w.week_start)).toEqual([
      '2026-12-21',
    ]);
    expect(fillableWeeks(null, true)).toEqual([]);
  });

  it('refuses an answer for another box', () => {
    const text = JSON.stringify({
      box_id: 2,
      reference_date: '2026-12-31',
      missing_weeks: [],
    });
    expect(() => parseMissingWeeks(text, 1)).toThrow();
  });
});

describe('placeMissedWeeks', () => {
  it('joins consecutive weeks into one gap at its place in time', () => {
    const rows = [row('record:3', '2026-11-24'), row('record:1', '2026-10-20')];
    const weeks = ['2026-11-16', '2026-11-09', '2026-11-02', '2026-10-26'].map(
      (start) => week(start),
    );
    const placed = placeMissedWeeks(rows, weeks);
    expect(placed.map((item) => item.kind)).toEqual(['row', 'gap', 'row']);
    expect(placed[1]).toEqual({
      kind: 'gap',
      gap: {
        weeks: ['2026-10-26', '2026-11-02', '2026-11-09', '2026-11-16'],
        start: '2026-10-26',
        end: '2026-11-22',
      },
    });
  });

  it('splits a gap around a movement inside it and keeps one week alone', () => {
    const rows = [
      row('record:5', '2026-12-15'),
      row('move:4', '2026-11-04T11:00:00+00:00'),
    ];
    const weeks = ['2026-12-07', '2026-11-09', '2026-11-02', '2026-10-26'].map(
      (start) => week(start),
    );
    const placed = placeMissedWeeks(rows, weeks);
    expect(
      placed.map((item) =>
        item.kind === 'row' ? item.row.id : item.gap.weeks.join('+'),
      ),
    ).toEqual([
      'record:5',
      '2026-12-07',
      '2026-11-09',
      'move:4',
      // The movement's own week sorts below it and joins the week before.
      '2026-10-26+2026-11-02',
    ]);
  });

  it('crosses a year without breaking the run', () => {
    const placed = placeMissedWeeks(
      [],
      ['2026-01-05', '2025-12-29', '2025-12-22'].map((start) => week(start)),
    );
    expect(placed).toHaveLength(1);
    expect(placed[0]).toMatchObject({
      gap: { start: '2025-12-22', end: '2026-01-11' },
    });
  });
});

describe('formatDayRange', () => {
  it('writes the shared month and year once, on the side the locale uses', () => {
    document.documentElement.lang = 'fr';
    expect(formatDayRange('2026-12-07', '2026-12-13')).toEqual({
      start: '7',
      end: '13 déc. 2026',
    });
    expect(formatDayRange('2026-10-26', '2026-11-22')).toEqual({
      start: '26 oct.',
      end: '22 nov. 2026',
    });
    expect(formatDayRange('2025-12-29', '2026-01-04')).toEqual({
      start: '29 déc. 2025',
      end: '4 janv. 2026',
    });
    document.documentElement.lang = 'ja';
    expect(formatDayRange('2026-12-07', '2026-12-13')).toEqual({
      start: '2026年12月7日',
      end: '13日',
    });
  });
});

describe('record values', () => {
  it('keeps 0 as a count and an empty field as no count', () => {
    expect(parseCount('0')).toBe(0);
    expect(parseCount('')).toBeNull();
    expect(parseCount('  ')).toBeNull();
    expect(parseCount('1.5')).toBeNull();
    expect(parseCount('-1')).toBeNull();
    expect(parseCount('145')).toBe(145);
  });

  it('defaults to the planned weekday, never after the reference date', () => {
    expect(defaultRecordDay(['2026-12-07'], 2, '2026-12-31')).toBe(
      '2026-12-08',
    );
    expect(defaultRecordDay(['2026-12-28'], 7, '2026-12-31')).toBe(
      '2026-12-31',
    );
    expect(defaultRecordDay(['2026-12-07'], null, '2026-12-31')).toBe(
      '2026-12-07',
    );
  });

  it('puts each server refusal at its field', () => {
    const refusal = (status: number, data: unknown) =>
      recordRefusal(new ApiError(status, '', data));
    expect(refusal(409, { code: 'measurement_week_conflict' })).toEqual({
      field: 'date',
      key: 'measurementWeekConflict',
    });
    expect(refusal(400, { code: 'measurement_date_in_future' }).field).toBe(
      'date',
    );
    expect(
      refusal(400, { code: 'measurement_date_before_box_creation' }).field,
    ).toBe('date');
    expect(refusal(400, { code: 'measurement_box_inactive' })).toEqual({
      field: 'date',
      key: 'movementBoxInactiveError',
    });
    expect(refusal(400, { salinity_psu: ['x'] }).field).toBe('salinity');
    expect(refusal(403, { code: 'measurement_write_forbidden' }).field).toBe(
      'form',
    );
  });
});

const zone = (id: number, name: string) =>
  ({ id, name }) as unknown as ThermalZoneSummary;
const movement = (
  id: number,
  movedAt: string,
  from: ReturnType<typeof zone> | null,
  to: ReturnType<typeof zone>,
): BoxMovement => ({
  id,
  kind: 'ordinary',
  revision: 1,
  from_thermal_zone: from,
  to_thermal_zone: to,
  moved_at: movedAt,
  notes: '',
  user: null,
  user_identity: null,
});

describe('insertionTimelines', () => {
  const ten = zone(1, 'Étuve 10 °C');
  const fifteen = zone(2, 'Étuve 15 °C');
  const twenty = zone(3, 'Étuve 20 °C');
  const box = {
    thermal_zone: twenty,
    movements: [movement(9, '2026-11-24T11:00:00+00:00', ten, twenty)],
  };

  it('splits the period before the next movement', () => {
    const bars = insertionTimelines({
      box,
      day: '2026-11-03',
      destination: fifteen.name,
    });
    expect(bars.origin).toEqual(ten);
    expect(bars.next?.id).toBe(9);
    expect(bars.before.segments.map((s) => s.location)).toEqual([
      ten.name,
      twenty.name,
    ]);
    expect(bars.after.segments.map((s) => s.location)).toEqual([
      ten.name,
      fifteen.name,
      twenty.name,
    ]);
    expect(bars.after.changes).toEqual(['2026-11-03', '2026-11-24']);
  });

  it('adds after the last movement', () => {
    const bars = insertionTimelines({
      box,
      day: '2026-12-08',
      destination: fifteen.name,
    });
    expect(bars.next).toBeNull();
    expect(bars.origin).toEqual(twenty);
    expect(bars.after.segments.map((s) => s.location)).toEqual([
      ten.name,
      twenty.name,
      fifteen.name,
    ]);
    expect(bars.after.changes).toEqual(['2026-11-24', '2026-12-08']);
  });
});

describe('movement refusals', () => {
  it('reads the next movement that already goes there', () => {
    const offer = sameDestinationAsNext(
      new ApiError(409, '', {
        code: 'movement_same_destination_as_next',
        next_movement: {
          id: 9,
          date: '2026-11-24',
          destination: { id: 3, name: 'Étuve 20 °C' },
        },
      }),
    );
    expect(offer).toEqual({
      id: 9,
      date: '2026-11-24',
      destination: 'Étuve 20 °C',
    });
    expect(sameDestinationAsNext(new Error('network'))).toBeNull();
  });

  it('puts each refusal at its field, with the blocking week', () => {
    const refusal = (data: unknown, status = 409) =>
      movementRefusal(new ApiError(status, '', data));
    expect(
      refusal({
        code: 'box_movement_week_conflict',
        iso_week_start: '2026-11-02',
      }),
    ).toEqual({
      field: 'date',
      key: 'movementWeekConflictDatedError',
      date: '2026-11-02',
    });
    expect(refusal({ code: 'movement_date_in_future' }, 400).field).toBe(
      'date',
    );
    expect(refusal({ code: 'movement_before_creation' }).field).toBe('date');
    expect(refusal({ code: 'movement_box_inactive' }).field).toBe('date');
    expect(refusal({ code: 'movement_same_zone' }, 400).field).toBe(
      'destination',
    );
    expect(refusal({ code: 'movement_insertion_forbidden' }, 403).field).toBe(
      'form',
    );
  });
});
