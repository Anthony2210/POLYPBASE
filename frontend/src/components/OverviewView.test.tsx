import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import type { ComponentProps } from 'react';
import { useState } from 'react';
import type BiologicalTrendChart from './BiologicalTrendChart';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { createTranslator } from '../i18n';
import type {
  OverviewBox,
  OverviewChartBatchResponse,
  OverviewResponse,
} from '../types';
import { OverviewMemory } from '../utils/overviewMemory';
import { PLANNED_WEEKDAYS } from '../utils/weekday';
import type { OverviewPlanningWrites } from '../utils/overviewPlanningWrites';
import OverviewView from './OverviewView';
import OverviewPlanningPrint from './OverviewPlanningPrint';

const chartSnapshots = vi.hoisted(() => ({
  draws: [] as ComponentProps<typeof BiologicalTrendChart>[],
  renderChart: false,
}));
vi.mock('./BiologicalTrendChart', async (importOriginal) => {
  const { default: Chart } =
    await importOriginal<typeof import('./BiologicalTrendChart')>();
  return {
    default: (props: ComponentProps<typeof Chart>) => {
      if (chartSnapshots.renderChart) return <Chart {...props} />;
      if (!props.placeholder) chartSnapshots.draws.push(props);
      return props.placeholder ?? null;
    },
  };
});

const history = {
  history_start_date: '2025-09-30',
  history_end_date: '2025-12-30',
};
const rack = {
  id: 1,
  name: 'Demo rack',
  zone_type: 'cabinet',
  target_temperature_c: null,
  capacity: null,
  is_active: true,
};
const coldRack = { id: 2, name: 'Demo cold rack' };

function box(id: number, overrides: Partial<OverviewBox>): OverviewBox {
  return {
    ...history,
    id,
    history_complete: true,
    earliest_biological_measurement_on: null,
    global_code: `DEMO-${id}`,
    species_id: 41,
    species_name: 'Demo species A',
    strain_code: 'DEMO',
    planned_weekday: null,
    weekly_status: 'no_day',
    recorded_current_week: false,
    missed_weeks: [],
    tracked_in_app: true,
    current_polyp_state: { polyp_count: 0, revision: 'demo', source: null },
    thermal_zone: rack,
    locations: [],
    movements: [],
    measurements: [],
    temperatures: [],
    ...overrides,
  };
}

const missed = box(1, {
  planned_weekday: null,
  weekly_status: 'missed',
  missed_weeks: ['2026-W01', '2025-W52'],
});
const dueToday = box(2, { planned_weekday: 2, weekly_status: 'due_today' });
const upcoming = box(3, {
  planned_weekday: 7,
  weekly_status: 'upcoming',
  thermal_zone: coldRack,
  species_name: 'Demo species B',
});
const noDayDone = box(4, { recorded_current_week: true, thermal_zone: null });
const noDayNotDone = box(5, {
  // Even a current-week chart point with zero cannot imply weekly completion.
  measurements: [
    {
      date: '2025-12-30',
      polyp_count: 0,
      ephyrae_count: 0,
      salinity_psu: null,
    },
  ],
});
const recordedWithPriorMiss = box(6, {
  planned_weekday: 1,
  weekly_status: 'recorded',
  recorded_current_week: true,
  missed_weeks: ['2025-W52'],
});
const overview: OverviewResponse = {
  ...history,
  months: 3,
  planning: {
    reference_date: '2025-12-30',
    current_week: '2026-W01',
    previous_week: '2025-W52',
    counters: { to_record: 1, done: 2, anomalies: 3 },
  },
  results: [
    upcoming,
    noDayDone,
    missed,
    noDayNotDone,
    dueToday,
    recordedWithPriorMiss,
  ],
};

function chartBatch(
  boxIds: number[],
  knownZoneIds: number[],
  sourceOverview: OverviewResponse = overview,
): OverviewChartBatchResponse {
  const temperaturesByZone: OverviewChartBatchResponse['temperatures_by_zone'] =
    {};
  for (const id of boxIds) {
    const source = sourceOverview.results.find((entry) => entry.id === id);
    if (!source) throw new Error(`Missing synthetic Overview box ${id}.`);
    const zoneId = source.thermal_zone?.id;
    if (zoneId == null || knownZoneIds.includes(zoneId)) continue;
    temperaturesByZone[String(zoneId)] = [
      {
        date: history.history_end_date,
        average_temperature_c: 0,
        min_temperature_c: 0,
        max_temperature_c: 0,
        computed_from_probes: true,
        probe_started: true,
      },
    ];
  }
  return {
    months: 3,
    history_start_date: history.history_start_date,
    history_end_date: history.history_end_date,
    complete_history: true,
    results: boxIds.map((id) => {
      const source = sourceOverview.results.find((entry) => entry.id === id);
      if (!source) throw new Error(`Missing synthetic Overview box ${id}.`);
      return {
        id,
        earliest_biological_measurement_on:
          source.earliest_biological_measurement_on,
        locations: source.locations,
        movements: source.movements,
        measurements: source.measurements,
        historical_transitions: source.historical_transitions,
        lifecycle_events: source.lifecycle_events,
        temperature_periods: source.thermal_zone
          ? [
              {
                zone_id: source.thermal_zone.id,
                zone_name: source.thermal_zone.name,
                start: history.history_start_date,
                end: history.history_end_date,
              },
            ]
          : [],
        historical_temperatures: [],
        temperature_setpoints: [],
      };
    }),
    temperatures_by_zone: temperaturesByZone,
  };
}

const props = {
  t: createTranslator('fr'),
  language: 'fr',
  isLoading: false,
  loadHistory: vi.fn(),
  onSelectBox: vi.fn(),
  onOpenZone: vi.fn(),
  onOpenSpecies: vi.fn(),
} as const;

it('renders planning immediately and cancels chart batches when grouping changes', async () => {
  const user = userEvent.setup();
  let observer: {
    observe: (target: Element) => void;
    disconnect: () => void;
    trigger: (boxId: number) => void;
  };
  class TestObserver {
    private callback: IntersectionObserverCallback;
    private targets: Element[] = [];
    constructor(callback: IntersectionObserverCallback) {
      this.callback = callback;
      observer = this;
    }
    observe(target: Element) {
      this.targets.push(target);
    }
    disconnect() {}
    trigger(boxId: number) {
      const target = this.targets.find(
        (element) =>
          (element as HTMLElement).dataset.overviewBoxId === String(boxId),
      );
      if (target)
        this.callback(
          [{ target, isIntersecting: true } as IntersectionObserverEntry],
          this as unknown as IntersectionObserver,
        );
    }
  }
  vi.stubGlobal('IntersectionObserver', TestObserver);
  const signals: AbortSignal[] = [];
  const loadChartBatch = vi.fn(
    (
      _ids: number[],
      signal: AbortSignal,
    ): Promise<OverviewChartBatchResponse> =>
      new Promise((_resolve, reject) => {
        signals.push(signal);
        signal.addEventListener('abort', () => reject(signal.reason), {
          once: true,
        });
      }),
  );
  render(
    <OverviewView
      {...props}
      overview={overview}
      loadChartBatch={loadChartBatch}
      onQuickSavePlanning={vi.fn()}
    />,
  );
  expect(
    screen.getByRole('heading', { level: 1, name: props.t('overview') }),
  ).toBeTruthy();
  expect(visibleCodes()).toHaveLength(6);
  expect(screen.getByRole('button', { name: /imprimer/i })).toBeTruthy();
  const card = screen
    .getAllByRole('article')
    .find((article) => within(article).queryByRole('link', { name: 'DEMO-2' }));
  if (!card) throw new Error('Missing planning card');
  const cardView = within(card);
  expect(cardView.getByText('Demo species A')).toBeTruthy();
  expect(cardView.getByRole('button', { name: 'Demo rack' })).toBeTruthy();
  expect(
    cardView.getByRole('slider', { name: props.t('chartStartPeriod') }),
  ).toBeTruthy();
  expect(cardView.getByRole('status').textContent).toBe(
    props.t('overviewChartLoading'),
  );
  await act(async () => observer.trigger(2));
  await waitFor(() => expect(loadChartBatch).toHaveBeenCalledOnce());
  expect(loadChartBatch).toHaveBeenCalledWith(
    [2],
    expect.any(AbortSignal),
    [],
    history.history_end_date,
  );

  await user.selectOptions(
    screen.getByRole('combobox', { name: props.t('overviewGroupBy') }),
    'species',
  );
  expect(signals[0].aborted).toBe(true);
  vi.unstubAllGlobals();
});

it('draws the first chart once with all batch temperatures, without any follow-up reads', async () => {
  chartSnapshots.draws = [];
  let observer: {
    observe: (target: Element) => void;
    disconnect: () => void;
    trigger: (boxId: number) => void;
  };
  class TestObserver {
    private callback: IntersectionObserverCallback;
    private targets: Element[] = [];
    constructor(callback: IntersectionObserverCallback) {
      this.callback = callback;
      observer = this;
    }
    observe(target: Element) {
      this.targets.push(target);
    }
    disconnect() {}
    trigger(boxId: number) {
      const target = this.targets.find(
        (element) =>
          (element as HTMLElement).dataset.overviewBoxId === String(boxId),
      );
      if (target)
        this.callback(
          [{ target, isIntersecting: true } as IntersectionObserverEntry],
          this as unknown as IntersectionObserver,
        );
    }
  }
  vi.stubGlobal('IntersectionObserver', TestObserver);
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const loadHistory = vi.fn();
  const page = {
    ...overview,
    results: [box(20, {}), box(21, { thermal_zone: coldRack })],
  };
  const batch = chartBatch([20], [], page);
  const oldZone = { zone_id: 9, zone_name: 'Old rack' };
  const emptyZone = { zone_id: 12, zone_name: 'Empty rack' };
  const moveDate = '2025-12-30';
  const oldStart = '2025-12-27';
  batch.results[0].temperature_periods.push(
    { ...oldZone, start: oldStart, end: moveDate },
    { ...oldZone, start: moveDate, end: moveDate },
    { ...emptyZone, start: oldStart, end: oldStart },
  );
  const zero = {
    date: oldStart,
    average_temperature_c: 0,
    min_temperature_c: null,
    max_temperature_c: null,
    computed_from_probes: true,
    probe_started: true,
  };
  const manual = {
    ...zero,
    date: moveDate,
    average_temperature_c: 15,
    computed_from_probes: false,
  };
  Object.assign(batch.temperatures_by_zone, {
    9: [manual, zero, { ...zero, date: '2025-12-26' }],
    12: [],
  });
  batch.results[0].historical_temperatures.push({
    id: 7,
    key: 'demo-week',
    source_kind: 'historical_weekly',
    temporal_precision: 'iso_week',
    statistic: 'source_reading',
    temperature_c: '0.00',
    unit: 'degC',
    iso_year: 2025,
    iso_week: 51,
    interval_start: '2025-12-15',
    interval_end: '2025-12-21',
    measured_on: null,
    measured_at: null,
    biological_measurement_id: 3,
    box_id: 20,
    thermal_zone_id: 9,
    probe_id: null,
    evidence_count: 1,
  });
  batch.results[0].temperature_setpoints.push({
    ...oldZone,
    id: 'demo-setpoint',
    source_kind: 'zone_setpoint',
    temperature_c: '12',
    iso_year: 2025,
    iso_week: 52,
    interval_start: '2025-12-22',
    interval_end: '2025-12-26',
    display_ends_at: '2025-12-27T00:00:00Z',
  });
  let resolveBatch!: (batch: OverviewChartBatchResponse) => void;
  const loadChartBatch = vi.fn(
    (_ids: number[], _signal: AbortSignal, _knownZoneIds: number[]) =>
      new Promise<OverviewChartBatchResponse>((resolve) => {
        resolveBatch = resolve;
      }),
  );
  render(
    <OverviewView
      {...props}
      overview={page}
      loadChartBatch={loadChartBatch}
      loadHistory={loadHistory}
    />,
  );
  await act(async () => observer.trigger(20));
  await waitFor(() => expect(loadChartBatch).toHaveBeenCalledOnce());
  expect(loadChartBatch).toHaveBeenCalledWith(
    [20],
    expect.any(AbortSignal),
    [],
    history.history_end_date,
  );
  expect(chartSnapshots.draws).toHaveLength(0);

  await act(async () => resolveBatch(batch));
  expect(loadChartBatch).toHaveBeenCalledOnce();
  await act(async () => observer.trigger(21));
  await waitFor(() => expect(loadChartBatch).toHaveBeenCalledTimes(2));
  const knownZoneIds = [rack.id, oldZone.zone_id, emptyZone.zone_id];
  expect(loadChartBatch).toHaveBeenLastCalledWith(
    [21],
    expect.any(AbortSignal),
    knownZoneIds,
    history.history_end_date,
  );
  expect(
    chartSnapshots.draws.map(({ selectionScope }) => selectionScope),
  ).toEqual([20]);
  expect(chartSnapshots.draws[0].temperatures).toEqual([
    { ...zero, ...oldZone },
    expect.objectContaining({
      date: moveDate,
      average_temperature_c: 0,
      zone_id: rack.id,
    }),
    { ...manual, ...oldZone },
    expect.objectContaining({
      source_kind: 'historical_weekly',
      average_temperature_c: 0,
      zone_id: 9,
    }),
    expect.objectContaining({
      source_kind: 'zone_setpoint',
      average_temperature_c: 12,
      display_ends_at: '2025-12-27T00:00:00Z',
    }),
  ]);
  const second = chartBatch([21], knownZoneIds, page);
  second.results[0].temperature_periods.push({
    ...oldZone,
    start: oldStart,
    end: oldStart,
  });
  await act(async () => resolveBatch(second));
  expect(
    chartSnapshots.draws.map(({ selectionScope }) => selectionScope),
  ).toEqual([20, 21]);
  expect(chartSnapshots.draws[1].temperatures).toContainEqual({
    ...zero,
    ...oldZone,
  });
  expect(loadHistory).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

it('keeps recorded movements hidden when another Overview chart batch arrives', async () => {
  chartSnapshots.renderChart = true;
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  let bringNear: (() => void) | undefined;
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(private callback: IntersectionObserverCallback) {}
      observe(target: Element) {
        if (target.getAttribute('data-overview-box-id') === '21') {
          bringNear = () =>
            this.callback(
              [{ target, isIntersecting: true } as IntersectionObserverEntry],
              this as unknown as IntersectionObserver,
            );
        }
        if (target.getAttribute('data-overview-box-id') === '20') {
          this.callback(
            [{ target, isIntersecting: true } as IntersectionObserverEntry],
            this as unknown as IntersectionObserver,
          );
        }
      }
      disconnect() {}
    },
  );
  try {
    const page = { ...overview, results: [box(20, {}), box(21, {})] };
    const first = chartBatch([20], [], page);
    first.results[0].movements = [
      {
        id: 1,
        kind: 'ordinary',
        revision: 1,
        from_thermal_zone: { ...rack, ...coldRack },
        to_thermal_zone: rack,
        moved_at: '2025-12-20T10:00:00Z',
        notes: '',
        user: null,
        user_identity: null,
      },
    ];
    let publishNext!: (batch: OverviewChartBatchResponse) => void;
    const loadChartBatch = vi
      .fn<
        (
          ids: number[],
          signal: AbortSignal,
          knownZoneIds: number[],
          referenceDate: string,
        ) => Promise<OverviewChartBatchResponse>
      >()
      .mockResolvedValueOnce(first)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            publishNext = resolve;
          }),
      );
    const user = userEvent.setup();
    render(
      <OverviewView
        {...props}
        overview={page}
        loadChartBatch={loadChartBatch}
      />,
    );
    const card = cardFor('DEMO-20');
    const otherCard = cardFor('DEMO-21');
    const legend = { name: props.t('movementLegend') };
    const mark = { name: /^Déplacement - / };
    await card.findByRole('button', mark);
    expect(otherCard.queryByRole('button', legend)).toBeNull();
    await user.click(card.getByRole('button', legend));
    expect(
      card.getByRole('button', { ...legend, pressed: false }),
    ).toBeTruthy();
    expect(card.queryByRole('button', mark)).toBeNull();

    expect(loadChartBatch).toHaveBeenCalledOnce();
    await act(async () => bringNear?.());
    await waitFor(() => expect(loadChartBatch).toHaveBeenCalledTimes(2));
    await act(async () => publishNext(chartBatch([21], [rack.id], page)));
    expect(
      otherCard.getByRole('button', { name: props.t('polypCountLabel') }),
    ).toBeTruthy();
    expect(
      card.getByRole('button', { ...legend, pressed: false }),
    ).toBeTruthy();
    expect(card.queryByRole('button', mark)).toBeNull();
    expect(otherCard.queryByRole('button', legend)).toBeNull();

    await user.click(card.getByRole('button', legend));
    expect(card.getByRole('button', { ...legend, pressed: true })).toBeTruthy();
    expect(card.getByRole('button', mark)).toBeTruthy();
  } finally {
    cleanup();
    chartSnapshots.renderChart = false;
    vi.unstubAllGlobals();
  }
});

it('does not draw a chart if a historical zone series is missing, and retries the batch', async () => {
  vi.stubGlobal('IntersectionObserver', undefined);
  chartSnapshots.draws = [];
  const page = { ...overview, results: [box(20, {})] };
  const incomplete = chartBatch([20], [], page);
  incomplete.results[0].temperature_periods.push({
    zone_id: 9,
    zone_name: 'Old rack',
    start: '2025-12-01',
    end: '2025-12-20',
  });
  const loadChartBatch = vi
    .fn()
    .mockResolvedValueOnce(incomplete)
    .mockResolvedValueOnce({
      ...incomplete,
      temperatures_by_zone: { 9: [] },
    });
  render(
    <OverviewView {...props} overview={page} loadChartBatch={loadChartBatch} />,
  );
  const error = await screen.findByRole('alert');
  expect(chartSnapshots.draws).toEqual([]);
  await userEvent.click(
    within(error).getByRole('button', { name: props.t('commonRetry') }),
  );
  await waitFor(() => expect(loadChartBatch).toHaveBeenCalledTimes(2));
  expect(loadChartBatch).toHaveBeenLastCalledWith(
    [20],
    expect.any(AbortSignal),
    [rack.id],
    history.history_end_date,
  );
  expect(
    chartSnapshots.draws.map(({ selectionScope }) => selectionScope),
  ).toEqual([20]);
  vi.unstubAllGlobals();
});

it('rejects a batch from a different window and retries only that chart', async () => {
  const user = userEvent.setup();
  let observer: {
    observe: (target: Element) => void;
    disconnect: () => void;
    trigger: (boxId: number) => void;
  };
  class TestObserver {
    private callback: IntersectionObserverCallback;
    private targets: Element[] = [];
    constructor(callback: IntersectionObserverCallback) {
      this.callback = callback;
      observer = this;
    }
    observe(target: Element) {
      this.targets.push(target);
    }
    disconnect() {}
    trigger(boxId: number) {
      const target = this.targets.find(
        (element) =>
          (element as HTMLElement).dataset.overviewBoxId === String(boxId),
      );
      if (target)
        this.callback(
          [{ target, isIntersecting: true } as IntersectionObserverEntry],
          this as unknown as IntersectionObserver,
        );
    }
  }
  vi.stubGlobal('IntersectionObserver', TestObserver);
  const loadChartBatch = vi.fn(
    async (ids: number[], _signal: AbortSignal, knownZoneIds: number[]) =>
      chartBatch(ids, knownZoneIds),
  );
  loadChartBatch.mockResolvedValueOnce({
    ...chartBatch([1], []),
    history_end_date: '2025-12-31',
  });
  render(
    <OverviewView
      {...props}
      overview={overview}
      loadChartBatch={loadChartBatch}
    />,
  );
  await act(async () => observer.trigger(1));
  const error = await screen.findByRole('alert');
  expect(error.textContent).toContain(props.t('overviewChartFailed'));
  await user.click(
    within(error).getByRole('button', {
      name: props.t('commonRetry'),
    }),
  );
  await waitFor(() => expect(loadChartBatch).toHaveBeenCalledTimes(2));
  expect(loadChartBatch).toHaveBeenLastCalledWith(
    [1],
    expect.any(AbortSignal),
    [],
    history.history_end_date,
  );
  vi.unstubAllGlobals();
});

function visibleCodes() {
  return screen
    .queryAllByRole('link', { name: /^DEMO-\d+/ })
    .map((element) => element.textContent?.match(/DEMO-\d+/)?.[0]);
}

function headingNames() {
  return screen
    .queryAllByRole('heading', { level: 2 })
    .map((node) => node.firstChild?.textContent);
}

it('shows the species label beside the box navigation link', async () => {
  const user = userEvent.setup();
  const onSelectBox = vi.fn();
  render(
    <OverviewView {...props} overview={overview} onSelectBox={onSelectBox} />,
  );
  expect(screen.getAllByText('Demo species A').length).toBeGreaterThan(0);
  await user.click(screen.getByRole('link', { name: 'DEMO-1' }));
  expect(onSelectBox).toHaveBeenCalledExactlyOnceWith(1);
});

it('filters by server status and counts box–week anomalies, not distinct cards', async () => {
  const user = userEvent.setup();
  render(<OverviewView {...props} overview={overview} />);
  expect(headingNames()).toEqual(['mardi', 'dimanche', 'lundi']);
  expect(visibleCodes()).toEqual([
    'DEMO-2',
    'DEMO-3',
    'DEMO-6',
    'DEMO-1',
    'DEMO-5',
    'DEMO-4',
  ]);
  expect(screen.getByRole('heading', { name: /^lundi/ }).textContent).toContain(
    '(1/1)',
  );
  expect(screen.queryByText('Prévu')).toBeNull();
  expect(screen.queryByText('Sans jour')).toBeNull();
  expect(screen.queryByText(/\d{4}-W\d{2}/)).toBeNull();
  await user.click(
    screen.getByRole('button', { name: 'Fait: 2', pressed: false }),
  );
  expect(
    screen
      .getByRole('button', { name: 'Fait: 2', pressed: true })
      .classList.contains('is-active'),
  ).toBe(true);
  expect(visibleCodes()).toEqual(['DEMO-6', 'DEMO-4']);
  expect(headingNames()).toEqual(['lundi']);

  await user.click(screen.getByRole('button', { name: 'Anomalies: 3' }));
  expect(visibleCodes()).toEqual(['DEMO-6', 'DEMO-1']);
  expect(headingNames()).toEqual(['lundi']);
  expect(screen.queryByText(/manquants?/)).toBeNull();
  expect(
    screen
      .getByRole('link', { name: 'DEMO-1' })
      .closest('article')
      ?.classList.contains('is-missed'),
  ).toBe(true);

  await user.click(screen.getByRole('button', { name: 'À relever: 1' }));
  expect(visibleCodes()).toEqual(['DEMO-2']);
  expect(screen.queryByRole('button', { name: /bientôt/i })).toBeNull();
  await user.click(
    screen.getByRole('button', { name: 'À relever: 1', pressed: true }),
  );
  expect(visibleCodes()).toHaveLength(6);
});

it('groups by server location and species, or leaves charts ungrouped', async () => {
  const user = userEvent.setup();
  render(<OverviewView {...props} overview={overview} />);
  const control = screen.getByRole('combobox', { name: 'Regrouper' });
  await user.selectOptions(control, 'location');
  expect(headingNames()).toEqual([
    'Demo cold rack',
    'Demo rack',
    props.t('noZone'),
  ]);
  expect(
    screen.getByRole('heading', { name: /^Demo rack/ }).textContent,
  ).toContain('(1/4)');
  expect(visibleCodes()[0]).toBe('DEMO-3');
  expect(visibleCodes().slice(-1)).toEqual(['DEMO-4']);

  await user.selectOptions(control, 'species');
  expect(headingNames()).toEqual(['Demo species A', 'Demo species B']);
  expect(visibleCodes().slice(-1)).toEqual(['DEMO-3']);

  await user.selectOptions(control, 'none');
  expect(headingNames()).toEqual([]);
  expect(visibleCodes()).toHaveLength(6);
  await user.click(screen.getByRole('button', { name: 'Réinitialiser' }));
  expect(headingNames()).toEqual(['mardi', 'dimanche', 'lundi']);
});

it.each([
  [
    '2025-12-29',
    ['lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi', 'dimanche'],
  ],
  [
    '2025-12-31',
    ['mercredi', 'jeudi', 'vendredi', 'samedi', 'dimanche', 'lundi', 'mardi'],
  ],
  [
    '2026-01-04',
    ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'],
  ],
])('starts day groups at the server date %s', (referenceDate, weekdays) => {
  render(
    <OverviewView
      {...props}
      overview={{
        ...overview,
        planning: { ...overview.planning, reference_date: referenceDate },
        results: [
          missed,
          ...PLANNED_WEEKDAYS.map((day) =>
            box(day + 10, { planned_weekday: day }),
          ),
        ],
      }}
    />,
  );
  expect(headingNames()).toEqual(weekdays);
  expect(visibleCodes()).toHaveLength(8);
  expect(visibleCodes().slice(-1)).toEqual(['DEMO-1']);
});

it.each([false, true])(
  'keeps the existing order within unrecorded and recorded boxes (editor: %s)',
  async (editor) => {
    const user = userEvent.setup();
    const results = [
      box(4, {
        planned_weekday: 2,
        weekly_status: 'missed',
        missed_weeks: ['2026-W01'],
      }),
      box(3, { planned_weekday: 2, recorded_current_week: true }),
      box(2, { planned_weekday: 2 }),
      box(1, {
        planned_weekday: 2,
        recorded_current_week: true,
        missed_weeks: ['2025-W52'],
      }),
    ];
    render(
      <OverviewView
        {...props}
        overview={{ ...overview, results }}
        onQuickSavePlanning={vi.fn()}
      />,
    );
    if (editor) await openEditor(user);
    const grouping = screen.getByRole('combobox', { name: 'Regrouper' });
    for (const mode of ['weekday', 'location', 'species', 'none']) {
      await user.selectOptions(grouping, mode);
      expect(visibleCodes()).toEqual(['DEMO-2', 'DEMO-4', 'DEMO-1', 'DEMO-3']);
    }
  },
);

it('prints populated location rows and day columns with codes sorted in each cell', () => {
  render(
    <OverviewPlanningPrint
      institution="Demo Lab"
      t={props.t}
      boxes={[
        box(10, { planned_weekday: 1, thermal_zone: rack }),
        box(2, { planned_weekday: 1, thermal_zone: rack }),
        box(3, { planned_weekday: 1, thermal_zone: null }),
        box(4, { planned_weekday: 1, thermal_zone: coldRack }),
        box(5, { planned_weekday: 7, thermal_zone: coldRack }),
        box(6, {
          planned_weekday: null,
          thermal_zone: { id: 8, name: 'Only unscheduled' },
        }),
      ]}
    />,
  );
  expect(
    screen.getAllByRole('columnheader').map((header) => header.textContent),
  ).toEqual(['lundi', 'dimanche']);
  expect(
    screen.getAllByRole('rowheader').map((header) => header.textContent),
  ).toEqual(['Demo cold rack', 'Demo rack', 'Sans emplacement']);
  const cellsByLocation = screen
    .getAllByRole('row')
    .slice(1)
    .map((row) =>
      within(row)
        .getAllByRole('cell')
        .map((cell) =>
          within(cell)
            .queryAllByRole('listitem')
            .map((item) => item.textContent),
        ),
    );
  expect(cellsByLocation).toEqual([
    [['DEMO-4'], ['DEMO-5']],
    [['DEMO-2', 'DEMO-10'], []],
    [['DEMO-3'], []],
  ]);
  expect(screen.queryByText('Only unscheduled')).toBeNull();
  expect(screen.queryByText('DEMO-6')).toBeNull();
});

it('prints many codes in one cell without an unneeded no-location row', () => {
  const boxes = Array.from({ length: 60 }, (_, i) =>
    box(60 - i, { planned_weekday: 3, thermal_zone: rack }),
  );
  render(
    <OverviewPlanningPrint
      institution="Demo Lab"
      t={props.t}
      boxes={[...boxes, box(61, { planned_weekday: null, thermal_zone: null })]}
    />,
  );
  expect(
    screen.getAllByRole('columnheader').map((header) => header.textContent),
  ).toEqual(['mercredi']);
  expect(
    screen.getAllByRole('rowheader').map((header) => header.textContent),
  ).toEqual(['Demo rack']);
  const cell = within(screen.getAllByRole('row')[1]).getByRole('cell');
  expect(
    within(cell)
      .getAllByRole('listitem')
      .map((item) => item.textContent),
  ).toEqual(Array.from({ length: 60 }, (_, i) => `DEMO-${i + 1}`));
  expect(screen.getByText(/^Imprimé le /)).toBeTruthy();
});

it('keeps status text screen-reader only and links species to the shared member page', async () => {
  const user = userEvent.setup();
  const onOpenSpecies = vi.fn();
  render(
    <OverviewView
      {...props}
      overview={overview}
      onQuickSavePlanning={vi.fn()}
      onOpenSpecies={onOpenSpecies}
    />,
  );
  expect(
    cardFor('DEMO-1')
      .getByText(props.t('overviewAnomalies'))
      .classList.contains('sr-only'),
  ).toBe(true);
  const link = cardFor('DEMO-1').getByRole('link', {
    name: 'Demo species A',
  });
  expect(link.className).toBe('entity-link box-species-name');
  expect(link.getAttribute('href')).toBe('/species/41');
  await user.click(link);
  expect(onOpenSpecies).toHaveBeenCalledWith(41);
  await openEditor(user);
  const editorLinks = screen.getAllByRole('link', { name: 'Demo species A' });
  expect(editorLinks.length).toBeGreaterThan(0);
  expect(
    editorLinks.every(
      (node) => node.className === 'entity-link box-species-name',
    ),
  ).toBe(true);
});

function cardFor(code: string) {
  return within(
    screen.getByRole('link', { name: code }).closest('article') as HTMLElement,
  );
}

it.each([false, true])(
  'shows read-only weekdays in the normal view (admin: %s)',
  async (admin) => {
    const user = userEvent.setup();
    const { container } = render(
      <OverviewView
        {...props}
        overview={overview}
        onQuickSavePlanning={admin ? vi.fn() : undefined}
      />,
    );
    expect(
      Boolean(
        screen.queryByRole('button', { name: props.t('overviewPlanningEdit') }),
      ),
    ).toBe(admin);
    expect(
      Boolean(
        screen.queryByRole('button', {
          name: props.t('print'),
        }),
      ),
    ).toBe(admin);
    expect(Boolean(container.querySelector('.overview-print-plan'))).toBe(
      admin,
    );
    const grouping = screen.getByRole('combobox', { name: 'Regrouper' });
    for (const mode of ['weekday', 'species', 'none']) {
      await user.selectOptions(grouping, mode);
      expect(
        cardFor('DEMO-2').getByRole('button', { name: 'Demo rack' }),
      ).toBeTruthy();
      expect(cardFor('DEMO-4').getByText(props.t('noZone'))).toBeTruthy();
    }
    await user.selectOptions(grouping, 'location');
    expect(cardFor('DEMO-2').getByText('mardi')).toBeTruthy();
    expect(
      cardFor('DEMO-4').getByText(props.t('plannedWeekdayValueNone')),
    ).toBeTruthy();
    expect(
      cardFor('DEMO-2').queryByRole('button', { name: /mardi/ }),
    ).toBeNull();
    expect(cardFor('DEMO-2').queryByText('Demo rack')).toBeNull();
    expect(
      cardFor('DEMO-2').queryByRole('group', {
        name: props.t('overviewPlanningBoxDay').replace('{box}', 'DEMO-2'),
      }),
    ).toBeNull();
  },
);

it('drops an inactive box and its misses when the server omits it from the active overview', async () => {
  const user = userEvent.setup();
  const { rerender } = render(<OverviewView {...props} overview={overview} />);
  await user.click(screen.getByRole('button', { name: 'Anomalies: 3' }));
  expect(visibleCodes()).toContain('DEMO-1');

  rerender(
    <OverviewView
      {...props}
      overview={{
        ...overview,
        planning: {
          ...overview.planning,
          counters: { to_record: 1, done: 2, anomalies: 1 },
        },
        results: overview.results.filter((entry) => entry.id !== missed.id),
      }}
    />,
  );
  expect(
    screen.getByRole('button', { name: 'Anomalies: 1', pressed: true }),
  ).toBeTruthy();
  expect(visibleCodes()).toEqual(['DEMO-6']);
});

async function openEditor(user: ReturnType<typeof userEvent.setup>) {
  await user.click(
    screen.getByRole('button', {
      name: /modifier le planning/i,
      pressed: false,
    }),
  );
}

function pickerFor(code: string) {
  return within(screen.getByRole('group', { name: new RegExp(code) }));
}

function PlanningChoiceHarness({
  recordChoice,
}: {
  recordChoice: NonNullable<
    ComponentProps<typeof OverviewView>['onQuickSavePlanning']
  >;
}) {
  const [writes, setWrites] = useState<OverviewPlanningWrites>({});
  return (
    <OverviewView
      {...props}
      overview={overview}
      planningWrites={writes}
      onQuickSavePlanning={(id, target) => {
        recordChoice(id, target);
        setWrites((current) => ({
          ...current,
          [id]: { target, saving: true },
        }));
      }}
    />
  );
}

it('keeps every picker enabled and highlights the latest choice without moving the row', async () => {
  const user = userEvent.setup();
  const recordChoice = vi.fn();
  render(<PlanningChoiceHarness recordChoice={recordChoice} />);
  await openEditor(user);
  const first = pickerFor('DEMO-1');
  const second = pickerFor('DEMO-2');
  await user.click(first.getByRole('button', { name: 'lundi' }));
  expect(
    first.getByRole('button', { name: 'lundi', pressed: true }),
  ).toBeTruthy();
  expect(document.querySelector('fieldset:disabled')).toBeNull();
  await user.click(first.getByRole('button', { name: 'mercredi' }));
  await user.click(second.getByRole('button', { name: 'jeudi' }));
  expect(recordChoice.mock.calls).toEqual([
    [1, 1],
    [1, 3],
    [2, 4],
  ]);
  expect(
    first.getByRole('button', { name: 'mercredi', pressed: true }),
  ).toBeTruthy();
  expect(
    screen
      .getAllByRole('status')
      .filter((status) => status.textContent === props.t('saving')),
  ).toHaveLength(2);
  const noDay = screen
    .getByRole('heading', { name: props.t('overviewNoDay') })
    .closest('section') as HTMLElement;
  expect(within(noDay).getByRole('link', { name: 'DEMO-1' })).toBeTruthy();
});

it('shows existing row errors and announces a different row was saved', async () => {
  const user = userEvent.setup();
  render(
    <OverviewView
      {...props}
      overview={overview}
      onQuickSavePlanning={vi.fn()}
      planningWrites={{
        1: { saving: false, feedback: 'forbidden' },
        2: { target: 3, saving: false, feedback: 'saved' },
      }}
    />,
  );
  await openEditor(user);
  expect(screen.getByRole('alert').textContent).toBe(
    props.t('plannedWeekdayForbidden'),
  );
  expect(
    screen
      .getAllByRole('status')
      .some(
        (status) =>
          status.textContent === props.t('overviewPlanningQuickSaved'),
      ),
  ).toBe(true);
  expect(
    pickerFor('DEMO-1').getByRole('button', {
      name: props.t('noPlannedWeekday'),
      pressed: true,
    }),
  ).toBeTruthy();
  expect(
    pickerFor('DEMO-2').getByRole('button', {
      name: 'mercredi',
      pressed: true,
    }),
  ).toBeTruthy();
  expect(document.querySelector('fieldset:disabled')).toBeNull();
});

it('combines species, location and search with plain select values', async () => {
  const user = userEvent.setup();
  render(
    <OverviewView
      {...props}
      overview={overview}
      onQuickSavePlanning={vi.fn()}
    />,
  );
  await openEditor(user);
  const species = screen.getByRole<HTMLSelectElement>('combobox', {
    name: props.t('commonSpecies'),
  });
  const location = screen.getByRole<HTMLSelectElement>('combobox', {
    name: props.t('zoneLabel'),
  });
  await user.selectOptions(species, 'Demo species B');
  await user.selectOptions(location, '2');
  expect(visibleCodes()).toEqual(['DEMO-3']);
  expect(species.value).toBe('Demo species B');
  expect(location.value).toBe('2');
  expect(
    screen.queryByRole('button', { name: /Demo species B|Demo cold rack/ }),
  ).toBeNull();
  const search = screen.getByRole('searchbox');
  await user.type(search, 'DEMO-2');
  expect(visibleCodes()).toEqual([]);
  await user.click(
    screen.getByRole('button', { name: props.t('overviewResetFilters') }),
  );
  expect(visibleCodes()).toHaveLength(6);
});

it('uses the shared page-heading wrapper for the Overview title', () => {
  render(<OverviewView {...props} overview={overview} />);
  const heading = screen.getByRole('heading', {
    level: 1,
    name: props.t('overview'),
  });
  const header = heading.closest('header');
  expect(header).not.toBeNull();
  expect(header?.classList.contains('page-heading')).toBe(true);
  expect(header?.classList.contains('overview-heading')).toBe(true);
});

it('retains a chart after a failed return refresh and retries without throwing away the plotted data', async () => {
  const memory = new OverviewMemory();
  const page = { ...overview, results: [box(20, {})] };
  const batch = chartBatch([20], [], page);
  const loadChartBatch = vi
    .fn()
    .mockResolvedValueOnce(batch)
    .mockRejectedValueOnce(new Error('Synthetic outage'))
    .mockResolvedValueOnce(batch);
  const first = render(
    <OverviewView
      {...props}
      memory={memory}
      overview={page}
      loadChartBatch={loadChartBatch}
    />,
  );
  await waitFor(() =>
    expect(
      first.container.querySelector('[data-overview-chart="fresh"]'),
    ).toBeTruthy(),
  );
  const kept = memory.charts.get(20)?.data;
  first.unmount();

  const renderReturn = (planningStatus: 'checking' | 'fresh') => (
    <OverviewView
      {...props}
      memory={memory}
      overview={page}
      cycle={2}
      planningStatus={planningStatus}
      loadChartBatch={loadChartBatch}
    />
  );
  const returned = render(renderReturn('checking'));
  expect(
    returned.container.querySelector('[data-overview-chart="stale"]'),
  ).toBeTruthy();
  expect(loadChartBatch).toHaveBeenCalledOnce();
  returned.rerender(renderReturn('fresh'));
  const card = cardFor('DEMO-20');
  await card.findByText(props.t('overviewRefreshFailed'));
  expect(memory.charts.get(20)?.data).toBe(kept);
  await userEvent.click(
    card.getByRole('button', { name: props.t('commonRetry') }),
  );
  await waitFor(() =>
    expect(
      returned.container.querySelector('[data-overview-chart="fresh"]'),
    ).toBeTruthy(),
  );
  expect(memory.charts.get(20)?.cycle).toBe(2);
});

it('waits for a newly read planning sheet before opening print', async () => {
  const print = vi.spyOn(window, 'print').mockImplementation(() => {});
  const makePage = (planningStatus: 'checking' | 'fresh') => (
    <OverviewView
      {...props}
      overview={overview}
      onQuickSavePlanning={vi.fn()}
      planningStatus={planningStatus}
      refreshPlanning={() => rerender(makePage('checking'))}
    />
  );
  const { rerender, container } = render(makePage('fresh'));
  fireEvent.click(screen.getByRole('button', { name: props.t('print') }));
  expect(container.querySelector('.overview-print-plan')).toBeNull();
  expect(print).not.toHaveBeenCalled();
  rerender(makePage('fresh'));
  expect(print).toHaveBeenCalledOnce();
  print.mockRestore();
});
