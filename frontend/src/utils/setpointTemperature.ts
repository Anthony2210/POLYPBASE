import { apiGet } from '../api/client';
import type { BoxSetpointWeek, TemperatureDisplayBounds } from '../types';

const DAY_MS = 86_400_000;

// Never join the client's shared GET cache: the fill follows the chart's own
// cancellable lifetime, like the daily and weekly series.
export async function loadTemperatureSetpoints(
  boxId: number,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const response = await apiGet<{ results: BoxSetpointWeek[] }>(
    `/api/boxes/${boxId}/temperature-setpoints/`,
    { signal, cache: 'no-store' },
  );
  return response.results;
}

// Plot-ready weekly-shaped point carrying the zone setpoint. `date` only
// positions the marker (middle of the clipped run) and is never a day.
export type SetpointTrendTemperature = TemperatureDisplayBounds & {
  date: string;
  average_temperature_c: number;
  source_kind: 'zone_setpoint';
  zone_id: number;
  zone_name: string;
  week: {
    id: string;
    year: number;
    number: number;
    start: string;
    end: string;
    valueText: string;
  };
};

const DECIMAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

// Zero is a real setpoint. An invalid or missing value is dropped, never zero.
export function toSetpointTrendTemperature(
  point: BoxSetpointWeek,
): SetpointTrendTemperature | null {
  if (
    typeof point.temperature_c !== 'string' ||
    !DECIMAL.test(point.temperature_c.trim())
  )
    return null;
  const value = Number(point.temperature_c);
  const first = Date.parse(`${point.interval_start}T00:00:00Z`);
  const last = Date.parse(`${point.interval_end}T00:00:00Z`);
  if (
    !Number.isFinite(value) ||
    !Number.isFinite(first) ||
    !Number.isFinite(last) ||
    last < first
  )
    return null;
  return {
    date: new Date(first + Math.floor((last - first) / 2 / DAY_MS) * DAY_MS)
      .toISOString()
      .slice(0, 10),
    average_temperature_c: value,
    source_kind: 'zone_setpoint',
    zone_id: point.zone_id,
    zone_name: point.zone_name,
    ...(point.display_starts_at
      ? { display_starts_at: point.display_starts_at }
      : {}),
    ...(point.display_ends_at
      ? { display_ends_at: point.display_ends_at }
      : {}),
    week: {
      id: point.id,
      year: point.iso_year,
      number: point.iso_week,
      start: point.interval_start,
      end: point.interval_end,
      valueText: point.temperature_c.trim(),
    },
  };
}

export function setpointTrendTemperatures(points: readonly BoxSetpointWeek[]) {
  return points.flatMap((point) => toSetpointTrendTemperature(point) ?? []);
}
