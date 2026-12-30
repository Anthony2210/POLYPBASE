import { describe, expect, it } from 'vitest';

import type { BoxSetpointWeek, HistoricalTemperaturePoint } from '../types';
import { type FamilyChart, familyTemperatureSeries } from './familyCharts';
import { weeklyTrendTemperatures } from './historicalTemperature';
import { setpointTrendTemperatures } from './setpointTemperature';

function setpoint(
  start: string,
  end: string,
  value: string,
  zoneId = 2,
): BoxSetpointWeek {
  return {
    id: `setpoint-${zoneId}-${start}`,
    source_kind: 'zone_setpoint',
    temperature_c: value,
    iso_year: 2026,
    iso_week: 1,
    interval_start: start,
    interval_end: end,
    zone_id: zoneId,
    zone_name: 'Armoire 1',
  };
}

function historical(
  start: string,
  end: string,
  value: string,
): HistoricalTemperaturePoint {
  return {
    id: 1,
    key: `historical-${start}`,
    source_kind: 'historical_weekly',
    temporal_precision: 'iso_week',
    statistic: 'source_reading',
    temperature_c: value,
    unit: 'degC',
    iso_year: 2026,
    iso_week: 1,
    interval_start: start,
    interval_end: end,
    measured_on: null,
    measured_at: null,
    biological_measurement_id: 1,
  } as HistoricalTemperaturePoint;
}

// The series reads only the temperature points the card already draws.
function chart(
  daily: [string, number][],
  weeks: HistoricalTemperaturePoint[] = [],
  setpoints: BoxSetpointWeek[] = [],
): FamilyChart {
  const dailyTemperatures = daily.map(([date, value]) => ({
    date,
    average_temperature_c: value,
  }));
  return {
    dailyTemperatures,
    temperatures: [
      ...dailyTemperatures,
      ...weeklyTrendTemperatures(weeks),
      ...setpointTrendTemperatures(setpoints),
    ],
  } as unknown as FamilyChart;
}

const series = (value: FamilyChart) =>
  familyTemperatureSeries(value).map(({ date, value: degrees }) => [
    date,
    degrees,
  ]);

describe('familyTemperatureSeries', () => {
  it('keeps probe days alone when probes cover the stay', () => {
    expect(
      series(
        chart([
          ['2026-01-05', 15.2],
          ['2026-01-06', 14.8],
        ]),
      ),
    ).toEqual([
      ['2026-01-05', 15.2],
      ['2026-01-06', 14.8],
    ]);
  });

  it('fills every day of a setpoint-only stay, keeping a 0 °C setpoint', () => {
    expect(
      series(chart([], [], [setpoint('2026-01-05', '2026-01-07', '0.0')])),
    ).toEqual([
      ['2026-01-05', 0],
      ['2026-01-06', 0],
      ['2026-01-07', 0],
    ]);
  });

  it('prefers a probe day, then a historical week, then the setpoint', () => {
    expect(
      series(
        chart(
          [['2026-01-06', 15]],
          [historical('2026-01-05', '2026-01-07', '13.5')],
          [setpoint('2026-01-05', '2026-01-09', '12.0')],
        ),
      ),
    ).toEqual([
      ['2026-01-05', 13.5],
      ['2026-01-06', 15],
      ['2026-01-07', 13.5],
      ['2026-01-08', 12],
      ['2026-01-09', 12],
    ]);
  });

  it('leaves a probe outage as a gap: the server sends no setpoint there', () => {
    expect(
      series(
        chart([
          ['2026-01-05', 15],
          ['2026-01-09', 15.1],
        ]),
      ).map(([date]) => date),
    ).toEqual(['2026-01-05', '2026-01-09']);
  });

  it('follows a move from a zone without probes to one with probes', () => {
    expect(
      series(
        chart(
          [
            ['2026-01-08', 10.1],
            ['2026-01-09', 10.2],
          ],
          [],
          [setpoint('2026-01-05', '2026-01-07', '15.0', 3)],
        ),
      ),
    ).toEqual([
      ['2026-01-05', 15],
      ['2026-01-06', 15],
      ['2026-01-07', 15],
      ['2026-01-08', 10.1],
      ['2026-01-09', 10.2],
    ]);
  });
});
