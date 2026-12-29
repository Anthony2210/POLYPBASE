import type { Translator } from '../i18n';
import type {
  TrendEvent,
  TrendLocation,
  TrendMeasurement,
} from '../components/BiologicalTrendChart';
import type {
  FamilyChartBox,
  FamilyChartsResponse,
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

/** The subculture diamonds a mother's card draws, one per date. */
export function subcultureEvents(
  subcultures: readonly FamilySubculture[],
  codes: ReadonlyMap<number, string>,
  t: Translator,
): TrendEvent[] {
  return subcultures.map((subculture) => ({
    id: subculture.id,
    kind: 'subculture',
    date: subculture.date,
    title: t('subcultureEvent'),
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
