import { ApiError } from '../api/client';
import type { StatusTimelineData } from '../components/StatusTimeline';
import type { TranslationKey } from '../i18n';
import type {
  BiologicalMeasurement,
  BoxDetail,
  BoxMovement,
  ThermalZoneSummary,
} from '../types';
import type { MeasurementPayloadValues } from './boxMeasurement';
import { getDocumentLocale } from './dateFormat';
import { parisMovementDay } from './boxMovementCorrection';

/**
 * Missed entries: a record or a movement added after the fact from the box
 * Details tab. Django decides which weeks a user may fill
 * (`missing-measurement-weeks/`) and whether a past movement is allowed
 * (`can_insert_movement`); this module only reads those answers, places the
 * missing weeks among the history rows and prepares the dialog previews.
 */

export type MissingWeek = {
  week_start: string;
  iso_week: string;
  can_fill: boolean;
  cannot_fill_reason: string | null;
  /** Older than the technician catch-up window: offered to Admins on desktop only. */
  admin_only: boolean;
};

export type MissingMeasurementWeeks = {
  box_id: number;
  reference_date: string;
  missing_weeks: MissingWeek[];
};

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 86400000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function missingWeeksPath(boxId: number) {
  return `/api/boxes/${boxId}/missing-measurement-weeks/`;
}

function isMissingWeek(value: unknown): value is MissingWeek {
  return (
    isRecord(value) &&
    typeof value.week_start === 'string' &&
    ISO_DAY.test(value.week_start) &&
    typeof value.can_fill === 'boolean' &&
    typeof value.admin_only === 'boolean'
  );
}

/** Reads the server answer; anything unexpected offers no missing week. */
export function parseMissingWeeks(
  text: string,
  boxId: number,
): MissingMeasurementWeeks {
  const data: unknown = JSON.parse(text);
  if (
    !isRecord(data) ||
    data.box_id !== boxId ||
    typeof data.reference_date !== 'string' ||
    !ISO_DAY.test(data.reference_date) ||
    !Array.isArray(data.missing_weeks) ||
    !data.missing_weeks.every(isMissingWeek)
  )
    throw new Error('Invalid missing measurement weeks.');
  return {
    box_id: data.box_id,
    reference_date: data.reference_date,
    missing_weeks: data.missing_weeks as MissingWeek[],
  };
}

/**
 * The weeks this user may fill on this device, newest first: what the server
 * allows, and an Admin-only week only on desktop.
 */
export function fillableWeeks(
  data: MissingMeasurementWeeks | null,
  isDesktop: boolean,
): MissingWeek[] {
  if (!data) return [];
  return data.missing_weeks
    .filter((week) => week.can_fill && (isDesktop || !week.admin_only))
    .sort((a, b) => b.week_start.localeCompare(a.week_start));
}

export function addDays(day: string, days: number) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS)
    .toISOString()
    .slice(0, 10);
}

/** The Monday of a day's ISO week. */
export function isoWeekStart(day: string) {
  const weekday = (new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7;
  return addDays(day, -weekday);
}

/** Consecutive missing weeks with nothing recorded between them. */
export type MissedWeekGap = {
  /** Mondays, oldest first. */
  weeks: string[];
  start: string;
  end: string;
};

/** A missing week sorts after any history row of its own week. */
type Placed<Row> = { row: Row } | { week: string };

/**
 * Places the missing weeks among history rows sorted newest first and joins
 * the weeks that follow each other with no history row between them.
 */
export function placeMissedWeeks<Row extends { orderDate: string }>(
  rows: readonly Row[],
  weeks: readonly MissingWeek[],
): ({ kind: 'row'; row: Row } | { kind: 'gap'; gap: MissedWeekGap })[] {
  const placed: Placed<Row>[] = rows.map((row) => ({ row }));
  const mondays = [...new Set(weeks.map((week) => week.week_start))].sort(
    (a, b) => b.localeCompare(a),
  );
  for (const monday of mondays) {
    // A row of the same Monday, dated or timed, stays above the gap.
    const index = placed.findIndex((item) =>
      'row' in item
        ? item.row.orderDate.slice(0, 10) < monday
        : item.week < monday,
    );
    placed.splice(index === -1 ? placed.length : index, 0, { week: monday });
  }
  const result: (
    | { kind: 'row'; row: Row }
    | { kind: 'gap'; gap: MissedWeekGap }
  )[] = [];
  for (const item of placed) {
    if ('row' in item) {
      result.push({ kind: 'row', row: item.row });
      continue;
    }
    const previous = result[result.length - 1];
    if (
      previous?.kind === 'gap' &&
      previous.gap.start === addDays(item.week, 7)
    ) {
      previous.gap.weeks.unshift(item.week);
      previous.gap.start = item.week;
    } else {
      result.push({
        kind: 'gap',
        gap: {
          weeks: [item.week],
          start: item.week,
          end: addDays(item.week, 6),
        },
      });
    }
  }
  return result;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function format(day: string, options: Intl.DateTimeFormatOptions) {
  const locale = getDocumentLocale();
  const key = `${locale}:${JSON.stringify(options)}`;
  let formatter = formatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, {
      ...options,
      timeZone: 'UTC',
    });
    formatters.set(key, formatter);
  }
  return formatter.format(new Date(`${day}T00:00:00Z`));
}

const full = { day: 'numeric', month: 'short', year: 'numeric' } as const;

/**
 * Both ends of a day range, the shared month and year written once: on the
 * end where the locale writes the year last ("7 au 13 déc. 2026"), on the
 * start where it writes it first ("2026年12月7日〜13日").
 */
export function formatDayRange(start: string, end: string) {
  const sameYear = start.slice(0, 4) === end.slice(0, 4);
  const sameMonth = sameYear && start.slice(5, 7) === end.slice(5, 7);
  const short: Intl.DateTimeFormatOptions = sameMonth
    ? { day: 'numeric' }
    : sameYear
      ? { day: 'numeric', month: 'short' }
      : full;
  const parts = new Intl.DateTimeFormat(getDocumentLocale(), full)
    .formatToParts(new Date(`${start}T00:00:00Z`))
    .filter((part) => part.type !== 'literal');
  const yearFirst = parts[0]?.type === 'year';
  return yearFirst
    ? { start: format(start, full), end: format(end, short) }
    : { start: format(start, short), end: format(end, full) };
}

/** The canonical records just after and just before a day, if any. */
export function neighbourRecords(
  measurements: readonly BiologicalMeasurement[],
  day: string,
): {
  newer: BiologicalMeasurement | null;
  older: BiologicalMeasurement | null;
} {
  let newer: BiologicalMeasurement | null = null;
  let older: BiologicalMeasurement | null = null;
  for (const record of measurements) {
    if (record.duplicate_of != null) continue;
    if (record.measured_on > day) {
      if (!newer || record.measured_on < newer.measured_on) newer = record;
    } else if (record.measured_on < day) {
      if (!older || record.measured_on > older.measured_on) older = record;
    }
  }
  return { newer, older };
}

/**
 * The default day of a missed record: the box's planned weekday in the newest
 * week offered, never after the server's reference date.
 */
export function defaultRecordDay(
  weeks: readonly string[],
  plannedWeekday: number | null | undefined,
  referenceDate: string,
) {
  const newest = [...weeks].sort().pop();
  if (!newest) return '';
  const day = addDays(newest, plannedWeekday ? plannedWeekday - 1 : 0);
  return day > referenceDate ? referenceDate : day;
}

/** A whole number of individuals, 0 included; null when it is not one. */
export function parseCount(value: string): number | null {
  const text = value.trim();
  if (!/^\d+$/.test(text)) return null;
  const count = Number(text);
  return count <= 2147483647 ? count : null;
}

/** Whether a refusal says nothing reliable: the write may have happened. */
export function isUnknownWriteResult(error: unknown) {
  return (
    !(error instanceof ApiError) || error.status >= 500 || error.status === 408
  );
}

export function errorCode(error: unknown): string | null {
  if (!(error instanceof ApiError) || !isRecord(error.data)) return null;
  return typeof error.data.code === 'string' ? error.data.code : null;
}

export type RecordField = 'date' | 'polyps' | 'ephyrae' | 'salinity' | 'form';

const RECORD_ERRORS: Record<string, [RecordField, TranslationKey]> = {
  measurement_week_conflict: ['date', 'measurementWeekConflict'],
  measurement_date_in_future: ['date', 'measurementDateFutureError'],
  measurement_date_before_box_creation: [
    'date',
    'measurementDateBeforeCreationError',
  ],
  measurement_box_inactive: ['date', 'movementBoxInactiveError'],
  measurement_week_too_old: ['date', 'measurementWeekTooOldForbidden'],
  box_transferred: ['form', 'boxInfoTransferred'],
};

/** The field a record refusal belongs to and the sentence that says it. */
export function recordRefusal(error: unknown): {
  field: RecordField;
  key: TranslationKey;
} {
  const code = errorCode(error);
  if (code && RECORD_ERRORS[code]) {
    const [field, key] = RECORD_ERRORS[code];
    return { field, key };
  }
  if (error instanceof ApiError && isRecord(error.data)) {
    if ('polyp_count' in error.data || 'polyp_count_estimated' in error.data)
      return { field: 'polyps', key: 'measurementCountsInvalid' };
    if (
      'ephyrae_count' in error.data ||
      'ephyrae_count_estimated' in error.data
    )
      return { field: 'ephyrae', key: 'measurementCountsInvalid' };
    if ('salinity_psu' in error.data)
      return { field: 'salinity', key: 'missedRecordSalinityInvalid' };
    if ('measured_on' in error.data)
      return { field: 'date', key: 'speciesStrainEditInvalidDate' };
  }
  if (
    error instanceof ApiError &&
    (error.status === 401 || error.status === 403)
  )
    return { field: 'form', key: 'measurementForbidden' };
  return { field: 'form', key: 'commonRequestFailed' };
}

/**
 * What a fresh read of the box shows in the week of a record whose answer was
 * lost: `sent` when the week's record holds exactly the values sent (and, when
 * known, the signed-in author), `other` when the week was filled differently,
 * `absent` when it is still empty.
 */
export function recordInWeek(
  detail: BoxDetail,
  sent: MeasurementPayloadValues,
  authorEmail: string | null,
): 'sent' | 'other' | 'absent' {
  const week = isoWeekStart(sent.measured_on);
  const record = detail.biological_measurements.find(
    (entry) =>
      entry.duplicate_of == null &&
      entry.origin !== 'box_creation' &&
      isoWeekStart(entry.measured_on) === week,
  );
  if (!record) return 'absent';
  const salinity = (value: string | null) =>
    value == null || value.trim() === '' ? null : Number(value);
  const author = record.user_identity?.email ?? null;
  const same =
    record.measured_on === sent.measured_on &&
    record.polyp_count === sent.polyp_count &&
    record.ephyrae_count === sent.ephyrae_count &&
    record.polyp_count_estimated === sent.polyp_count_estimated &&
    record.ephyrae_count_estimated === sent.ephyrae_count_estimated &&
    salinity(record.salinity_psu) === salinity(sent.salinity_psu) &&
    (record.notes ?? '').trim() === sent.notes &&
    (authorEmail == null ||
      author == null ||
      author.toLowerCase() === authorEmail.toLowerCase());
  return same ? 'sent' : 'other';
}

export type MovementField = 'date' | 'destination' | 'form';

export type MovementRefusal = {
  field: MovementField;
  key: TranslationKey;
  /** A Paris day the sentence names, already in ISO form. */
  date?: string;
  location?: string;
};

const MOVEMENT_ERRORS: Record<string, [MovementField, TranslationKey]> = {
  box_movement_week_conflict: ['date', 'movementErrorWeekConflict'],
  movement_date_in_future: ['date', 'movementErrorFuture'],
  movement_before_creation: ['date', 'movementBeforeCreationError'],
  movement_box_inactive: ['date', 'movementBoxInactiveError'],
  movement_lifecycle_barrier: ['date', 'movementLifecycleBarrierError'],
  movement_lifecycle_unproven: ['date', 'movementLifecycleUnprovenError'],
  movement_historical_evidence: ['date', 'movementHistoricalEvidenceError'],
  movement_period_unproven: ['date', 'movementRemovalUnprovenError'],
  movement_same_zone: ['destination', 'movementErrorSameZone'],
  movement_destination_inactive: [
    'destination',
    'movementRemovalDestinationInactiveUnnamedError',
  ],
  movement_insertion_forbidden: ['form', 'missedMovementForbidden'],
  box_transferred: ['form', 'boxInfoTransferred'],
};

/** The field a movement insertion refusal belongs to and its sentence. */
export function movementRefusal(error: unknown): MovementRefusal {
  const code = errorCode(error);
  const data =
    error instanceof ApiError && isRecord(error.data) ? error.data : {};
  if (
    code === 'box_movement_week_conflict' &&
    typeof data.iso_week_start === 'string' &&
    ISO_DAY.test(data.iso_week_start)
  )
    return {
      field: 'date',
      key: 'movementWeekConflictDatedError',
      date: data.iso_week_start,
    };
  if (code && MOVEMENT_ERRORS[code]) {
    const [field, key] = MOVEMENT_ERRORS[code];
    return { field, key };
  }
  if ('date' in data)
    return { field: 'date', key: 'speciesStrainEditInvalidDate' };
  if (
    'to_thermal_zone_id' in data ||
    (error instanceof ApiError && error.status === 404)
  )
    return { field: 'destination', key: 'movementErrorNotFound' };
  if (
    error instanceof ApiError &&
    (error.status === 401 || error.status === 403)
  )
    return { field: 'form', key: 'missedMovementForbidden' };
  return { field: 'form', key: 'commonRequestFailed' };
}

export type NextMovementOffer = {
  id: number;
  date: string;
  destination: string;
};

/** The later movement the server says already goes to the chosen location. */
export function sameDestinationAsNext(
  error: unknown,
): NextMovementOffer | null {
  if (errorCode(error) !== 'movement_same_destination_as_next') return null;
  const next = (error as ApiError).data as Record<string, unknown>;
  const movement = next.next_movement;
  if (
    !isRecord(movement) ||
    !Number.isSafeInteger(movement.id) ||
    typeof movement.date !== 'string' ||
    !ISO_DAY.test(movement.date)
  )
    return null;
  const destination = isRecord(movement.destination)
    ? movement.destination.name
    : null;
  return {
    id: movement.id as number,
    date: movement.date,
    destination: typeof destination === 'string' ? destination : '',
  };
}

type Neighbours = {
  previous: BoxMovement | null;
  next: BoxMovement | null;
};

/** The recorded movements on either side of a Paris day. */
export function neighbourMovements(
  movements: readonly BoxMovement[],
  day: string,
): Neighbours {
  let previous: BoxMovement | null = null;
  let next: BoxMovement | null = null;
  for (const movement of movements) {
    const moved = parisMovementDay(movement.moved_at);
    if (!moved) continue;
    if (moved > day) {
      if (!next || Date.parse(movement.moved_at) < Date.parse(next.moved_at))
        next = movement;
    } else if (
      !previous ||
      Date.parse(movement.moved_at) > Date.parse(previous.moved_at)
    )
      previous = movement;
  }
  return { previous, next };
}

const zoneName = (zone: ThermalZoneSummary | null | undefined) =>
  zone?.name ?? null;

/**
 * Before and after bars around a missed movement: the location it leaves and
 * the next recorded movement, or the previous one when it comes last. Only an
 * illustration of the request: the server proves every period on save.
 */
export function insertionTimelines({
  box,
  day,
  destination,
}: {
  box: Pick<BoxDetail, 'movements' | 'thermal_zone'>;
  day: string;
  destination: string | null;
}): {
  before: StatusTimelineData;
  after: StatusTimelineData;
  origin: ThermalZoneSummary | null;
  next: BoxMovement | null;
} {
  const { previous, next } = neighbourMovements(box.movements, day);
  const origin = next
    ? next.from_thermal_zone
    : (previous?.to_thermal_zone ?? box.thermal_zone ?? null);
  const nextDay = next ? parisMovementDay(next.moved_at) : null;
  const previousDay = previous ? parisMovementDay(previous.moved_at) : null;
  const added = { status: 'active' as const, location: destination };
  if (next)
    return {
      origin,
      next,
      before: {
        segments: [
          { status: 'active', location: zoneName(origin) },
          { status: 'active', location: zoneName(next.to_thermal_zone) },
        ],
        changes: [nextDay],
      },
      after: {
        segments: [
          { status: 'active', location: zoneName(origin) },
          added,
          { status: 'active', location: zoneName(next.to_thermal_zone) },
        ],
        changes: [day, nextDay],
      },
    };
  if (previous)
    return {
      origin,
      next,
      before: {
        segments: [
          { status: 'active', location: zoneName(previous.from_thermal_zone) },
          { status: 'active', location: zoneName(origin) },
        ],
        changes: [previousDay],
      },
      after: {
        segments: [
          { status: 'active', location: zoneName(previous.from_thermal_zone) },
          { status: 'active', location: zoneName(origin) },
          added,
        ],
        changes: [previousDay, day],
      },
    };
  return {
    origin,
    next,
    before: {
      segments: [{ status: 'active', location: zoneName(origin) }],
      changes: [],
    },
    after: {
      segments: [{ status: 'active', location: zoneName(origin) }, added],
      changes: [day],
    },
  };
}

/** Whether a fresh read of the box holds a movement on that day to that zone. */
export function hasMovementOn(
  detail: BoxDetail,
  day: string,
  destinationId: number,
) {
  return detail.movements.some(
    (movement) =>
      parisMovementDay(movement.moved_at) === day &&
      movement.to_thermal_zone?.id === destinationId,
  );
}

/** Whether a fresh read of the box shows that movement on that day. */
export function movementIsOn(
  detail: BoxDetail,
  movementId: number,
  day: string,
) {
  return detail.movements.some(
    (movement) =>
      movement.id === movementId && parisMovementDay(movement.moved_at) === day,
  );
}

/** Today's Paris day: movements and their bounds use Europe/Paris. */
export function parisToday() {
  return parisMovementDay(new Date().toISOString()) ?? '';
}
