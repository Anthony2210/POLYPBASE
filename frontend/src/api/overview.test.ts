import { describe, expect, it } from 'vitest';
import { decodeOverviewResponse, type OverviewWireResponse } from './overview';

const envelope = {
  months: 3,
  history_start_date: '2026-07-01',
  history_end_date: '2026-10-01',
  complete_history: true,
  planning: {
    reference_date: '2026-10-01',
    current_week: '2026-W40',
    previous_week: '2026-W39',
    counters: { to_record: 0, done: 0, anomalies: 0 },
  },
};

const box = {
  id: 1,
  earliest_biological_measurement_on: '2026-07-02',
  global_code: 'AAA-1.001',
  species_name: 'Demo species',
  strain_code: 'AAA-1',
  planned_weekday: null,
  weekly_status: 'no_day' as const,
  recorded_current_week: false,
  missed_weeks: [],
  tracked_in_app: true,
  current_polyp_state: { polyp_count: 0, revision: '1', source: null },
  thermal_zone: { id: 7, name: 'Demo zone' },
  locations: [],
  movements: [
    {
      id: 9,
      moved_at: '2026-07-02T13:41:30+02:00',
      from_thermal_zone: null,
      to_thermal_zone: null,
      notes: '',
      user: null,
      user_identity: null,
    },
  ],
  measurements: [
    {
      date: '2026-07-02',
      polyp_count: 0,
      ephyrae_count: 0,
      salinity_psu: '0.00',
      period_temperature: null,
    },
  ],
};

const temperatures = [
  { date: '2026-07-01', average_temperature_c: 0 },
  { date: '2026-07-04', average_temperature_c: 12.35 },
];

const history = {
  history_start_date: envelope.history_start_date,
  history_end_date: envelope.history_end_date,
  history_complete: true,
};

describe('decodeOverviewResponse', () => {
  it('decodes shared series with exact legacy response parity', () => {
    const boxes = [
      box,
      { ...box, id: 2 },
      { ...box, id: 3, thermal_zone: null },
      { ...box, id: 4, thermal_zone: { id: 8, name: 'No readings' } },
    ];
    const legacy = {
      ...envelope,
      results: boxes.map((row) => ({
        ...row,
        temperatures: row.thermal_zone?.id === 7 ? temperatures : [],
      })),
    } satisfies OverviewWireResponse;
    const shared = {
      ...envelope,
      temperatures_by_zone: { '7': temperatures },
      results: boxes,
    } satisfies OverviewWireResponse;

    const decoded = decodeOverviewResponse(shared);
    expect(decoded).toEqual({
      ...legacy,
      results: legacy.results.map((row) => ({ ...row, ...history })),
    });
    expect(decoded).toEqual(decodeOverviewResponse(legacy));
    expect(shared.results[0]).not.toHaveProperty('temperatures');
  });

  it('marks a windowed legacy response incomplete', () => {
    expect(
      decodeOverviewResponse({
        ...envelope,
        complete_history: false,
        results: [{ ...box, temperatures }],
      }).results[0],
    ).toEqual({ ...box, temperatures, ...history, history_complete: false });
  });
});
