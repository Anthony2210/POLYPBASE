import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { createTranslator } from '../i18n';
import type { OverviewBox, OverviewResponse } from '../types';
import OverviewView from './OverviewView';

vi.mock('./BiologicalTrendChart', () => ({ default: () => null }));
vi.mock('../hooks/useTemperatureChartActivation', () => ({
  useTemperatureChartActivation: () => ({ active: false, ref: null }),
}));

const history = {
  history_start_date: '2025-09-30',
  history_end_date: '2025-12-30',
};
const rack = { id: 1, name: 'Demo rack' };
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
  planned_weekday: 1,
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

const props = {
  t: createTranslator('fr'),
  language: 'fr',
  isLoading: false,
  loadHistory: vi.fn(),
  onSelectBox: vi.fn(),
  onOpenZone: vi.fn(),
  onOpenSpecies: vi.fn(),
} as const;

function visibleCodes() {
  return screen
    .queryAllByRole('button', { name: /^DEMO-\d+/ })
    .map((element) => element.textContent?.match(/DEMO-\d+/)?.[0]);
}

function headingNames() {
  return screen
    .getAllByRole('heading', { level: 2 })
    .map((node) => node.textContent);
}

it('filters by server status and counts box–week anomalies, not distinct cards', async () => {
  const user = userEvent.setup();
  render(<OverviewView {...props} overview={overview} />);
  expect(headingNames()).toEqual([
    'Par emplacement',
    'lundi',
    'mardi',
    'dimanche',
    'Sans jour',
  ]);
  expect(visibleCodes()).toEqual([
    'DEMO-1',
    'DEMO-6',
    'DEMO-2',
    'DEMO-3',
    'DEMO-4',
    'DEMO-5',
  ]);
  expect(screen.getByText('Prévu')).toBeTruthy();
  const zoneProgress = screen.getByRole('region', { name: 'Par emplacement' });
  const rackProgress = within(zoneProgress).getByRole('button', {
    name: /^Demo rack/,
  });
  expect(rackProgress.textContent).toContain(
    `1 ${props.t('overviewZoneRemaining')}`,
  );
  expect(rackProgress.textContent).toContain('1/4');
  expect(
    within(zoneProgress).queryByText(props.t('overviewZoneUpToDate')),
  ).not.toBeNull();
  const coldRackProgress = within(zoneProgress).getByRole('button', {
    name: /^Demo cold rack/,
  });
  expect(coldRackProgress.textContent).not.toContain(
    props.t('overviewZoneUpToDate'),
  );

  await user.click(
    screen.getByRole('button', { name: 'Fait: 2', pressed: false }),
  );
  expect(
    screen
      .getByRole('button', { name: 'Fait: 2', pressed: true })
      .classList.contains('is-active'),
  ).toBe(true);
  expect(visibleCodes()).toEqual(['DEMO-6', 'DEMO-4']);
  expect(headingNames()).toContain('Sans jour');

  await user.click(screen.getByRole('button', { name: 'Anomalies: 3' }));
  expect(visibleCodes()).toEqual(['DEMO-1', 'DEMO-6']);
  expect(screen.getByText('Semaines : 2026-W01, 2025-W52')).toBeTruthy();
  expect(screen.getByText('Semaines : 2025-W52')).toBeTruthy();

  await user.click(screen.getByRole('button', { name: 'À relever: 1' }));
  expect(visibleCodes()).toEqual(['DEMO-2']);
  expect(screen.queryByRole('button', { name: /bientôt/i })).toBeNull();
  await user.click(
    screen.getByRole('button', { name: 'À relever: 1', pressed: true }),
  );
  await user.click(coldRackProgress);
  expect(coldRackProgress.getAttribute('aria-pressed')).toBe('true');
  expect(visibleCodes()).toEqual(['DEMO-3']);
  await user.click(coldRackProgress);
  expect(coldRackProgress.getAttribute('aria-pressed')).toBe('false');
  expect(visibleCodes()).toHaveLength(6);
});

it('groups by server location and species, or leaves charts ungrouped', async () => {
  const user = userEvent.setup();
  render(<OverviewView {...props} overview={overview} />);
  const control = screen.getByRole('combobox', { name: 'Regrouper' });
  await user.selectOptions(control, 'location');
  expect(headingNames()).toEqual([
    'Par emplacement',
    'Demo cold rack',
    'Demo rack',
    props.t('noZone'),
  ]);
  expect(visibleCodes()[0]).toBe('DEMO-3');
  expect(visibleCodes().slice(-1)).toEqual(['DEMO-4']);

  await user.selectOptions(control, 'species');
  expect(headingNames()).toEqual([
    'Par emplacement',
    'Demo species A',
    'Demo species B',
  ]);
  expect(visibleCodes().slice(-1)).toEqual(['DEMO-3']);

  await user.selectOptions(control, 'none');
  expect(headingNames()).toEqual(['Par emplacement']);
  expect(visibleCodes()).toHaveLength(6);
  await user.click(screen.getByRole('button', { name: 'Réinitialiser' }));
  expect(headingNames()).toContain('Sans jour');
});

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

it('links each box card species name to the member species page with the shared class', async () => {
  const onOpenSpecies = vi.fn();
  const user = userEvent.setup();
  render(
    <OverviewView
      {...props}
      onOpenSpecies={onOpenSpecies}
      overview={overview}
    />,
  );
  const links = screen.getAllByRole('link', { name: 'Demo species A' });
  expect(links.length).toBeGreaterThan(0);
  for (const link of links) {
    expect(link.classList.contains('box-tracking-preview-link')).toBe(true);
    expect(link.getAttribute('href')).toBe('/species/41');
  }
  await user.click(links[0]);
  expect(onOpenSpecies).toHaveBeenCalledWith(41);
});
