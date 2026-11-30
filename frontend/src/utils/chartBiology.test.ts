import { describe, expect, it } from 'vitest';

import {
  buildRecordPeriodTemperatures,
  firstRecordPeriodStart,
  recordTemperatureLoadStart,
} from './chartBiology';

const daily = (
  date: string,
  average: number,
  min?: number,
  max?: number,
  zone = 7,
) => ({
  date,
  average_temperature_c: average,
  min_temperature_c: min ?? null,
  max_temperature_c: max ?? null,
  zone_id: zone,
  zone_name: `Zone ${zone}`,
});

const weekly = (start: string, end: string, value: number) => ({
  date: end,
  average_temperature_c: value,
  min_temperature_c: null,
  max_temperature_c: null,
  week: {
    id: 1,
    year: 2026,
    number: 1,
    start,
    end,
    valueText: String(value),
  },
});

describe('buildRecordPeriodTemperatures', () => {
  it('averages the daily means and reports the daily extremes of the period', () => {
    const temperatures = [
      daily('2026-01-01', 10, 9, 11),
      daily('2026-01-11', 15, 14, 16),
      daily('2026-01-12', 15.4, 14.9, 16.2),
      daily('2026-01-13', 15.2, 15, 15.6),
      daily('2026-01-20', 20, 19, 21),
    ];
    const periods = buildRecordPeriodTemperatures(
      ['2026-01-10', '2026-01-13'],
      temperatures,
      undefined,
      'fr',
    );
    // Period 2026-01-11..13: readings before the previous record and after the
    // record day never leak in.
    expect(periods.get('2026-01-13')).toEqual({
      value: '15,2 °C',
      range: '(14,0 – 16,2 °C)',
    });
    // The first record falls back to the seven days before it: no data there.
    expect(periods.has('2026-01-10')).toBe(false);
  });

  it('starts the first record period at the box creation date when it is known', () => {
    const periods = buildRecordPeriodTemperatures(
      ['2026-01-10'],
      [daily('2026-01-02', 14, 13, 15), daily('2026-01-10', 15, 14.9, 15.6)],
      '2026-01-01',
      'en',
    );
    expect(periods.get('2026-01-10')).toEqual({
      value: '14.5 °C',
      range: '(13.0 – 15.6 °C)',
    });
  });

  it('falls back to the seven days before the record without a usable creation date', () => {
    const periods = buildRecordPeriodTemperatures(
      ['2026-01-10'],
      [daily('2026-01-04', 12, 11, 13)],
      '2026-02-01',
      'en',
    );
    // A creation date after the record is not an anchor.
    expect(periods.get('2026-01-10')).toEqual({
      value: '12.0 °C',
      range: '(11.0 – 13.0 °C)',
    });
    const empty = buildRecordPeriodTemperatures(
      ['2026-01-10'],
      [daily('2026-01-02', 12, 11, 13)],
      undefined,
      'en',
    );
    expect(empty.has('2026-01-10')).toBe(false);
  });

  it('keeps one period temperature across a location move', () => {
    const temperatures = [
      daily('2026-01-06', 15, 14, 16, 7),
      daily('2026-01-07', 16, 15, 17, 8),
      daily('2026-01-08', 17, 16, 18, 8),
    ];
    const periods = buildRecordPeriodTemperatures(
      ['2026-01-05', '2026-01-08'],
      temperatures,
      '2026-01-05',
      'en',
    );
    // The box's own series already follows it through the move.
    expect(periods.get('2026-01-08')).toEqual({
      value: '16.0 °C',
      range: '(14.0 – 18.0 °C)',
    });
  });

  it('counts week-only readings only when no daily value exists in the period', () => {
    const weeks = [
      weekly('2026-01-12', '2026-01-18', 14),
      weekly('2026-01-19', '2026-01-25', 16),
      weekly('2026-01-26', '2026-02-01', 18),
    ];
    const periods = buildRecordPeriodTemperatures(
      ['2026-01-15', '2026-01-31'],
      weeks,
      undefined,
      'en',
    );
    // Every week overlapping 2026-01-16..31 counts once, with its own bounds.
    expect(periods.get('2026-01-31')).toEqual({
      value: '16.0 °C',
      range: '(14.0 – 18.0 °C)',
    });
    const withDaily = buildRecordPeriodTemperatures(
      ['2026-01-15', '2026-01-31'],
      [...weeks, daily('2026-01-20', 10, 9, 11)],
      undefined,
      'en',
    );
    // Daily evidence wins and the weekly anchors are ignored.
    expect(withDaily.get('2026-01-31')).toEqual({
      value: '10.0 °C',
      range: '(9.0 – 11.0 °C)',
    });
  });

  it('omits the temperature line when the period has no data', () => {
    const periods = buildRecordPeriodTemperatures(
      ['2026-01-10', '2026-01-20'],
      [daily('2025-12-01', 12, 11, 13)],
      '2026-01-01',
      'en',
    );
    expect(periods.size).toBe(0);
    const missing = buildRecordPeriodTemperatures(
      ['2026-01-10'],
      // Defensive runtime data: a null average is not a zero period value.
      [{ date: '2026-01-10', average_temperature_c: null }] as never[],
      '2026-01-01',
      'en',
    );
    expect(missing.has('2026-01-10')).toBe(false);
  });

  it('keeps a real 0 °C period instead of hiding it', () => {
    const periods = buildRecordPeriodTemperatures(
      ['2026-01-10'],
      [daily('2026-01-10', 0, -1, 1)],
      '2026-01-01',
      'en',
    );
    expect(periods.get('2026-01-10')).toEqual({
      value: '0.0 °C',
      range: '(-1.0 – 1.0 °C)',
    });
  });

  it('leaves the range null when the daily bounds are unknown', () => {
    const periods = buildRecordPeriodTemperatures(
      ['2026-01-10'],
      [{ date: '2026-01-10', average_temperature_c: 15.25 }],
      '2026-01-01',
      'fr',
    );
    expect(periods.get('2026-01-10')).toEqual({
      value: '15,3 °C',
      range: null,
    });
  });
});

describe('firstRecordPeriodStart', () => {
  it('uses the creation date when it precedes the record', () => {
    expect(firstRecordPeriodStart('2026-01-10', '2026-01-02')).toBe(
      '2026-01-02',
    );
  });

  it('falls back to seven days before the record otherwise', () => {
    expect(firstRecordPeriodStart('2026-01-10')).toBe('2026-01-03');
    expect(firstRecordPeriodStart('2026-01-10', '2026-02-10')).toBe(
      '2026-01-03',
    );
  });
});

describe('recordTemperatureLoadStart', () => {
  it('extends the load window to the first record period anchor', () => {
    expect(
      recordTemperatureLoadStart(
        '2026-01-10',
        ['2026-01-12', '2026-01-20'],
        '2026-01-01',
      ),
    ).toBe('2026-01-01');
    expect(
      recordTemperatureLoadStart('2026-01-10', ['2026-01-12'], '2026-01-01'),
    ).toBe('2026-01-01');
  });

  it('keeps the window start when the anchor is later', () => {
    expect(
      recordTemperatureLoadStart('2026-01-10', ['2026-01-20'], '2026-01-15'),
    ).toBe('2026-01-10');
  });

  it('returns the window unchanged without records', () => {
    expect(recordTemperatureLoadStart('2026-01-10', [])).toBe('2026-01-10');
  });
});
