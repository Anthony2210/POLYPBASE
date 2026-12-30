import { ApiError, apiGetResource } from '../api/client';
import type { StatusTimelineData } from '../components/StatusTimeline';
import type { Translator } from '../i18n';
import { formatDisplayDate } from './dateFormat';

/**
 * Client for the inactive-status repair routes. Django plans every repair; this
 * module only reads its list and previews and turns them into timelines and
 * sentences. It never decides whether a repair is possible.
 */

export type InactiveStatusRepairOperation =
  | 'cancel_deactivation'
  | 'cancel_pair'
  | 'qualify_active'
  | 'extend_to_date';

const OPERATIONS: readonly InactiveStatusRepairOperation[] = [
  'cancel_deactivation',
  'cancel_pair',
  'qualify_active',
  'extend_to_date',
];

export type InactiveStatusRepairEvent = {
  audit_id: number;
  transition: string;
  date: string;
  operations: InactiveStatusRepairOperation[];
};

export type InactiveStatusRepairSelection =
  | { operation: 'cancel_deactivation' | 'cancel_pair'; stop_audit_id: number }
  | { operation: 'extend_to_date'; stop_audit_id: number; end_on: string }
  | { operation: 'qualify_active'; stop_audit_id: number; zone_id: number };

type RepairLocation = { id: number; name: string } | null;

type RepairState = {
  status: string;
  location: RepairLocation;
  deactivated_on: string | null;
};

type RepairMovement = {
  id: number;
  kind: string;
  date: string;
  from_location: RepairLocation;
  to_location: RepairLocation;
};

export type InactiveStatusRepairPreview = {
  box_id: number;
  operation: InactiveStatusRepairOperation;
  stop_audit_id: number;
  fingerprint: string;
  status: { before: RepairState; after: RepairState };
  events: {
    audit_id: number;
    transition: string;
    at: string | null;
    effect: 'removed' | 'changed';
    after: { transition: string; at: string | null } | null;
  }[];
  periods: {
    effect: 'created' | 'removed' | 'changed';
    before: { location: RepairLocation } | null;
    after: { location: RepairLocation } | null;
  }[];
  movements: {
    role: 'reactivation' | 'next_departure';
    effect: string;
    before: RepairMovement | null;
    after: RepairMovement | null;
  }[];
};

export type InactiveStatusRepairReceipt = {
  receipt_id: number;
  operation: InactiveStatusRepairOperation;
  stop_audit_id: number;
  fingerprint: string;
  replayed: boolean;
};

export type InactiveStatusRepairApplyPayload = InactiveStatusRepairSelection & {
  expected_fingerprint: string;
};

export type InactiveStatusRepairRefusal = {
  code: string;
  status: number;
  facts: Record<string, unknown>;
};

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isOperation(value: unknown): value is InactiveStatusRepairOperation {
  return OPERATIONS.includes(value as InactiveStatusRepairOperation);
}

export function repairsPath(boxId: number) {
  return `/api/boxes/${boxId}/inactive-status-repairs/`;
}

/** Lifecycle events the server can repair today, keyed by their audit ID. */
export function parseRepairList(text: string): InactiveStatusRepairEvent[] {
  const response: unknown = JSON.parse(text);
  if (!isRecord(response) || !Array.isArray(response.results))
    throw new Error('Invalid inactive status repair list.');
  return response.results.flatMap((row: unknown) => {
    if (
      !isRecord(row) ||
      !Number.isSafeInteger(row.audit_id) ||
      typeof row.transition !== 'string' ||
      typeof row.date !== 'string' ||
      !ISO_DAY.test(row.date) ||
      !Array.isArray(row.operations)
    )
      throw new Error('Invalid inactive status repair event.');
    const operations = row.operations.filter(isOperation);
    return operations.length
      ? [
          {
            audit_id: row.audit_id as number,
            transition: row.transition,
            date: row.date,
            operations,
          },
        ]
      : [];
  });
}

function parsePreview(
  text: string,
  selection: InactiveStatusRepairSelection,
  boxId: number,
): InactiveStatusRepairPreview {
  const preview: unknown = JSON.parse(text);
  if (
    !isRecord(preview) ||
    preview.box_id !== boxId ||
    preview.operation !== selection.operation ||
    preview.stop_audit_id !== selection.stop_audit_id ||
    typeof preview.fingerprint !== 'string' ||
    !/^[0-9a-f]{64}$/.test(preview.fingerprint) ||
    !isRecord(preview.status) ||
    !isRecord(preview.status.before) ||
    !isRecord(preview.status.after) ||
    !Array.isArray(preview.events) ||
    !Array.isArray(preview.periods) ||
    !Array.isArray(preview.movements)
  )
    throw new Error('Invalid inactive status repair preview.');
  return preview as unknown as InactiveStatusRepairPreview;
}

export function selectionKey(selection: InactiveStatusRepairSelection) {
  if (selection.operation === 'extend_to_date')
    return `${selection.operation}:${selection.end_on}`;
  if (selection.operation === 'qualify_active')
    return `${selection.operation}:${selection.zone_id}`;
  return selection.operation;
}

/** Read-only preview of one exact selection; the server writes nothing. */
export async function fetchRepairPreview(
  boxId: number,
  selection: InactiveStatusRepairSelection,
  signal: AbortSignal,
) {
  const query = new URLSearchParams({
    stop_audit_id: String(selection.stop_audit_id),
    operation: selection.operation,
  });
  if (selection.operation === 'extend_to_date')
    query.set('end_on', selection.end_on);
  if (selection.operation === 'qualify_active')
    query.set('zone_id', String(selection.zone_id));
  const text = await apiGetResource(
    `${repairsPath(boxId)}preview/?${query.toString()}`,
    { signal },
  );
  return parsePreview(text, selection, boxId);
}

/** The server's refusal code and dated facts, or null for any other failure. */
export function parseRepairRefusal(
  error: unknown,
): InactiveStatusRepairRefusal | null {
  if (!(error instanceof ApiError)) return null;
  let data = error.data;
  if (typeof data === 'string') {
    try {
      data = JSON.parse(data);
    } catch {
      return null;
    }
  }
  if (!isRecord(data) || typeof data.code !== 'string') return null;
  const { code, detail: _detail, ...facts } = data;
  return { code, status: error.status, facts };
}

/** The Paris calendar day of a server instant, as the API dates its events. */
export function parisDay(instant: string | null | undefined) {
  if (!instant) return null;
  const value = new Date(instant);
  if (!Number.isFinite(value.getTime())) return null;
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Paris',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(value);
}

type RepairTimeline = StatusTimelineData;

function priorLocation(preview: InactiveStatusRepairPreview | null) {
  const period = preview?.periods.find((row) => row.effect === 'changed');
  return period?.before?.location?.name ?? null;
}

function stopDay(
  event: InactiveStatusRepairEvent,
  preview: InactiveStatusRepairPreview | null,
) {
  const stop = preview?.events.find(
    (row) => row.audit_id === event.audit_id && row.at,
  );
  return parisDay(stop?.at) ?? event.date;
}

export function reactivationMovement(preview: InactiveStatusRepairPreview) {
  return preview.movements.find((row) => row.role === 'reactivation') ?? null;
}

/** Stopped then restarted: the timeline of today and the one without the gap. */
export function pairTimelines(
  event: InactiveStatusRepairEvent,
  preview: InactiveStatusRepairPreview,
): { today: RepairTimeline; after: RepairTimeline } {
  const first = priorLocation(preview);
  const restart = reactivationMovement(preview);
  const today: RepairTimeline = {
    segments: [
      { status: 'active', location: first },
      { status: 'stopped' },
      {
        status: 'active',
        location: restart?.before?.to_location?.name ?? null,
      },
    ],
    changes: [stopDay(event, preview), restart?.before?.date ?? null],
  };
  const move =
    restart?.effect === 'reclassified' && restart.after ? restart.after : null;
  const after: RepairTimeline = move
    ? {
        segments: [
          { status: 'active', location: move.from_location?.name ?? first },
          { status: 'active', location: move.to_location?.name ?? null },
        ],
        changes: [move.date],
      }
    : {
        segments: [
          {
            status: 'active',
            location: preview.status.after.location?.name ?? first,
          },
        ],
        changes: [],
      };
  return { today, after };
}

/** Still inactive: today, before any preview has named the location. */
export function inactiveTodayTimeline(
  event: InactiveStatusRepairEvent,
  preview: InactiveStatusRepairPreview | null,
): RepairTimeline {
  return {
    segments: [
      { status: 'active', location: priorLocation(preview) },
      { status: 'stopped' },
    ],
    changes: [stopDay(event, preview)],
  };
}

export function keepActiveTimeline(
  preview: InactiveStatusRepairPreview | null,
  fallback: string | null,
): RepairTimeline {
  return {
    segments: [
      {
        status: 'active',
        location: preview?.status.after.location?.name ?? fallback,
      },
    ],
    changes: [],
  };
}

/** The end date is the last tracked day, never the following midnight. */
export function laterStopTimeline(
  preview: InactiveStatusRepairPreview | null,
  fallback: string | null,
): RepairTimeline {
  return {
    segments: [
      { status: 'active', location: priorLocation(preview) ?? fallback },
      { status: 'stopped' },
    ],
    changes: [preview?.status.after.deactivated_on ?? null],
  };
}

export function classifiedTimelines(
  event: InactiveStatusRepairEvent,
  preview: InactiveStatusRepairPreview | null,
): { today: RepairTimeline; after: RepairTimeline } {
  const qualified = preview?.events.find(
    (row) => row.audit_id === event.audit_id,
  );
  return {
    today: {
      segments: [{ status: 'unknown' }, { status: 'stopped' }],
      changes: [event.date],
    },
    after: {
      segments: [
        { status: 'unknown' },
        {
          status: 'active',
          location: preview?.status.after.location?.name ?? null,
        },
      ],
      // INVARIANT: Only the preview proves the day the box becomes active (the
      // service starts it on the qualification day); none without a preview.
      changes: [parisDay(qualified?.after?.at)],
    },
  };
}

function day(value: unknown) {
  return typeof value === 'string' && ISO_DAY.test(value)
    ? formatDisplayDate(value)
    : null;
}

function fact(facts: Record<string, unknown>, key: string, field: string) {
  const value = facts[key];
  return isRecord(value) ? day(value[field]) : null;
}

/** One plain sentence per refusal, with the blocking fact and its date. */
export function repairRefusalMessage(
  refusal: InactiveStatusRepairRefusal | null,
  t: Translator,
): string {
  if (!refusal) return t('commonRequestFailed');
  const { code, facts } = refusal;
  const withDate = (
    key: Parameters<Translator>[0],
    date: string | null,
    fallback: Parameters<Translator>[0],
  ) => (date ? t(key).replace('{date}', date) : t(fallback));
  switch (code) {
    case 'inactive_repair_forbidden':
      return t('boxLifecycleRepairForbidden');
    case 'inactive_repair_not_found':
      return t('boxLifecycleRepairNotFoundError');
    case 'inactive_repair_invalid':
      return t('boxLifecycleRepairInvalidError');
    case 'inactive_repair_zone_invalid':
      return t('boxLifecycleRepairZoneInvalidError');
    case 'inactive_repair_end_invalid': {
      const stopped = day(facts.stopped_on);
      const latest = day(facts.latest_end_on);
      return stopped && latest
        ? t('boxLifecycleRepairEndInvalidError')
            .replace('{stoppedOn}', stopped)
            .replace('{latestOn}', latest)
        : t('boxLifecycleRepairInvalidError');
    }
    case 'box_transferred':
      return t('boxInfoTransferred');
    case 'inactive_repair_merged':
      return t('boxLifecycleRepairMergedError');
    case 'inactive_repair_unproven':
      return t('boxLifecycleRepairUnprovenError');
    case 'inactive_repair_stale':
      return t('boxLifecycleRepairStaleError');
    case 'inactive_repair_pair_required':
      return withDate(
        'boxLifecycleRepairPairRequiredError',
        fact(facts, 'blocking_event', 'date'),
        'boxLifecycleRepairUnprovenError',
      );
    case 'inactive_repair_movement_conflict':
      return withDate(
        'boxLifecycleRepairMovementConflictError',
        fact(facts, 'blocking_movement', 'date'),
        'boxLifecycleRepairUnprovenError',
      );
    case 'box_movement_week_conflict':
      return withDate(
        'boxLifecycleRepairWeekConflictError',
        day(facts.iso_week_start),
        'boxLifecycleRepairUnprovenError',
      );
    case 'inactive_repair_historical_movement':
      return withDate(
        'boxLifecycleRepairHistoricalMovementError',
        fact(facts, 'blocking_historical_movement', 'week_start'),
        'boxLifecycleRepairUnprovenError',
      );
    case 'inactive_repair_record_conflict':
      return withDate(
        'boxLifecycleRepairRecordConflictError',
        fact(facts, 'blocking_record', 'date'),
        'boxLifecycleRepairUnprovenError',
      );
    case 'inactive_repair_transplant_conflict':
      return withDate(
        'boxLifecycleRepairTransplantConflictError',
        fact(facts, 'blocking_transplant', 'date'),
        'boxLifecycleRepairUnprovenError',
      );
    default:
      return t('commonRequestFailed');
  }
}
