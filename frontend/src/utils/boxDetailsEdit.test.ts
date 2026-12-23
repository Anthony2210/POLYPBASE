import { describe, expect, it } from 'vitest';

import { ApiError } from '../api/client';
import {
  buildBoxDetailsPayload,
  parseBoxDetailsRefusal,
} from './boxDetailsEdit';

describe('buildBoxDetailsPayload', () => {
  const baseline = { notes: 'Demo', entered_on: '2026-11-01' };

  it('returns null when nothing changed', () => {
    expect(
      buildBoxDetailsPayload(baseline, {
        notes: 'Demo',
        entered_on: '2026-11-01',
      }),
    ).toBeNull();
  });

  it('never sends an empty date, recorded or unknown', () => {
    expect(
      buildBoxDetailsPayload(baseline, { notes: 'Demo', entered_on: '' }),
    ).toBeNull();
    expect(
      buildBoxDetailsPayload(
        { notes: '', entered_on: null },
        { notes: '', entered_on: '' },
      ),
    ).toBeNull();
  });

  it('sends a cleared note as an empty string', () => {
    expect(
      buildBoxDetailsPayload(baseline, {
        notes: '',
        entered_on: '2026-11-01',
      }),
    ).toEqual({ notes: '', expected: { notes: 'Demo' } });
  });

  it('sends both fields with both expected values', () => {
    expect(
      buildBoxDetailsPayload(baseline, {
        notes: 'New',
        entered_on: '2026-10-01',
      }),
    ).toEqual({
      notes: 'New',
      entered_on: '2026-10-01',
      expected: { notes: 'Demo', entered_on: '2026-11-01' },
    });
  });
});

describe('parseBoxDetailsRefusal', () => {
  it('keeps the refusal without a blocking date it cannot read', () => {
    expect(
      parseBoxDetailsRefusal(
        new ApiError(400, 'Bad Request', {
          code: 'box_entered_on_after_movement',
          first_movement_on: 'not a date',
        }),
      ),
    ).toEqual({
      kind: 'field',
      field: 'entered_on',
      key: 'boxInfoTrackingStartAfterMove',
    });
  });

  it('maps an uncoded date error and a note error to their field', () => {
    expect(
      parseBoxDetailsRefusal(
        new ApiError(400, 'Bad Request', { entered_on: ['Invalid.'] }),
      ),
    ).toMatchObject({ field: 'entered_on' });
    expect(
      parseBoxDetailsRefusal(
        new ApiError(400, 'Bad Request', { notes: ['Invalid.'] }),
      ),
    ).toMatchObject({ field: 'notes', key: 'boxInfoNoteInvalid' });
  });

  it('keeps only the edited fields of a conflict', () => {
    expect(
      parseBoxDetailsRefusal(
        new ApiError(409, 'Conflict', {
          code: 'box_details_changed',
          fields: ['volume_liters', 'entered_on'],
          current: { notes: '', volume_liters: '0.00', entered_on: null },
        }),
      ),
    ).toEqual({
      kind: 'conflict',
      fields: ['entered_on'],
      current: { notes: '', entered_on: null },
    });
  });

  it('falls back to a general failure for a malformed conflict or a network error', () => {
    expect(
      parseBoxDetailsRefusal(
        new ApiError(409, 'Conflict', { code: 'box_details_changed' }),
      ),
    ).toEqual({ kind: 'general', key: 'commonRequestFailed' });
    expect(parseBoxDetailsRefusal(new TypeError('offline'))).toEqual({
      kind: 'general',
      key: 'commonRequestFailed',
    });
  });
});
