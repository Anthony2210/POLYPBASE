import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { ApiError } from '../api/client';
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
} as const;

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

it('filters by server status and counts box–week anomalies, not distinct cards', async () => {
  const user = userEvent.setup();
  render(<OverviewView {...props} overview={overview} />);
  expect(headingNames()).toEqual(['lundi', 'mardi', 'dimanche', 'Sans jour']);
  expect(visibleCodes()).toEqual([
    'DEMO-6',
    'DEMO-2',
    'DEMO-3',
    'DEMO-1',
    'DEMO-4',
    'DEMO-5',
  ]);
  expect(screen.getByRole('heading', { name: /^lundi/ }).textContent).toContain(
    '(1/1)',
  );
  expect(screen.queryByText('Prévu')).toBeNull();
  expect(screen.getAllByText('Sans jour')).toHaveLength(1);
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
  expect(headingNames()).toContain('Sans jour');

  await user.click(screen.getByRole('button', { name: 'Anomalies: 3' }));
  expect(visibleCodes()).toEqual(['DEMO-6', 'DEMO-1']);
  expect(headingNames().slice(-1)).toEqual(['Sans jour']);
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
  expect(headingNames()).toContain('Sans jour');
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
          name: props.t('overviewPlanningPrint'),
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
    expect(cardFor('DEMO-4').getByText('Aucun jour')).toBeTruthy();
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

it('saves a single day directly and highlights it before the request returns', async () => {
  const user = userEvent.setup();
  let reject = (_error: Error) => {};
  const save = vi.fn(
    () =>
      new Promise<void>((_resolve, fail) => {
        reject = fail;
      }),
  );
  render(
    <OverviewView {...props} overview={overview} onQuickSavePlanning={save} />,
  );
  await openEditor(user);
  expect(screen.queryAllByRole('checkbox')).toHaveLength(0);
  const picker = within(screen.getByRole('group', { name: /DEMO-1/ }));
  const monday = picker.getByRole('button', { name: 'lundi' });
  await user.click(monday);
  expect(save).toHaveBeenCalledExactlyOnceWith(1, 1);
  expect(monday.getAttribute('aria-pressed')).toBe('true');
  expect(screen.queryByRole('dialog')).toBeNull();
  reject(new ApiError(403, 'Denied'));
  expect((await screen.findByRole('alert')).textContent).toBe(
    props.t('plannedWeekdayForbidden'),
  );
  expect(
    picker.getByRole('button', { name: 'Aucun jour', pressed: true }),
  ).toBeTruthy();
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
