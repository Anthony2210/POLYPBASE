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
    'DEMO-6',
    'DEMO-2',
    'DEMO-3',
    'DEMO-1',
    'DEMO-4',
    'DEMO-5',
  ]);
  expect(screen.queryByText('Prévu')).toBeNull();
  expect(screen.getAllByText('Sans jour')).toHaveLength(1);
  expect(screen.queryByText(/\d{4}-W\d{2}/)).toBeNull();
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

function cardFor(code: string) {
  return within(
    screen.getByRole('link', { name: code }).closest('article') as HTMLElement,
  );
}

it('shows plain-text weekdays only in location grouping for a non-admin', async () => {
  const user = userEvent.setup();
  render(<OverviewView {...props} overview={overview} />);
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
  expect(cardFor('DEMO-2').queryByRole('button', { name: /mardi/ })).toBeNull();
  expect(cardFor('DEMO-2').queryByText('Demo rack')).toBeNull();
});

it('opens an admin weekday picker and saves once on keyboard activation without confirmation', async () => {
  const user = userEvent.setup();
  const save = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  const view = render(
    <OverviewView {...props} overview={overview} onQuickSavePlanning={save} />,
  );
  try {
    await user.selectOptions(
      screen.getByRole('combobox', { name: 'Regrouper' }),
      'location',
    );
    const badge = cardFor('DEMO-4').getByRole('button', {
      name: /^Aucun jour/,
    });
    badge.focus();
    await user.keyboard('{Enter}');
    const picker = within(
      screen.getByRole('dialog', { name: 'Jour de relevé : DEMO-4' }),
    );
    expect(picker.getAllByRole('button')).toHaveLength(8);
    expect(document.activeElement).toBe(
      picker.getByRole('button', { name: 'Aucun jour' }),
    );
    await user.keyboard('{Home}');
    expect(save).not.toHaveBeenCalled();
    await user.keyboard('{Enter}');
    expect(save).toHaveBeenCalledExactlyOnceWith(4, 1);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(badge);
    expect(
      (await cardFor('DEMO-4').findByText('Jour enregistré.')).getAttribute(
        'role',
      ),
    ).toBe('status');
  } finally {
    view.unmount();
    vi.unstubAllGlobals();
  }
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

async function openEditor(user: ReturnType<typeof userEvent.setup>) {
  await user.click(
    screen.getByRole('button', {
      name: 'Modifier le planning',
      pressed: false,
    }),
  );
  return within(screen.getByRole('region', { name: 'Modifier le planning' }));
}

it('only offers planning controls to an admin and only shows pickers in edit mode', async () => {
  const user = userEvent.setup();
  const { rerender } = render(<OverviewView {...props} overview={overview} />);
  expect(
    screen.queryByRole('button', { name: 'Modifier le planning' }),
  ).toBeNull();
  const save = vi.fn();
  rerender(
    <OverviewView {...props} overview={overview} onSavePlanning={save} />,
  );
  expect(
    screen.queryByRole('group', { name: 'Jour de relevé : DEMO-1' }),
  ).toBeNull();
  await openEditor(user);
  const picker = within(
    screen.getByRole('group', { name: 'Jour de relevé : DEMO-1' }),
  );
  expect(picker.getAllByRole('button')).toHaveLength(8);
  expect(
    picker.getByRole('button', { name: 'Aucun jour', pressed: true }),
  ).toBeTruthy();
  const none = picker.getByRole('button', { name: 'Aucun jour' });
  none.focus();
  await user.keyboard('{ArrowRight}');
  expect(document.activeElement).toBe(
    picker.getByRole('button', { name: 'lundi' }),
  );
  expect(screen.queryByRole('dialog')).toBeNull();
  await user.keyboard('{Enter}');
  const dialog = within(screen.getByRole('dialog'));
  expect(
    dialog.getByText('Modifier le jour de relevé de 1 boîte : lundi ?'),
  ).toBeTruthy();
  expect(save).not.toHaveBeenCalled();
  await user.keyboard('{Escape}');
  expect(document.activeElement).toBe(
    picker.getByRole('button', { name: 'lundi' }),
  );
  await user.click(picker.getByRole('button', { name: 'mardi' }));
  await user.click(
    within(screen.getByRole('dialog')).getByRole('button', {
      name: 'Appliquer',
    }),
  );
  expect(save).toHaveBeenCalledExactlyOnceWith([1], 2);
});

it('confirms the number of actual changes before sending one bulk request', async () => {
  const user = userEvent.setup();
  const save = vi.fn().mockResolvedValue(undefined);
  render(<OverviewView {...props} overview={overview} onSavePlanning={save} />);
  const toolbar = await openEditor(user);
  const group = screen.getByRole('button', {
    name: 'Sélectionner le groupe : Sans jour',
  });
  await user.click(group);
  expect(toolbar.getByRole('status').textContent).toBe(
    '3 boîtes sélectionnées',
  );
  expect(group.getAttribute('aria-pressed')).toBe('true');
  await user.click(
    screen.getByRole('checkbox', { name: 'Sélectionner DEMO-4' }),
  );
  expect(group.getAttribute('aria-pressed')).toBe('mixed');
  await user.click(
    screen.getByRole('checkbox', { name: 'Sélectionner DEMO-2' }),
  );
  await user.click(
    screen.getByRole('checkbox', { name: 'Sélectionner DEMO-6' }),
  );
  await user.selectOptions(toolbar.getByRole('combobox'), 'none');
  await user.click(toolbar.getByRole('button', { name: 'Appliquer' }));
  const dialog = within(screen.getByRole('dialog'));
  expect(
    dialog.getByText('Modifier le jour de relevé de 2 boîtes : Aucun jour ?'),
  ).toBeTruthy();
  expect(save).not.toHaveBeenCalled();
  await user.click(dialog.getByRole('button', { name: 'Appliquer' }));
  expect(save).toHaveBeenCalledExactlyOnceWith([2, 6], null);
});

it('includes all group members and blocks over 500 without splitting', async () => {
  const user = userEvent.setup();
  const save = vi.fn();
  const results = Array.from({ length: 501 }, (_, index) => box(index + 1, {}));
  render(
    <OverviewView
      {...props}
      overview={{ ...overview, results }}
      onSavePlanning={save}
    />,
  );
  const toolbar = await openEditor(user);
  await user.click(
    screen.getByRole('button', { name: 'Sélectionner le groupe : Sans jour' }),
  );
  await user.selectOptions(toolbar.getByRole('combobox'), '1');
  expect(toolbar.getByRole('status').textContent).toBe(
    '501 boîtes sélectionnées',
  );
  expect(toolbar.getByRole('alert').textContent).toContain('500');
  const apply = toolbar.getByRole<HTMLButtonElement>('button', {
    name: 'Appliquer',
  });
  expect(apply.disabled).toBe(true);
  await user.click(apply);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(save).not.toHaveBeenCalled();
  await user.click(
    screen.getByRole('checkbox', { name: 'Sélectionner DEMO-1' }),
  );
  expect(apply.disabled).toBe(false);
});

it('combines multiple species and locations and removes filters by chip', async () => {
  const user = userEvent.setup();
  render(
    <OverviewView {...props} overview={overview} onSavePlanning={vi.fn()} />,
  );
  await openEditor(user);
  const species = screen.getByRole('combobox', {
    name: props.t('commonSpecies'),
  });
  const location = screen.getByRole('combobox', { name: props.t('zoneLabel') });
  await user.selectOptions(species, 'Demo species A');
  await user.selectOptions(species, 'Demo species B');
  await user.selectOptions(location, '2');
  expect(visibleCodes()).toEqual(['DEMO-3']);
  await user.selectOptions(location, '1');
  expect(visibleCodes()).toContain('DEMO-2');
  expect(visibleCodes()).not.toContain('DEMO-4');
  await user.click(
    screen.getByRole('button', { name: 'Retirer le filtre : Demo species B' }),
  );
  expect(visibleCodes()).not.toContain('DEMO-3');
  await user.click(
    screen.getByRole('button', { name: 'Retirer le filtre : Demo rack' }),
  );
  expect(visibleCodes()).toEqual([]);
});

it('shows a permission error without losing the batch or moving the card', async () => {
  const user = userEvent.setup();
  const save = vi.fn().mockRejectedValue(new ApiError(403, 'Denied'));
  render(<OverviewView {...props} overview={overview} onSavePlanning={save} />);
  const toolbar = await openEditor(user);
  await user.click(
    screen.getByRole('checkbox', { name: 'Sélectionner DEMO-1' }),
  );
  await user.selectOptions(toolbar.getByRole('combobox'), '1');
  await user.click(toolbar.getByRole('button', { name: 'Appliquer' }));
  await user.click(
    within(screen.getByRole('dialog')).getByRole('button', {
      name: 'Appliquer',
    }),
  );
  expect((await toolbar.findByRole('alert')).textContent).toBe(
    props.t('plannedWeekdayForbidden'),
  );
  expect(toolbar.getByRole('status').textContent).toBe('1 boîte sélectionnée');
  const picker = within(
    screen.getByRole('group', { name: 'Jour de relevé : DEMO-1' }),
  );
  expect(
    picker.getByRole('button', { name: 'Aucun jour', pressed: true }),
  ).toBeTruthy();
});
