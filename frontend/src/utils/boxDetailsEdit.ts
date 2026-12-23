import { ApiError } from '../api/client';
import type { TranslationKey } from '../i18n';

/** The two box details the interface edits. Volume stays out of the interface. */
export type BoxDetailsField = 'notes' | 'entered_on';

export type BoxDetailsValues = {
  notes: string;
  /** ISO date; null when the box has no recorded entry date. */
  entered_on: string | null;
};

export type BoxDetailsPayload = Partial<BoxDetailsValues> & {
  expected: Partial<BoxDetailsValues>;
};

export type BoxDetailsRefusal =
  | {
      kind: 'field';
      field: BoxDetailsField;
      key: TranslationKey;
      /** ISO blocking date sent by Django with the refusal. */
      date?: string;
    }
  | {
      kind: 'conflict';
      fields: BoxDetailsField[];
      current: BoxDetailsValues;
    }
  | { kind: 'general'; key: TranslationKey };

/**
 * The changed fields only, each with the value the user started from.
 * An empty date is never sent: Django refuses to clear a recorded date and
 * an unknown date left empty is not a change. Return null when nothing changed.
 */
export function buildBoxDetailsPayload(
  baseline: BoxDetailsValues,
  draft: { notes: string; entered_on: string },
): BoxDetailsPayload | null {
  const payload: BoxDetailsPayload = { expected: {} };
  if (draft.notes !== baseline.notes) {
    payload.notes = draft.notes;
    payload.expected.notes = baseline.notes;
  }
  if (draft.entered_on !== '' && draft.entered_on !== baseline.entered_on) {
    payload.entered_on = draft.entered_on;
    payload.expected.entered_on = baseline.entered_on;
  }
  return Object.keys(payload.expected).length > 0 ? payload : null;
}

// Each entry date refusal code with the response key holding its blocking date.
const ENTERED_ON_REFUSALS: Record<
  string,
  { key: TranslationKey; dateKey?: string }
> = {
  box_entered_on_in_future: { key: 'boxInfoTrackingStartFuture' },
  box_entered_on_after_first_measurement: {
    key: 'boxInfoTrackingStartAfterFirstRecord',
    dateKey: 'first_measurement_on',
  },
  box_entered_on_after_movement: {
    key: 'boxInfoTrackingStartAfterMove',
    dateKey: 'first_movement_on',
  },
  box_entered_on_after_historical_movement: {
    key: 'boxInfoTrackingStartAfterHistoricalMove',
    dateKey: 'first_historical_movement_week_end',
  },
  box_entered_on_after_subculture: {
    key: 'boxInfoTrackingStartAfterTransplant',
    dateKey: 'first_subculture_on',
  },
  box_entered_on_set_by_transplant: {
    key: 'boxInfoTrackingStartSetByTransplant',
    dateKey: 'transplant_on',
  },
};

const EDITED_FIELDS: readonly BoxDetailsField[] = ['notes', 'entered_on'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isIsoDate(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function conflictValues(current: unknown): BoxDetailsValues | null {
  if (!isRecord(current)) return null;
  const { notes, entered_on: enteredOn } = current;
  if (typeof notes !== 'string') return null;
  if (enteredOn !== null && !isIsoDate(enteredOn)) return null;
  return { notes, entered_on: enteredOn };
}

/** Map a refused PATCH /api/boxes/<id>/details/ to the field it concerns. */
export function parseBoxDetailsRefusal(error: unknown): BoxDetailsRefusal {
  if (!(error instanceof ApiError))
    return { kind: 'general', key: 'commonRequestFailed' };
  const data = isRecord(error.data) ? error.data : {};
  const code = typeof data.code === 'string' ? data.code : null;
  if (error.status === 403) return { kind: 'general', key: 'boxInfoForbidden' };
  if (error.status === 404) return { kind: 'general', key: 'boxNotFound' };
  if (error.status === 409 && code === 'box_details_changed') {
    const current = conflictValues(data.current);
    if (current) {
      const fields = Array.isArray(data.fields)
        ? EDITED_FIELDS.filter((field) =>
            (data.fields as unknown[]).includes(field),
          )
        : [];
      return { kind: 'conflict', fields, current };
    }
  }
  if (error.status === 409 && code === 'box_transferred')
    return { kind: 'general', key: 'boxInfoTransferred' };
  if (error.status === 400) {
    const refusal = code ? ENTERED_ON_REFUSALS[code] : undefined;
    if (refusal) {
      const date = refusal.dateKey ? data[refusal.dateKey] : undefined;
      return {
        kind: 'field',
        field: 'entered_on',
        key: refusal.key,
        ...(isIsoDate(date) ? { date } : {}),
      };
    }
    if ('entered_on' in data)
      return {
        kind: 'field',
        field: 'entered_on',
        key: 'speciesStrainEditInvalidDate',
      };
    if ('notes' in data)
      return { kind: 'field', field: 'notes', key: 'boxInfoNoteInvalid' };
  }
  return { kind: 'general', key: 'commonRequestFailed' };
}
