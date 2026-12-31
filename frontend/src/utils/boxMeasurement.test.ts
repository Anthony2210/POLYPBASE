import { describe, expect, it } from 'vitest';

import type { BiologicalMeasurement } from '../types';
import {
  getMeasurementAuthorBadge,
  isCommentFromPreviousWeek,
} from './boxMeasurement';

function record(
  measuredOn: string,
  overrides: Partial<BiologicalMeasurement> = {},
): BiologicalMeasurement {
  return {
    id: 1,
    measured_on: measuredOn,
    polyp_count: 0,
    ephyrae_count: 0,
    notes: 'Synthetic note.',
    observer_status: 'known',
    original_observer_identity: {
      first_name: 'Camille',
      last_name: 'Martin',
      email: 'camille.martin@example.test',
    },
    ...overrides,
  } as BiologicalMeasurement;
}

function isRecent(
  referenceDate: string,
  commentOn: string | null,
  weeklyMeasurement: BiologicalMeasurement | null = null,
) {
  return isCommentFromPreviousWeek({
    referenceDate,
    weeklyMeasurement,
    commentRecord: commentOn ? record(commentOn) : null,
  });
}

describe('isCommentFromPreviousWeek', () => {
  it.each([
    // Monday and Sunday of the current week, against both ends of the
    // previous week.
    ['2026-11-30', '2026-11-23'],
    ['2026-11-30', '2026-11-29'],
    ['2026-12-06', '2026-11-23'],
    ['2026-12-06', '2026-11-29'],
    // ISO weeks across two years.
    ['2027-01-04', '2026-12-28'],
    ['2027-01-04', '2027-01-03'],
    ['2026-01-01', '2025-12-22'],
    ['2026-01-04', '2025-12-28'],
  ])('highlights on %s a comment of %s', (today, commentOn) => {
    expect(isRecent(today, commentOn)).toBe(true);
  });

  it.each([
    ['an older comment after a skipped week', '2026-12-06', '2026-11-22'],
    ['a comment of the current week', '2026-12-06', '2026-11-30'],
    [
      'a comment two years back on the same week number',
      '2026-12-06',
      '2024-11-25',
    ],
    ['no comment', '2026-12-06', null],
    ['an invalid calendar date', 'not-a-date', '2026-11-23'],
  ])('leaves %s unchanged', (_case, today, commentOn) => {
    expect(isRecent(today, commentOn)).toBe(false);
  });

  it('leaves the card unchanged once the record of the week exists', () => {
    expect(isRecent('2026-12-01', '2026-11-24', record('2026-12-01'))).toBe(
      false,
    );
  });
});

describe('getMeasurementAuthorBadge', () => {
  it('gives the known observer name, initials and allowed photo', () => {
    expect(
      getMeasurementAuthorBadge(
        record('2026-11-24', { original_observer_photo_url: '/photo/a' }),
      ),
    ).toEqual({ name: 'Camille MARTIN', initials: 'CM', photoUrl: '/photo/a' });
    expect(getMeasurementAuthorBadge(record('2026-11-24'))?.photoUrl).toBe(
      null,
    );
  });

  it('has no author for an unknown or unreadable observer', () => {
    expect(
      getMeasurementAuthorBadge(
        record('2026-11-24', { observer_status: 'not_recorded' }),
      ),
    ).toBeNull();
    expect(
      getMeasurementAuthorBadge(
        record('2026-11-24', { original_observer_identity: null }),
      ),
    ).toBeNull();
    expect(getMeasurementAuthorBadge(null)).toBeNull();
  });
});
