import { ApiError, apiGetResource } from '../api/client';
import type { StatusTimelineData } from '../components/StatusTimeline';
import type { Translator } from '../i18n';
import type { BoxDetail, BoxMovement } from '../types';
import { movementKindKey } from './boxMovementCorrection';
import { formatDisplayDate } from './dateFormat';
import type { InactiveStatusRepairRefusal } from './inactiveStatusRepair';

/**
 * Client for the Admin movement removal routes. Django plans every removal:
 * this module reads its preview and turns it into two timelines and one
 * sentence. It never decides whether a movement can be removed, which
 * movements go together or where the box is afterwards.
 */

export type RemovalLocation = { id: number; name: string } | null;

export type RemovedMovement = {
  id: number;
  role: 'selected' | 'return_to_same_location';
  kind: string;
  moved_at: string;
  date: string;
  from_location: RemovalLocation;
  to_location: RemovalLocation;
  note: string;
};

export type MovementRemovalPreview = {
  box_id: number;
  movement_id: number;
  fingerprint: string;
  removed_movements: RemovedMovement[];
  removed_together: boolean;
  next_movement:
    | (Omit<RemovedMovement, 'role' | 'from_location'> & {
        role: 'next_departure';
        effect: 'origin_changed' | 'relinked';
        from_location: { before: RemovalLocation; after: RemovalLocation };
      })
    | null;
  current_location: {
    before: RemovalLocation;
    after: RemovalLocation;
    changed: boolean;
  };
  periods: {
    effect: 'changed' | 'removed';
    before: { location: RemovalLocation } | null;
    after: { location: RemovalLocation } | null;
  }[];
  deactivation_kept: {
    audit_id: number;
    transition: string | null;
    date: string;
  } | null;
};

export type MovementRemovalReceipt = {
  box_id: number;
  movement_ids: number[];
  audit_ids: number[];
  fingerprint: string;
  current_location_changed: boolean;
  replayed: boolean;
};

export type MovementRemovalPayload = {
  expected_fingerprint: string;
  reason: string;
};

/**
 * A request sent without a known result, with the preview it was built from:
 * a retry shows that plan and resends that request, never a fresh one.
 */
export type MovementRemovalAttempt = {
  payload: MovementRemovalPayload;
  preview: MovementRemovalPreview;
};

export const MOVEMENT_REMOVAL_REASON_MAX_LENGTH = 240;

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** One removal, scoped to its institution, box and movement. */
export function removalKey(request: {
  organizationId: number;
  boxId: number;
  movementId: number;
}) {
  return `${request.organizationId}:${request.boxId}:${request.movementId}`;
}

export function removalPath(boxId: number, movementId: number) {
  return `/api/boxes/${boxId}/movements/${movementId}/removal/`;
}

function isRemovedMovement(value: unknown): value is RemovedMovement {
  return (
    isRecord(value) &&
    Number.isSafeInteger(value.id) &&
    typeof value.date === 'string' &&
    ISO_DAY.test(value.date)
  );
}

function parsePreview(
  text: string,
  boxId: number,
  movementId: number,
): MovementRemovalPreview {
  const preview: unknown = JSON.parse(text);
  if (
    !isRecord(preview) ||
    preview.box_id !== boxId ||
    preview.movement_id !== movementId ||
    typeof preview.fingerprint !== 'string' ||
    !/^[0-9a-f]{64}$/.test(preview.fingerprint) ||
    !Array.isArray(preview.removed_movements) ||
    !preview.removed_movements.length ||
    !preview.removed_movements.every(isRemovedMovement) ||
    preview.removed_movements[0].id !== movementId ||
    typeof preview.removed_together !== 'boolean' ||
    !isRecord(preview.current_location) ||
    !Array.isArray(preview.periods) ||
    (preview.next_movement !== null &&
      !(
        isRemovedMovement(preview.next_movement) &&
        isRecord(preview.next_movement.from_location)
      ))
  )
    throw new Error('Invalid movement removal preview.');
  return preview as unknown as MovementRemovalPreview;
}

/** Read-only preview of removing one movement; the server writes nothing. */
export async function fetchRemovalPreview(
  boxId: number,
  movementId: number,
  signal: AbortSignal,
) {
  const text = await apiGetResource(
    `${removalPath(boxId, movementId)}preview/`,
    { signal },
  );
  return parsePreview(text, boxId, movementId);
}

/**
 * Whether an apply failed without a readable answer from Django: no response,
 * a timeout, a server error or an answer that is not a receipt. The removal
 * may then have been written, so the result is unknown, never a failure.
 */
export function isUnknownRemovalResult(error: unknown) {
  return (
    !(error instanceof ApiError) || error.status >= 500 || error.status === 408
  );
}

/** Whether a receipt confirms the removal of this movement from this box. */
export function isRemovalReceipt(
  receipt: unknown,
  boxId: number,
  movementId: number,
) {
  return (
    isRecord(receipt) &&
    receipt.box_id === boxId &&
    Array.isArray(receipt.movement_ids) &&
    receipt.movement_ids.includes(movementId)
  );
}

/** Whether a fresh read of the box no longer holds the movement. */
export function movementIsGone(
  detail: BoxDetail,
  boxId: number,
  movementId: number,
) {
  return (
    detail.id === boxId &&
    Array.isArray(detail.movements) &&
    !detail.movements.some((movement) => movement.id === movementId)
  );
}

/** The location the box keeps over the removed span, as the server plans it. */
function keptLocation(preview: MovementRemovalPreview): RemovalLocation {
  const kept = preview.periods.find((row) => row.effect === 'changed');
  return kept?.after?.location ?? null;
}

const name = (location: RemovalLocation) => location?.name ?? null;

/**
 * Before and after, around the removed movements only: the location they
 * leave, the ones they remove and the next departure the server keeps.
 * Every location and date comes from the preview.
 */
export function removalTimelines(preview: MovementRemovalPreview): {
  before: StatusTimelineData;
  after: StatusTimelineData;
} {
  const [selected, ...together] = preview.removed_movements;
  const next = preview.next_movement;
  const stop = !next ? preview.deactivation_kept : null;
  const before: StatusTimelineData = {
    segments: [
      { status: 'active', location: name(selected.from_location) },
      { status: 'active', location: name(selected.to_location) },
    ],
    changes: [{ date: selected.date, removed: true }],
  };
  for (const movement of together) {
    before.segments.push({
      status: 'active',
      location: name(movement.to_location),
    });
    before.changes.push({ date: movement.date, removed: true });
  }
  const after: StatusTimelineData = {
    segments: [{ status: 'active', location: name(keptLocation(preview)) }],
    changes: [],
  };
  for (const timeline of [before, after]) {
    if (next) {
      timeline.segments.push({
        status: 'active',
        location: name(next.to_location),
      });
      timeline.changes.push(next.date);
    } else if (stop) {
      timeline.segments.push({ status: 'stopped' });
      timeline.changes.push(stop.date);
    }
  }
  return { before, after };
}

/** One sentence that says where the box is after the removal. */
export function removalOutcome(
  preview: MovementRemovalPreview,
  t: Translator,
): string | null {
  const missing = '—';
  if (preview.removed_together && preview.removed_movements[1])
    return t('movementRemovalPairSummary').replace(
      '{date}',
      formatDisplayDate(preview.removed_movements[1].date),
    );
  if (preview.current_location.changed)
    return t('movementRemovalLastSummary').replace(
      '{location}',
      name(preview.current_location.after) ?? missing,
    );
  const kept = name(keptLocation(preview)) ?? missing;
  if (preview.next_movement)
    return t('movementRemovalMiddleSummary')
      .replace('{location}', kept)
      .replace('{date}', formatDisplayDate(preview.next_movement.date))
      .replace('{next}', name(preview.next_movement.to_location) ?? missing);
  if (preview.deactivation_kept)
    return t('movementRemovalStopSummary')
      .replace('{location}', kept)
      .replace('{date}', formatDisplayDate(preview.deactivation_kept.date));
  return null;
}

function day(value: unknown) {
  return typeof value === 'string' && ISO_DAY.test(value)
    ? formatDisplayDate(value)
    : null;
}

function factDate(facts: Record<string, unknown>, key: string, field: string) {
  const value = facts[key];
  return isRecord(value) ? day(value[field]) : null;
}

/**
 * One plain sentence per refusal, with the blocking fact as the API names it:
 * its date, the kind of a blocking movement and the transition of a blocking
 * lifecycle event. A blocking movement is always named a movement.
 */
export function removalRefusalMessage(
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
  const movementDate = factDate(facts, 'blocking_movement', 'date');
  const blocking = isRecord(facts.blocking_movement)
    ? facts.blocking_movement
    : null;
  const kind =
    typeof blocking?.kind === 'string' && blocking.kind
      ? t(movementKindKey({ kind: blocking.kind } as BoxMovement))
      : null;
  const withKind = (key: Parameters<Translator>[0]) =>
    t(key)
      .replace('{date}', movementDate ?? '')
      .replace('{kind}', kind ?? '');
  switch (code) {
    case 'movement_removal_invalid':
      return t('movementRemovalInvalidError');
    case 'movement_removal_forbidden':
      return t('movementRemovalForbidden');
    case 'box_transferred':
      return t('boxInfoTransferred');
    case 'movement_removal_kind':
      return movementDate && kind
        ? withKind('movementRemovalKindDatedError')
        : t('movementRemovalKindError');
    case 'movement_removal_pair_kind':
      return movementDate && kind
        ? withKind('movementRemovalPairKindError')
        : t('movementRemovalKindError');
    case 'movement_period_unproven':
      return withDate(
        'movementRemovalUnprovenDatedError',
        movementDate,
        'movementRemovalUnprovenError',
      );
    case 'movement_lifecycle_barrier': {
      if (isRecord(facts.blocking_event)) {
        const transition = facts.blocking_event.transition;
        const [from, to] =
          typeof transition === 'string' ? transition.split('->') : [];
        return withDate(
          to === 'inactive'
            ? 'movementRemovalStopBarrierError'
            : from === 'inactive' && to === 'active'
              ? 'movementRemovalReactivationBarrierError'
              : 'movementRemovalLifecycleBarrierError',
          factDate(facts, 'blocking_event', 'date'),
          'movementRemovalLifecycleBarrierUndatedError',
        );
      }
      if (movementDate)
        return blocking?.kind === 'ordinary' || !kind
          ? withKind('movementRemovalMovementBarrierError')
          : withKind('movementRemovalMovementKindBarrierError');
      return t('movementRemovalLifecycleBarrierUndatedError');
    }
    case 'movement_lifecycle_unproven':
      return t('movementRemovalLifecycleUnprovenError');
    case 'movement_historical_evidence':
      return withDate(
        'movementRemovalHistoricalError',
        factDate(facts, 'blocking_historical_movement', 'week_start'),
        'movementRemovalHistoricalUndatedError',
      );
    case 'movement_removal_reference_unproven':
      return withDate(
        'movementRemovalReferenceDatedError',
        factDate(facts, 'blocking_event', 'date'),
        'movementRemovalReferenceError',
      );
    case 'movement_removal_location_hidden':
      return t('movementRemovalLocationHiddenError');
    case 'movement_destination_inactive': {
      const location = isRecord(facts.location) ? facts.location.name : null;
      return typeof location === 'string' && location
        ? t('movementRemovalDestinationInactiveError').replace(
            '{location}',
            location,
          )
        : t('movementRemovalDestinationInactiveUnnamedError');
    }
    case 'movement_removal_stale':
      return t('movementRemovalStaleError');
    default:
      return t('commonRequestFailed');
  }
}
