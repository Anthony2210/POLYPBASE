import type {
  BiologicalMeasurement,
  BoxDetail,
  BoxLocation,
  BoxMovement,
  OverviewBox,
  OverviewChartBatchBox,
  OverviewChartBatchResponse,
  OverviewMeasurementPoint,
  OverviewTemperaturePoint,
} from '../types';

import { addChartMonths, toChartDateString } from './chartWindow';

export type OverviewRange = { startDate: string; endDate: string };
export type OverviewHistoryState = {
  range: OverviewRange;
  measurements: OverviewMeasurementPoint[];
  locations: BoxLocation[];
  movements: BoxMovement[];
  temperatures: OverviewTemperaturePoint[];
  complete: boolean;
  loading: boolean;
  failedRange: OverviewRange | null;
};

export function overviewDefaultRange(today = new Date()): OverviewRange {
  return {
    startDate: toChartDateString(addChartMonths(today, -3)),
    endDate: toChartDateString(today),
  };
}

export function normalizeOverviewMeasurements(
  measurements: BiologicalMeasurement[],
): OverviewMeasurementPoint[] {
  return measurements
    .filter((point) => point.duplicate_of == null)
    .map((point) => ({
      date: point.measured_on,
      polyp_count: point.polyp_count,
      ephyrae_count: point.ephyrae_count,
      salinity_psu: point.salinity_psu,
      environment_source_box: point.environment_source_box,
      environment_locations: point.environment_locations,
      period_temperature: point.period_temperature,
    }))
    .sort((left, right) => left.date.localeCompare(right.date));
}

export function scopeOverviewTemperatures(
  box: OverviewBox,
): OverviewTemperaturePoint[] {
  const zone = box.thermal_zone;
  if (!zone) return [];
  const periods = (box.locations ?? []).filter(
    (location) => location.thermal_zone.id === zone.id,
  );
  // Initial values describe the current zone, unlike the box-scoped detail history.
  // Match the serializer's inclusive daily bounds; an unknown end proves only the start day.
  return (box.temperatures ?? [])
    .filter(
      (point) =>
        point.date <= box.history_end_date &&
        periods.some((location) => {
          const start = location.starts_at.slice(0, 10);
          const end = location.end_date_unknown
            ? start
            : (location.ends_at?.slice(0, 10) ?? box.history_end_date);
          return point.date >= start && point.date <= end;
        }),
    )
    .map((point) => ({ ...point, zone_id: zone.id, zone_name: zone.name }));
}

// Missing series make the projection incomplete; an empty series is valid coverage.
export function scopeOverviewBatchTemperatures(
  periods: OverviewChartBatchBox['temperature_periods'],
  seriesByZone: OverviewChartBatchResponse['temperatures_by_zone'],
): OverviewTemperaturePoint[] | null {
  const points = new Map<
    string,
    OverviewTemperaturePoint & { zone_id: number }
  >();
  for (const { zone_id, zone_name, start, end } of periods) {
    const series = seriesByZone[zone_id];
    if (!series) return null;
    for (const point of series) {
      if (point.date < start || point.date > end) continue;
      const key = `${point.date}:${zone_id}`;
      if (!points.has(key)) points.set(key, { ...point, zone_id, zone_name });
    }
  }
  return Array.from(points.values()).sort(
    (left, right) =>
      left.date.localeCompare(right.date) || left.zone_id - right.zone_id,
  );
}

// Only commit a wider range once its complete history has arrived.
export function createOverviewHistory(
  initial: OverviewHistoryState,
  loadedStart: string,
  load: () => Promise<BoxDetail>,
  publish: (state: OverviewHistoryState) => void,
) {
  let state = initial;
  let generation = 0;
  let active = true;
  let pending: Promise<BoxDetail> | null = null;
  function update(next: OverviewHistoryState) {
    state = next;
    publish(state);
  }
  return {
    async select(range: OverviewRange) {
      if (!active) return;
      const requestGeneration = ++generation;
      if (state.complete || range.startDate >= loadedStart) {
        update({ ...state, range, loading: false, failedRange: null });
        return;
      }
      update({ ...state, loading: true, failedRange: null });
      if (pending === null) pending = load();
      const request = pending;
      try {
        const detail = await request;
        if (!active || requestGeneration !== generation) return;
        // Complete refers to biology; detail temperatures remain limited to the server's 180-day window.
        update({
          ...state,
          range,
          measurements: normalizeOverviewMeasurements(
            detail.biological_measurements,
          ),
          locations: detail.locations,
          movements: detail.movements ?? [],
          temperatures: detail.temperature_history ?? [],
          complete: true,
          loading: false,
          failedRange: null,
        });
      } catch {
        if (!active || requestGeneration !== generation) return;
        update({ ...state, loading: false, failedRange: range });
      } finally {
        if (pending === request) pending = null;
      }
    },
    dispose() {
      active = false;
      generation += 1;
    },
  };
}
