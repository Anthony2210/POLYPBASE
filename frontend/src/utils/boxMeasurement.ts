import type { BiologicalMeasurement } from '../types';
import { parseIsoCalendarDate } from './dateFormat';
import { formatReadableUserIdentity, getUserInitials } from './userIdentity';

export type MeasurementEditorMode = 'create' | 'edit' | 'locked' | 'read_only';

export function getIsoWeekStart(
  dateValue: string | null | undefined,
): string | null {
  const date = parseIsoCalendarDate(dateValue);
  if (!date) return null;
  const weekday = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() - weekday + 1);
  return date.toISOString().slice(0, 10);
}

export function findMeasurementForWeek(
  measurements: BiologicalMeasurement[],
  referenceDate: string | null | undefined,
): BiologicalMeasurement | null {
  const weekStart = getIsoWeekStart(referenceDate);
  if (weekStart === null) return null;
  // Match Django's weekly_slot() without filtering the box's history.
  return (
    measurements.find(
      (measurement) =>
        measurement.duplicate_of == null &&
        measurement.origin !== 'box_creation' &&
        getIsoWeekStart(measurement.measured_on) === weekStart,
    ) ?? null
  );
}

export function getMeasurementEditorMode(input: {
  measurement: BiologicalMeasurement | null;
  canCreateMeasurement: boolean;
}): MeasurementEditorMode {
  const { measurement, canCreateMeasurement } = input;
  if (measurement) {
    return measurement.can_edit ? 'edit' : 'locked';
  }
  if (canCreateMeasurement) return 'create';
  return 'read_only';
}

export function getMeasurementFormValues(measurement: BiologicalMeasurement) {
  return {
    measuredOn: measurement.measured_on,
    polypCount: String(measurement.polyp_count),
    ephyraeCount: String(measurement.ephyrae_count),
    polypCountEstimated: measurement.polyp_count_estimated,
    ephyraeCountEstimated: measurement.ephyrae_count_estimated,
    salinity: measurement.salinity_psu ?? '',
    notes: measurement.notes ?? '',
  };
}

export type MeasurementPayloadValues = {
  measured_on: string;
  polyp_count: number;
  ephyrae_count: number;
  polyp_count_estimated: boolean | null;
  ephyrae_count_estimated: boolean | null;
  salinity_psu: string | null;
  notes: string;
};

// Compares two normalized measurement payloads, so a draft that would send the
// persisted values counts as unchanged and must not be saved again. Counts are
// compared as numbers, never by truthiness: 0 is a real measurement.
export function isMeasurementPayloadUnchanged(
  persisted: MeasurementPayloadValues,
  draft: MeasurementPayloadValues,
): boolean {
  return (
    persisted.measured_on === draft.measured_on &&
    persisted.polyp_count === draft.polyp_count &&
    persisted.ephyrae_count === draft.ephyrae_count &&
    persisted.polyp_count_estimated === draft.polyp_count_estimated &&
    persisted.ephyrae_count_estimated === draft.ephyrae_count_estimated &&
    persisted.salinity_psu === draft.salinity_psu &&
    persisted.notes === draft.notes
  );
}

export function formatMeasurementCount(
  value: number | null | undefined,
): string {
  return value == null ? '-' : String(value);
}

export function getMeasurementErrorCode(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const candidate = error as { data?: unknown };
  if (
    !candidate.data ||
    typeof candidate.data !== 'object' ||
    Array.isArray(candidate.data)
  ) {
    return null;
  }
  const code = (candidate.data as { code?: unknown }).code;
  return typeof code === 'string' ? code : null;
}

export function isMeasurementWeekConflict(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { status?: unknown };
  return (
    candidate.status === 409 &&
    getMeasurementErrorCode(error) === 'measurement_week_conflict'
  );
}

export function isMeasurementEditWindowExpired(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { status?: unknown };
  return (
    candidate.status === 403 &&
    getMeasurementErrorCode(error) === 'edit_window_expired'
  );
}

/**
 * The person who made a record: its original observer, only when the server
 * marks that observer as known, whatever the record's origin. user_identity is
 * never used: it names the creation actor, then the latest corrector, and for
 * a file import the importer. A legacy or unrecorded observer has no author.
 * Returns null when the API returns no readable identity (absent, deleted or
 * hidden).
 */
export function getMeasurementAuthor(
  measurement: BiologicalMeasurement,
): string | null {
  const identity =
    measurement.observer_status === 'known'
      ? measurement.original_observer_identity
      : null;
  return formatReadableUserIdentity(identity) || null;
}

/**
 * Whether a comment needs to be seen before this week's record: the box has
 * no record for the reference week yet, and the comment belongs to a record
 * of the week just before. Weeks are the ISO weeks of the page's calendar
 * date, whatever the planned weekday. Every other case returns false.
 */
export function isCommentFromPreviousWeek(input: {
  referenceDate: string | null | undefined;
  weeklyMeasurement: BiologicalMeasurement | null;
  commentRecord: BiologicalMeasurement | null | undefined;
}): boolean {
  const { referenceDate, weeklyMeasurement, commentRecord } = input;
  if (weeklyMeasurement || !commentRecord) return false;
  const weekStart = parseIsoCalendarDate(getIsoWeekStart(referenceDate));
  if (!weekStart) return false;
  weekStart.setUTCDate(weekStart.getUTCDate() - 7);
  return (
    getIsoWeekStart(commentRecord.measured_on) ===
    weekStart.toISOString().slice(0, 10)
  );
}

export type MeasurementAuthorBadge = {
  /** Readable name, as getMeasurementAuthor gives it. */
  name: string;
  initials: string;
  /** Photo the server allows for this observer; null shows the initials. */
  photoUrl: string | null;
};

/** The record's author with what its badge needs; null when unknown. */
export function getMeasurementAuthorBadge(
  measurement: BiologicalMeasurement | null | undefined,
): MeasurementAuthorBadge | null {
  if (!measurement) return null;
  const name = getMeasurementAuthor(measurement);
  if (!name) return null;
  return {
    name,
    initials: getUserInitials(measurement.original_observer_identity),
    photoUrl: measurement.original_observer_photo_url ?? null,
  };
}
