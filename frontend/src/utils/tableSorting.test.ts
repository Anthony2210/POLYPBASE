import { describe, expect, it } from 'vitest';
import { nextTableSort, sortLoadedRows } from './tableSorting';

describe('table sorting', () => {
  it('starts on the appropriate direction for a new key and reverses the active key', () => {
    const text = nextTableSort(null, 'code', 'text');
    expect(text).toEqual({ key: 'code', direction: 'ascending' });
    expect(nextTableSort(text, 'code', 'text').direction).toBe('descending');
    const date = nextTableSort(text, 'date', 'date');
    expect(date.direction).toBe('descending');
    expect(nextTableSort(date, 'date', 'date').direction).toBe('ascending');
    expect(nextTableSort(null, 'count', 'number').direction).toBe('descending');
  });

  it('sorts numeric text naturally and handles accents case-insensitively with stable ties', () => {
    const rows = ['Étage 10', 'étage 2', 'Étage 2', '', 'Aile 2'];
    expect(sortLoadedRows(rows, 'ascending', [(name) => name], 'fr')).toEqual([
      'Aile 2',
      'étage 2',
      'Étage 2',
      'Étage 10',
      '',
    ]);
    expect(sortLoadedRows(rows, 'descending', [(name) => name], 'fr')).toEqual([
      'Étage 10',
      'étage 2',
      'Étage 2',
      'Aile 2',
      '',
    ]);
    expect(rows[0]).toBe('Étage 10');
  });

  it('keeps missing values last on both primary and secondary keys without losing zero', () => {
    const rows = [
      { name: 'Cabinet 2', setpoint: null },
      { name: 'Cabinet 2', setpoint: 0 },
      { name: 'Cabinet 2', setpoint: 15 },
      { name: null, setpoint: null },
      { name: 'Cabinet 10', setpoint: 0 },
    ];
    const keys = [
      (row: (typeof rows)[number]) => row.name,
      (row: (typeof rows)[number]) => row.setpoint,
    ];
    expect(sortLoadedRows(rows, 'ascending', keys)).toEqual([
      rows[1],
      rows[2],
      rows[0],
      rows[4],
      rows[3],
    ]);
    expect(sortLoadedRows(rows, 'descending', keys)).toEqual([
      rows[4],
      rows[2],
      rows[1],
      rows[0],
      rows[3],
    ]);
  });

  it('accepts raw dates and puts invalid and missing dates after valid ones', () => {
    const earlier = { date: new Date('2025-01-01') };
    const later = { date: new Date('2026-01-01') };
    const invalid = { date: new Date('invalid') };
    const missing = { date: undefined };
    expect(
      sortLoadedRows([missing, earlier, invalid, later], 'descending', [
        (row) => row.date,
      ]),
    ).toEqual([later, earlier, missing, invalid]);
  });
});
