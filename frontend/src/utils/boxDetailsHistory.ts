import type { Language, Translator } from '../i18n';
import type { BoxHistoryState } from '../hooks/useBoxHistory';
import type {
  BiologicalMeasurement,
  BoxLocation,
  IncomingSubculture,
} from '../types';
import type { BiologicalTimelineEntry } from './biologicalTimeline';
import type { InactiveStatusRepairEvent } from './inactiveStatusRepair';
import {
  establishedHistoryWeek,
  historicalTransitionInterval,
  historicalTransitionOf,
  historyKindLabel,
  historyReconstructionNote,
  historyTimelineEntries,
  historyWeekInterval,
  historyWeekLabel,
  isUnconfirmedHistoryTransition,
  lastTrackedDay,
  potentialTransitionNote,
  potentialTransitionOriginWeek,
  type HistoryEvent,
} from './boxHistory';
import { formatReadableUserIdentity } from './userIdentity';

type SubcultureTarget = { id: number; code: string; count: number | null };

type Row = {
  id: string;
  orderDate: string;
  timestamp?: string | null;
  sequence?: number | null;
  years: string[];
  dateTime?: string;
  dateLabel?: string;
  /**
   * Monday of the first week to Sunday of the last, shown instead of
   * dateLabel, which screen readers still read in full.
   */
  dateRange?: { start: string; end: string };
  author: string;
  note: string;
  searchable: string[];
};

export type BoxDetailsRow = Row &
  (
    | { kind: 'record'; record: BiologicalMeasurement }
    | {
        kind: 'move';
        eventKind: HistoryEvent['kind'];
        eventLabel: string;
        from?: string;
        to?: string;
        correctionId?: number;
        /** A recorded ordinary or unclassified movement, the only kinds the server removes. */
        removalId?: number;
        /** The lifecycle audit the server can repair, offered to Admins on desktop. */
        repairAuditId?: number;
        context?: string;
        observationAnchor?: boolean;
        /** A reconstructed movement: its day is only known within dateRange. */
        estimatedDate?: boolean;
      }
    | {
        kind: 'subculture';
        direction: 'incoming' | 'outgoing';
        targets: SubcultureTarget[];
      }
  );

function dated(date: string) {
  return { orderDate: date, years: [date.slice(0, 4)], dateTime: date };
}

function movementDate(event: HistoryEvent, t: Translator) {
  const trackedDay = lastTrackedDay(event);
  if (trackedDay)
    return { ...dated(trackedDay), timestamp: event.occurred_at ?? undefined };
  if (event.temporal_precision === 'exact' && event.occurred_at) {
    const date = new Intl.DateTimeFormat('sv-SE', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(event.occurred_at));
    return {
      ...dated(date),
      dateTime: event.occurred_at,
      timestamp: event.occurred_at,
    };
  }
  const transition = historicalTransitionOf(event);
  if (transition) {
    return {
      orderDate: transition.destination_observation.week_start,
      years: [
        String(transition.origin_observation.iso_year),
        String(transition.destination_observation.iso_year),
      ],
      dateLabel: historicalTransitionInterval(transition, t),
      dateRange: {
        start: historyWeekInterval(
          transition.origin_observation.iso_year,
          transition.origin_observation.iso_week,
        ).start,
        end: historyWeekInterval(
          transition.destination_observation.iso_year,
          transition.destination_observation.iso_week,
        ).end,
      },
    };
  }
  if (
    event.temporal_precision === 'iso_week' &&
    event.iso_year != null &&
    event.iso_week != null
  ) {
    const week =
      event.kind === 'historical_reconstruction'
        ? establishedHistoryWeek(event)
        : historyWeekInterval(event.iso_year, event.iso_week);
    if (week)
      return {
        orderDate: week.start,
        years: [String(event.iso_year)],
        dateLabel: historyWeekLabel(event, t),
      };
  }
  return { orderDate: '', years: [], dateLabel: t('historyUnresolved') };
}

function lifecycleAuditId(event: HistoryEvent) {
  const id = event.evidence?.audit_id;
  return event.provenance === 'lifecycle_audit' && Number.isSafeInteger(id)
    ? (id as number)
    : null;
}

function moveRows(
  history: BoxHistoryState,
  locations: BoxLocation[],
  language: Language,
  t: Translator,
  repairs: ReadonlyMap<number, InactiveStatusRepairEvent>,
): BoxDetailsRow[] {
  const repairOf = (event: HistoryEvent) => {
    const id = lifecycleAuditId(event);
    return id == null ? undefined : repairs.get(id);
  };
  // A classified-inactive event stays hidden unless the server can repair it.
  const isRepairableClassification = (event: HistoryEvent) =>
    event.kind === 'qualification' &&
    repairOf(event)?.operations.includes('qualify_active') === true;
  const initial = history.startingLocation;
  const assignments =
    initial?.represented_movement_id == null
      ? []
      : history.events.filter(
          (event) =>
            event.kind === 'initial_location' &&
            event.provenance === 'box_movement' &&
            event.recorded_movement_id === initial.represented_movement_id,
        );
  const assignment = assignments.length === 1 ? assignments[0] : undefined;
  const correctionId = (event: HistoryEvent | undefined) =>
    event?.can_correct ? (event.recorded_movement_id ?? undefined) : undefined;
  const removalId = (event: HistoryEvent) =>
    event.provenance === 'box_movement' &&
    event.can_correct &&
    (event.kind === 'ordinary' || event.kind === 'unclassified')
      ? (event.recorded_movement_id ?? undefined)
      : undefined;
  const rows: BoxDetailsRow[] = historyTimelineEntries(
    history.events,
    history.candidates ?? [],
    locations,
    history.assessments,
    history.historicalTransitions,
  )
    .filter(
      (event) =>
        event.id !== assignment?.id &&
        (isRepairableClassification(event) ||
          !(
            event.provenance === 'lifecycle_audit' &&
            (event.kind === 'qualification' ||
              (event.temporal_precision === 'unresolved' &&
                (event.kind === 'reactivation' ||
                  (event.kind === 'deactivation' && !event.from_thermal_zone))))
          )),
    )
    .map((event): BoxDetailsRow => {
      const repair = repairOf(event);
      if (isRepairableClassification(event) && repair)
        return {
          ...dated(repair.date),
          id: `move:${event.id}`,
          kind: 'move',
          eventKind: event.kind,
          eventLabel: t('boxLifecycleRepairClassifiedEvent'),
          author: formatReadableUserIdentity(event.actor),
          note: event.notes,
          searchable: [],
          repairAuditId: repair.audit_id,
        };
      const from = event.from_thermal_zone?.name;
      const to = event.to_thermal_zone?.name;
      const potential = isUnconfirmedHistoryTransition(event);
      const context =
        event.kind === 'historical_reconstruction'
          ? historyReconstructionNote(event, language, t)
          : potential
            ? potentialTransitionNote(event, locations, t)
            : event.temporal_precision === 'iso_week'
              ? t('historyWeekOnly')
              : undefined;
      const date = movementDate(event, t);
      if (potential && potentialTransitionOriginWeek(event, locations)) {
        date.dateLabel = undefined;
        date.dateRange = undefined;
      }
      const estimatedDate = !potential && date.dateRange != null;
      return {
        ...date,
        id: `move:${event.id}`,
        kind: 'move',
        eventKind: event.kind,
        eventLabel: potential
          ? t('historyPotentialMovement')
          : estimatedDate || ['ordinary', 'unclassified'].includes(event.kind)
            ? t('movementEvent')
            : historyKindLabel(event, t),
        from,
        to,
        author: formatReadableUserIdentity(event.actor),
        note: event.notes,
        searchable: [from ?? '', to ?? ''],
        correctionId: correctionId(event),
        removalId: removalId(event),
        repairAuditId:
          event.kind === 'deactivation' ? repair?.audit_id : undefined,
        context,
        estimatedDate: estimatedDate || undefined,
      };
    });
  if (initial) {
    rows.push({
      ...(initial.observed_on != null
        ? dated(initial.observed_on)
        : {
            orderDate: historyWeekInterval(initial.iso_year, initial.iso_week)
              .start,
            years: [String(initial.iso_year)],
            dateLabel: historyWeekLabel(initial, t),
          }),
      id: 'starting-location',
      kind: 'move',
      eventKind: 'initial_location',
      eventLabel: t('historyStartingLocation'),
      observationAnchor: !assignment,
      to: initial.thermal_zone.name,
      author: formatReadableUserIdentity(assignment?.actor),
      note: assignment?.notes ?? '',
      searchable: [initial.thermal_zone.name],
      correctionId: correctionId(assignment),
    });
  }
  return rows;
}

export function buildBoxDetailsRows({
  measurements,
  timeline = [],
  incoming = [],
  history,
  locations,
  language,
  t,
  repairs = new Map(),
}: {
  measurements: BiologicalMeasurement[];
  timeline?: readonly BiologicalTimelineEntry[];
  incoming?: readonly IncomingSubculture[];
  history: BoxHistoryState;
  locations: BoxLocation[];
  language: Language;
  t: Translator;
  repairs?: ReadonlyMap<number, InactiveStatusRepairEvent>;
}): BoxDetailsRow[] {
  const rows = new Map<string, BoxDetailsRow>();
  const sequences = new Map(
    timeline
      .filter((entry) => entry.kind === 'measurement')
      .map((entry) => [entry.id, entry.state_sequence]),
  );
  for (const record of measurements) {
    if (record.duplicate_of != null) continue;
    const id = `record:${record.id}`;
    rows.set(id, {
      ...dated(record.measured_on),
      id,
      kind: 'record',
      record,
      timestamp: record.created_at,
      sequence: sequences.get(record.id),
      author: formatReadableUserIdentity(record.user_identity),
      note: record.notes ?? '',
      searchable:
        record.environment_locations?.map(
          ({ thermal_zone }) => thermal_zone.name,
        ) ?? [],
    });
  }
  function addSubculture(
    entry: Pick<
      BiologicalTimelineEntry,
      | 'effective_date'
      | 'timestamp'
      | 'state_sequence'
      | 'user_identity'
      | 'notes'
    >,
    direction: 'incoming' | 'outgoing',
    eventId: number,
    targets: SubcultureTarget[],
  ) {
    const id = `subculture:${direction}:${eventId}`;
    const previous = rows.get(id);
    rows.set(id, {
      ...dated(entry.effective_date),
      id,
      kind: 'subculture',
      direction,
      targets,
      timestamp: entry.timestamp,
      // The incoming entry and the timeline initialization collapse on one row;
      // keep the state_sequence the timeline carries instead of overwriting it.
      sequence: entry.state_sequence ?? previous?.sequence ?? null,
      author: formatReadableUserIdentity(entry.user_identity),
      note: entry.notes ?? '',
      searchable: targets.map(({ code }) => code),
    });
  }
  for (const entry of timeline) {
    if (entry.kind === 'subculture') {
      const targets = entry.allocations?.length
        ? [...entry.allocations]
            .sort((a, b) => a.position - b.position)
            .map((child) => ({
              id: child.child_box_id,
              code: child.child_global_code,
              count: child.allocated_polyps,
            }))
        : (entry.children ?? []).map((child) => ({
            id: child.id,
            code: child.global_code,
            count: null,
          }));
      addSubculture(entry, 'outgoing', entry.id, targets);
    } else if (
      entry.kind === 'subculture_initialization' &&
      entry.event_id != null &&
      entry.parent
    ) {
      addSubculture(entry, 'incoming', entry.event_id, [
        {
          id: entry.parent.id,
          code: entry.parent.global_code,
          count: entry.allocated_polyps ?? null,
        },
      ]);
    }
  }
  for (const entry of incoming) {
    addSubculture(entry, 'incoming', entry.id, [
      {
        id: entry.parent.id,
        code: entry.parent.global_code,
        count: entry.allocated_polyps,
      },
    ]);
  }
  for (const row of moveRows(history, locations, language, t, repairs))
    rows.set(row.id, row);
  return [...rows.values()].sort(
    (a, b) =>
      b.orderDate.localeCompare(a.orderDate) ||
      (b.sequence ?? 0) - (a.sequence ?? 0) ||
      (Date.parse(b.timestamp ?? '') || 0) -
        (Date.parse(a.timestamp ?? '') || 0) ||
      a.id.localeCompare(b.id),
  );
}
