import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { useIsDesktopApp } from '../hooks/useIsDesktopApp';
import { createTranslator } from '../i18n';
import type { ThermalZone, ThermalZoneMonitoring } from '../types';
import { ZonesView } from './LocationsDirectory';
import directoryStyles from './LocationsDirectory.module.css';
import cardStyles from './LocationCard.module.css';
import sparkline from './TemperatureSparkline.module.css';

vi.mock('../hooks/useIsDesktopApp', () => ({
  useIsDesktopApp: vi.fn(() => false),
}));

const t = createTranslator('en');
const north = { id: 21, name: 'North wing' };
const east = { id: 22, name: 'East wing' };
const blocks = [north, east, { id: 23, name: 'West wing' }];

function monitoring(
  mean: number,
  level: ThermalZoneMonitoring['deviation_level'],
): ThermalZoneMonitoring {
  return {
    zone_id: 1,
    mean_temperature_c: mean,
    target_temperature_c: null,
    deviation_level: level,
    rounded_deviation_c: null,
    series: [
      [1000, mean],
      [2000, mean],
    ],
  };
}

function zone(
  id: number,
  name: string,
  patch: Partial<ThermalZone> = {},
): ThermalZone {
  return {
    id,
    name,
    zone_type: 'cabinet',
    organization: { id: 1, name: 'Example laboratory', slug: 'example-lab' },
    target_temperature_c: '12',
    capacity: 2,
    salinity_psu: null,
    is_active: true,
    box_count: 1,
    current_polyp_totals: { polyp_count: 0, unknown_box_count: 0 },
    latest_temperature: null,
    latest_salinity: null,
    probes: [],
    ...patch,
  };
}

const zones = [
  zone(1, 'Quartz', {
    block: north,
    box_count: 3,
    thermal_monitoring: monitoring(13, 'watch'),
    box_codes: ['TEST-BOX-915'],
  }),
  zone(2, 'Amber', {
    block: north,
    target_temperature_c: '12.00',
    box_count: 2,
    thermal_monitoring: monitoring(15, 'out'),
  }),
  zone(3, 'Opal', {
    block: north,
    target_temperature_c: '0',
    thermal_monitoring: monitoring(0, 'normal'),
    box_count: 0,
  }),
  zone(4, 'Jade', {
    block: east,
    thermal_monitoring: monitoring(12, 'normal'),
  }),
  zone(5, 'Basalt', {
    target_temperature_c: null,
    capacity: null,
    box_count: 0,
    latest_temperature: {
      average_temperature_c: 20,
      min_temperature_c: null,
      max_temperature_c: null,
      measurement_count: 1,
      date: '2026-01-01',
    },
  }),
  zone(6, 'Onyx', {
    block: east,
    target_temperature_c: null,
    thermal_monitoring: monitoring(8, null),
  }),
];

function props(
  overrides: Partial<Parameters<typeof ZonesView>[0]> = {},
): Parameters<typeof ZonesView>[0] {
  return {
    zones,
    blocks,
    grouping: 'block',
    isLoading: false,
    language: 'en',
    onGroupingChange: vi.fn().mockResolvedValue(undefined),
    onOpenZone: vi.fn(),
    t,
    ...overrides,
  };
}

function headings() {
  return screen
    .getAllByRole('heading', { level: 2 })
    .map((node) => node.textContent);
}

function cards() {
  return screen
    .queryAllByRole('article')
    .map((card) => card.querySelector('strong')?.textContent);
}

it('groups blocks alphabetically, leaves unassigned last, and orders cards by setpoint then name', () => {
  render(<ZonesView {...props()} />);
  expect(headings()).toEqual([
    'East wing (2)',
    'North wing (3)',
    'No block (1)',
  ]);
  expect(cards()).toEqual([
    'Jade',
    'Onyx',
    'Opal',
    'Amber',
    'Quartz',
    'Basalt',
  ]);
});

it.each([true, false])(
  'uses the three-column grid only on desktop (%s)',
  (isDesktop) => {
    vi.mocked(useIsDesktopApp).mockReturnValueOnce(isDesktop);
    render(<ZonesView {...props()} />);
    const grids = screen
      .getAllByRole('article')
      .map((card) => card.parentElement);
    expect(grids).toHaveLength(zones.length);
    for (const grid of grids) {
      expect(grid?.classList.contains(directoryStyles.grid)).toBe(true);
      expect(grid?.classList.contains(directoryStyles.desktopGrid)).toBe(
        isDesktop,
      );
    }
  },
);

it('groups numeric setpoints, coalesces equal decimals, and puts missing setpoints last', () => {
  render(<ZonesView {...props({ grouping: 'temperature' })} />);
  expect(headings()).toEqual(['0.0 °C (1)', '12.0 °C (3)', 'No target (2)']);
  expect(cards()).toEqual([
    'Opal',
    'Amber',
    'Jade',
    'Quartz',
    'Basalt',
    'Onyx',
  ]);
});

it('uses one localized decimal for setpoints in group headings and cards', () => {
  const french = createTranslator('fr');
  render(
    <ZonesView
      {...props({
        grouping: 'temperature',
        language: 'fr',
        t: french,
        zones: [zone(1, 'Quartz', { target_temperature_c: '5' })],
      })}
    />,
  );
  expect(headings()).toEqual(['5,0 °C (1)']);
  expect(within(screen.getByRole('article')).getByText('5,0 °C')).toBeTruthy();
});

it('searches names, blocks, and current box codes without displaying the code', async () => {
  const user = userEvent.setup();
  render(<ZonesView {...props()} />);
  const search = screen.getByRole('searchbox');
  await user.type(search, ' test-box-915 ');
  expect(cards()).toEqual(['Quartz']);
  expect(screen.queryByText('TEST-BOX-915')).toBeNull();
  expect(screen.getByText('/6 shown', { exact: false }).textContent).toBe(
    '1/6 shown',
  );
  await user.clear(search);
  await user.type(search, 'EAST WING');
  expect(cards()).toEqual(['Jade', 'Onyx']);
  await user.clear(search);
  await user.type(search, 'opal');
  expect(cards()).toEqual(['Opal']);
});

it('offers configured blocks, including empty ones, and resets combined filters', async () => {
  const user = userEvent.setup();
  render(<ZonesView {...props()} />);
  const block = screen.getByRole('combobox', { name: t('zonesFilterBlock') });
  await user.selectOptions(block, 'none');
  expect(cards()).toEqual(['Basalt']);
  await user.selectOptions(block, '23');
  expect(screen.getByText(t('zonesFilterEmpty'))).toBeTruthy();
  const reset = screen.getByRole('button', { name: t('overviewResetFilters') });
  await user.click(reset);
  expect(cards()).toHaveLength(6);
  expect((reset as HTMLButtonElement).disabled).toBe(true);
});

it.each([
  ['normal', ['Jade', 'Opal']],
  ['watch', ['Quartz']],
  ['out', ['Amber']],
  ['no-reading', ['Basalt']],
])(
  'filters temperature by %s without recomputing server levels',
  async (value, names) => {
    const user = userEvent.setup();
    render(<ZonesView {...props()} />);
    await user.selectOptions(
      screen.getByRole('combobox', { name: t('zonesFilterTemperatureLevel') }),
      value,
    );
    expect(cards()).toEqual(names);
  },
);

it.each([
  ['available', ['Jade', 'Onyx', 'Opal']],
  ['full', ['Amber', 'Quartz']],
])(
  'filters occupancy by %s, leaving unknown capacity unclassified',
  async (value, names) => {
    const user = userEvent.setup();
    render(<ZonesView {...props()} />);
    await user.selectOptions(
      screen.getByRole('combobox', { name: t('zoneOccupancy') }),
      value,
    );
    expect(cards()).toEqual(names);
  },
);

it('saves the grouping choice and reflects the restored profile preference', async () => {
  const user = userEvent.setup();
  const initial = props({ grouping: 'temperature' });
  const { rerender } = render(<ZonesView {...initial} />);
  const selector = within(
    screen.getByRole('group', { name: t('zonesGroupBy') }),
  );
  expect(
    selector
      .getByRole('button', { name: t('temperature') })
      .getAttribute('aria-pressed'),
  ).toBe('true');
  await user.click(
    selector.getByRole('button', { name: t('zonesFilterBlock') }),
  );
  expect(initial.onGroupingChange).toHaveBeenCalledExactlyOnceWith('block');
  rerender(<ZonesView {...initial} grouping="block" />);
  expect(
    selector
      .getByRole('button', { name: t('zonesFilterBlock') })
      .getAttribute('aria-pressed'),
  ).toBe('true');
  expect(headings()[0]).toBe('East wing (2)');
});

it('renders zero as a reading, no reading as an em dash, and keeps card navigation', async () => {
  const user = userEvent.setup();
  const zero = zone(1, 'Quartz', {
    target_temperature_c: '0',
    capacity: 0,
    box_count: 0,
    thermal_monitoring: monitoring(0, 'normal'),
    latest_salinity: {
      id: 1,
      salinity_psu: '0',
      measured_on: '2026-01-01',
      notes: '',
      editable_until: '2026-01-02',
      created_at: '2026-01-01T00:00:00Z',
      can_edit: true,
    },
  });
  const missing = { ...zones[4], box_count: 7 };
  const initial = props({ zones: [zero, missing] });
  render(<ZonesView {...initial} />);
  const zeroCard = screen.getByRole('button', {
    name: 'Quartz',
    description: /0\.0 °C.*Normal.*0\.0 PSU.*0 \/ 0/,
  });
  expect(within(zeroCard).getAllByText('0.0 °C')).toHaveLength(2);
  expect(within(zeroCard).getByText('0.0 PSU')).toBeTruthy();
  expect(within(zeroCard).getByText('0 / 0')).toBeTruthy();
  expect(
    zeroCard.querySelector<HTMLElement>(`.${cardStyles.track} > span`)?.style
      .inlineSize,
  ).toBe('100%');
  expect(zeroCard.querySelector(`.${sparkline.levelNormal} svg`)).toBeTruthy();
  const missingCard = screen.getByRole('button', { name: 'Basalt' });
  expect(within(missingCard).getAllByText('—')).toHaveLength(3);
  expect(within(missingCard).getByText('7', { exact: true })).toBeTruthy();
  expect(within(missingCard).queryByText(/7\s*\//)).toBeNull();
  expect(missingCard.querySelector(`.${cardStyles.track}`)).toBeNull();
  expect(missingCard.querySelector(`.${sparkline.curveSlot}`)).toBeNull();
  await user.click(zeroCard);
  expect(initial.onOpenZone).toHaveBeenCalledExactlyOnceWith(1);
});

it('keeps loading separate from an empty collection', () => {
  const initial = props({ isLoading: true, zones: [] });
  const { rerender } = render(<ZonesView {...initial} />);
  expect(
    screen.getByText(t('zonesTitle')).closest('[aria-busy="true"]'),
  ).toBeTruthy();
  expect(screen.queryByRole('searchbox')).toBeNull();
  rerender(<ZonesView {...initial} isLoading={false} />);
  expect(screen.getByText(t('zonesEmpty'))).toBeTruthy();
});
