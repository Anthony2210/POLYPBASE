import type { Translator } from '../i18n';
import type {
  TrendEvent,
  TrendLocation,
  TrendMeasurement,
  TrendPolypState,
} from '../components/BiologicalTrendChart';
import type {
  FamilyChartBox,
  FamilyChartsResponse,
  FamilySubcultureSnapshot,
  OverviewTemperaturePoint,
} from '../types';
import {
  applyHistoricalTransitions,
  projectBoxHistory,
  projectRecordedMovements,
} from './boxHistory';
import { formatDisplayDate } from './dateFormat';
import type { FamilySubculture } from './familyTimeline';
import { weeklyTrendTemperatures } from './historicalTemperature';
import { scopeOverviewBatchTemperatures } from './overviewHistory';
import { setpointTrendTemperatures } from './setpointTemperature';
import { fillTemplate } from './template';

export type FamilyChart = {
  box: FamilyChartBox;
  measurements: TrendMeasurement[];
  locations: TrendLocation[];
  events: TrendEvent[];
  // Daily aggregates of the zones the box occupied, foreign zones excluded.
  dailyTemperatures: OverviewTemperaturePoint[];
  temperatures: ReturnType<typeof chartTemperatures>;
};

function chartTemperatures(
  box: FamilyChartBox,
  daily: readonly OverviewTemperaturePoint[],
) {
  return [
    ...daily,
    ...weeklyTrendTemperatures(box.historical_temperatures),
    ...setpointTrendTemperatures(box.temperature_setpoints),
  ];
}

export type FamilyTemperaturePoint = { date: string; value: number };

function daysOf(start: string, end: string): string[] {
  const days: string[] = [];
  for (
    let time = Date.parse(`${start}T00:00:00Z`);
    time <= Date.parse(`${end}T00:00:00Z`);
    time += 86_400_000
  )
    days.push(new Date(time).toISOString().slice(0, 10));
  return days;
}

/**
 * One value per day and zone, from the points the card draws: a daily
 * aggregate first, then a week-precision historical reading, then the
 * setpoint fill. A day none of them covers stays a gap, so a probe outage and
 * an inactive period break the curve. 0 °C is a value.
 */
export function familyTemperatureSeries(
  chart: FamilyChart,
): FamilyTemperaturePoint[] {
  const points: FamilyTemperaturePoint[] = chart.dailyTemperatures.map(
    (point) => ({ date: point.date, value: point.average_temperature_c }),
  );
  const covered = new Set(points.map((point) => point.date));
  for (const kind of ['historical_weekly', 'zone_setpoint'] as const) {
    const added = new Set<string>();
    for (const point of chart.temperatures) {
      if (!('week' in point) || point.source_kind !== kind) continue;
      for (const day of daysOf(point.week.start, point.week.end)) {
        if (covered.has(day)) continue;
        added.add(day);
        points.push({ date: day, value: point.average_temperature_c });
      }
    }
    for (const day of added) covered.add(day);
  }
  return points.sort((left, right) => left.date.localeCompare(right.date));
}

/** The subculture diamonds a mother's card draws, one per date. */
function subcultureEvents(
  subcultures: readonly FamilySubculture[],
  snapshots: readonly FamilySubcultureSnapshot[],
  codes: ReadonlyMap<number, string>,
  t: Translator,
): TrendEvent[] {
  const singleByDate = new Map<string, FamilySubcultureSnapshot | null>();
  for (const snapshot of snapshots) {
    const date = snapshot.effective_date;
    singleByDate.set(date, singleByDate.has(date) ? null : snapshot);
  }
  // The pick target represents the day, not a combination of its operations.
  return subcultures.map((subculture) => ({
    id: subculture.id,
    kind: 'subculture',
    date: subculture.date,
    title: t('subcultureEvent'),
    subculture: {
      before: singleByDate.get(subculture.date)?.polyp_count_before ?? null,
      after: singleByDate.get(subculture.date)?.polyp_count_after ?? null,
      daughters: subculture.daughters
        .map(({ id, allocatedPolyps }) => ({
          code: codes.get(id) ?? '',
          allocatedPolyps,
        }))
        .filter((daughter) => daughter.code !== ''),
    },
    detailLines: [
      { label: t('commonDate'), value: formatDisplayDate(subculture.date) },
      ...subculture.daughters.map(({ id, allocatedPolyps }) => ({
        label: codes.get(id) ?? '',
        // INVARIANT: An unknown allocation is never shown as 0.
        value:
          allocatedPolyps == null
            ? t('familyCountUnknown')
            : fillTemplate(t('subcultureAvailablePolyps'), {
                count: String(allocatedPolyps),
              }),
      })),
    ],
  }));
}

/** Map one charts payload box to BiologicalTrendChart inputs, as the Overview does. */
export function buildFamilyChart(
  box: FamilyChartBox,
  temperaturesByZone: FamilyChartsResponse['temperatures_by_zone'],
  extraEvents: readonly TrendEvent[],
  t: Translator,
): FamilyChart {
  const daily =
    scopeOverviewBatchTemperatures(
      box.temperature_periods,
      temperaturesByZone,
    ) ?? [];
  return {
    box,
    measurements: box.measurements.map((point) => ({
      id: point.date,
      date: point.date,
      polypCount: point.polyp_count,
      polypCountEstimated: point.polyp_count_estimated,
      ephyraeCount: point.ephyrae_count,
      ephyraeCountEstimated: point.ephyrae_count_estimated,
      salinity: point.salinity_psu,
      periodTemperature: point.period_temperature,
    })),
    locations: (box.locations ?? []).map((location) => ({
      id: location.id,
      zoneId: location.thermal_zone.id,
      name: location.thermal_zone.name,
      startsAt: location.starts_at,
      endsAt: location.ends_at,
      endDateUnknown: location.end_date_unknown,
    })),
    events: [
      ...applyHistoricalTransitions(
        [
          ...projectRecordedMovements(box.movements ?? [], t),
          ...projectBoxHistory(box.lifecycle_events ?? [], [], [], t).events,
        ],
        box.historical_transitions ?? [],
        t,
      ),
      ...extraEvents,
    ],
    dailyTemperatures: daily,
    temperatures: chartTemperatures(box, daily),
  };
}

/** Individual cards add mother states without changing the overlaid series. */
export function buildFamilyCardChart(
  box: FamilyChartBox,
  temperaturesByZone: FamilyChartsResponse['temperatures_by_zone'],
  subcultures: readonly FamilySubculture[],
  codes: ReadonlyMap<number, string>,
  t: Translator,
): FamilyChart & { polypStates: TrendPolypState[] } {
  const snapshots = box.subcultures ?? [];
  const chart = buildFamilyChart(
    box,
    temperaturesByZone,
    subcultureEvents(subcultures, snapshots, codes, t),
    t,
  );
  return {
    ...chart,
    measurements: chart.measurements.map((point, index) => ({
      ...point,
      timelineOrder: box.measurements[index].state_sequence ?? 0,
    })),
    polypStates: snapshots.flatMap((snapshot): TrendPolypState[] => {
      const before = snapshot.polyp_count_before;
      const after = snapshot.polyp_count_after;
      if (after == null) return [];
      return [
        {
          id: `subculture:${snapshot.id}`,
          date: snapshot.effective_date,
          kind: 'subculture',
          timelineOrder: snapshot.state_sequence ?? 0,
          polypCount: after,
          polypCountBefore: before,
          title: t('subcultureEvent'),
          subculture: { before, after, daughters: [] },
        },
      ];
    }),
  };
}
