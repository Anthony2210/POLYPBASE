import type {
  OverviewBox,
  OverviewPageResponse,
  OverviewResponse,
  OverviewTemperaturePoint,
} from '../types';

type LegacyBox = Omit<
  OverviewBox,
  'history_start_date' | 'history_end_date' | 'history_complete'
>;
type OverviewEnvelope = Omit<OverviewResponse, 'results'>;

export type OverviewWireResponse = OverviewEnvelope &
  (
    | { results: LegacyBox[]; temperatures_by_zone?: never }
    | {
        results: Omit<LegacyBox, 'temperatures'>[];
        temperatures_by_zone: Partial<
          Record<string, OverviewTemperaturePoint[]>
        >;
      }
  );

/** Normalize either wire format before publishing Overview data to the charts. */
export function decodeOverviewPageResponse(
  page: OverviewPageResponse,
): OverviewResponse {
  return {
    months: page.months,
    history_start_date: page.history_start_date,
    history_end_date: page.history_end_date,
    complete_history: page.complete_history,
    planning: page.planning,
    results: page.results.map((box) => ({
      ...box,
      history_start_date: page.history_start_date,
      history_end_date: page.history_end_date,
      history_complete: page.complete_history,
      earliest_biological_measurement_on:
        box.earliest_biological_measurement_on,
      locations: [],
      movements: [],
      measurements: [],
      temperatures: [],
    })),
  };
}

export function decodeOverviewResponse({
  temperatures_by_zone,
  results,
  ...overview
}: OverviewWireResponse): OverviewResponse {
  return {
    ...overview,
    results: results.map((box) => {
      const zoneId = box.thermal_zone?.id;
      return {
        ...box,
        history_start_date: overview.history_start_date,
        history_end_date: overview.history_end_date,
        history_complete: overview.complete_history === true,
        temperatures:
          'temperatures' in box
            ? box.temperatures
            : ((zoneId == null ? undefined : temperatures_by_zone?.[zoneId]) ??
              []),
      };
    }),
  };
}
