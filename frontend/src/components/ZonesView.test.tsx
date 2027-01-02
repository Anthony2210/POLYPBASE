import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, it, vi } from 'vitest';
import { apiGet } from '../api/client';
import { createTranslator } from '../i18n';
import { renderWithLocale } from '../test/renderWithLocale';
import type { BiologicalMeasurement, BoxItem, ThermalZone } from '../types';
import { ZoneBoxesPage } from './ZonesView';

vi.mock('../api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../api/client')>()),
  apiGet: vi.fn(),
}));

beforeEach(() => {
  vi.stubGlobal('matchMedia', (media: string) => ({
    media,
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  vi.mocked(apiGet)
    .mockReset()
    .mockRejectedValue(new Error('Synthetic preview failure'));
});

const t = createTranslator('fr');
const zone: ThermalZone = {
  id: 21,
  name: 'Armoire synthétique',
  organization: { id: 1, name: 'Lab', slug: 'lab' },
  zone_type: 'cabinet',
  target_temperature_c: null,
  capacity: null,
  salinity_psu: null,
  is_active: true,
  box_count: 77,
  latest_temperature: null,
  latest_salinity: null,
  probes: [],
  current_polyp_totals: { polyp_count: 0, unknown_box_count: 0 },
};

function box(
  id: number,
  globalCode: string,
  speciesId: number,
  polypCount: number | null,
  ephyraeCount: number | null,
  entered: string | null,
  measured: string | null,
): BoxItem {
  const species = {
    id: speciesId,
    scientific_name: speciesId === 1 ? 'Synthetica alpha' : 'Synthetica beta',
    genus_species_code: `SYN-${speciesId}`,
    common_name: '',
  };
  return {
    id,
    global_code: globalCode,
    local_code: `Local-${id}`,
    box_number: String(id),
    status: 'active',
    organization: zone.organization,
    species,
    strain: {
      id,
      code: `STRAIN-${id}`,
      number: id,
      origin_code: 'QA',
      species,
    },
    thermal_zone: zone,
    entered_on: entered,
    current_location_started_at: entered,
    latest_measurement: measured
      ? ({
          id,
          measured_on: measured,
          polyp_count: 987,
          polyp_count_estimated: true,
          ephyrae_count: ephyraeCount,
          ephyrae_count_estimated: id === 1,
        } as BiologicalMeasurement)
      : null,
    current_polyp_state: {
      polyp_count: polypCount,
      revision: String(id),
      source:
        polypCount == null
          ? null
          : {
              id,
              kind: measured ? 'subculture' : 'subculture_initialization',
              timestamp: entered,
            },
    },
    latest_salinity_psu: null,
  };
}

const zero = box(1, 'B-10', 1, 0, 0, '2026-10-10T12:00:00Z', '2026-11-02');
const present = box(2, 'A-1', 2, 20, 7, '2026-10-03T12:00:00Z', '2026-11-11');
const missing = box(3, 'B-2', 1, null, null, null, null);
const undated = box(4, 'C-1', 2, 10, null, null, null);
const otherZone = {
  ...present,
  id: 55,
  global_code: 'OUTSIDE',
  thermal_zone: { ...zone, id: 22 },
};
const boxes = [present, zero, undated, missing, otherZone];

function renderPage(
  overrides: Partial<Parameters<typeof ZoneBoxesPage>[0]> = {},
) {
  const props = {
    boxes,
    isLoading: false,
    language: 'fr' as const,
    zone,
    onBack: vi.fn(),
    onOpenBox: vi.fn(),
    t,
    ...overrides,
  };
  const view = renderWithLocale('fr', () => <ZoneBoxesPage {...props} />);
  return { ...view, ...props };
}

function codes() {
  return screen
    .getAllByRole('rowheader')
    .map((header) => within(header).getByRole('link').textContent);
}

function valuesFor(code: string) {
  const row = screen.getByRole('link', { name: code }).closest('[role="row"]');
  if (!(row instanceof HTMLElement)) throw new Error('Missing box row');
  return within(row)
    .getAllByRole('cell')
    .map((cell) => cell.textContent);
}

it('keeps Back first and usable while the directory loads and when its location is missing', async () => {
  const user = userEvent.setup();
  const { rerender, ...props } = renderPage({ zone: null, isLoading: true });
  expect(screen.getByText(t('zoneBoxesDirectoryTitle'))).toBeTruthy();
  const back = screen.getByRole('button', { name: t('back') });
  await user.tab();
  expect(document.activeElement).toBe(back);
  await user.keyboard('{Enter}');

  rerender(<ZoneBoxesPage {...props} isLoading={false} />);
  expect(screen.getByText(t('noZone'))).toBeTruthy();
  expect(document.activeElement).toBe(back);
  await user.click(back);
  expect(props.onBack).toHaveBeenCalledTimes(2);
});

it('orders species then natural box code across strains, counts distinct species and preserves the original values', () => {
  renderPage();
  expect(
    screen.getByRole('heading', { name: zone.name, level: 1 }),
  ).toBeTruthy();
  expect(
    screen.getByText('Boîtes', { selector: 'dt' }).nextElementSibling
      ?.textContent,
  ).toBe('4');
  expect(
    screen.getByText('Espèces', { selector: 'dt' }).nextElementSibling
      ?.textContent,
  ).toBe('2');
  expect(codes()).toEqual(['B-2', 'B-10', 'A-1', 'C-1']);
  expect(screen.getAllByText('Synthetica alpha')).toHaveLength(2);
  expect(screen.queryByText(/STRAIN-|OUTSIDE/)).toBeNull();
  expect(valuesFor('B-2')).toEqual(['—', '—', '—', '—']);
  expect(valuesFor('B-10')).toEqual([
    '0',
    '0* Estimation',
    '10 oct. 2026',
    '2 nov. 2026',
  ]);
  expect(valuesFor('C-1')).toEqual(['10', '—', '—', '—']);
  expect(apiGet).not.toHaveBeenCalled();
});

it('uses singular labels for one box and preserves a real estimate from the current source', () => {
  renderPage({
    boxes: [
      {
        ...zero,
        current_polyp_state: {
          ...zero.current_polyp_state,
          source: { id: zero.id, kind: 'measurement', timestamp: null },
        },
      },
    ],
  });
  expect(
    screen.getByText('Boîte', { selector: 'dt' }).nextElementSibling
      ?.textContent,
  ).toBe('1');
  expect(
    screen.getByText('Espèce', { selector: 'dt' }).nextElementSibling
      ?.textContent,
  ).toBe('1');
  expect(valuesFor('B-10')[0]).toBe('0* Estimation');
});

it('shows zero totals and the empty state when no boxes are in this location', () => {
  renderPage({ boxes: [otherZone] });
  expect(
    screen.getByText('Boîtes', { selector: 'dt' }).nextElementSibling
      ?.textContent,
  ).toBe('0');
  expect(
    screen.getByText('Espèces', { selector: 'dt' }).nextElementSibling
      ?.textContent,
  ).toBe('0');
  expect(screen.getByRole('status').textContent).toBe(
    t('zoneBoxesDirectoryEmpty'),
  );
  expect(screen.queryByRole('table')).toBeNull();
});

it.each([
  [t('polyps'), ['A-1', 'C-1', 'B-10', 'B-2'], ['B-10', 'C-1', 'A-1', 'B-2']],
  [
    t('ephyraeFull'),
    ['A-1', 'B-10', 'B-2', 'C-1'],
    ['B-10', 'A-1', 'B-2', 'C-1'],
  ],
  [
    t('zoneCurrentStaySince'),
    ['B-10', 'A-1', 'B-2', 'C-1'],
    ['A-1', 'B-10', 'B-2', 'C-1'],
  ],
  [
    t('commonLatestRecord'),
    ['A-1', 'B-10', 'B-2', 'C-1'],
    ['B-10', 'A-1', 'B-2', 'C-1'],
  ],
])(
  'sorts %s both ways with empty values last',
  async (name, descending, ascending) => {
    const user = userEvent.setup();
    renderPage();
    const column = screen.getByRole('columnheader', { name });
    await user.click(within(column).getByRole('button'));
    expect(column.getAttribute('aria-sort')).toBe('descending');
    expect(codes()).toEqual(descending);
    await user.keyboard(' ');
    expect(column.getAttribute('aria-sort')).toBe('ascending');
    expect(codes()).toEqual(ascending);
  },
);

it('offers Code and Species and can reverse either with the keyboard', async () => {
  const user = userEvent.setup();
  renderPage();
  await user.tab();
  await user.tab();
  const trigger = screen.getByRole('button', { name: t('commonBox') });
  expect(document.activeElement).toBe(trigger);
  await user.keyboard('{ArrowDown}{End}{Enter}');
  expect(codes()).toEqual(['A-1', 'C-1', 'B-2', 'B-10']);
  await user.keyboard('{ArrowDown}{End}{Enter}');
  expect(codes()).toEqual(['B-2', 'B-10', 'A-1', 'C-1']);
  await user.keyboard('{ArrowDown}{Enter}');
  expect(codes()).toEqual(['A-1', 'B-2', 'B-10', 'C-1']);
  await user.keyboard('{ArrowDown}{Enter}');
  expect(codes()).toEqual(['C-1', 'B-10', 'B-2', 'A-1']);
});

it('sorts phone cards with one select and a keyboard-accessible reverse control', async () => {
  vi.stubGlobal('matchMedia', (media: string) => ({
    media,
    matches: media.includes('max-width: 759px'),
    addEventListener() {},
    removeEventListener() {},
  }));
  const user = userEvent.setup();
  renderPage();
  const select = screen.getByRole<HTMLSelectElement>('combobox', {
    name: t('commonSortBy'),
  });
  expect(select.value).toBe('species');
  expect(
    screen.getAllByRole('option').map((option) => option.textContent),
  ).toEqual([
    t('speciesDetailCode'),
    t('commonSpecies'),
    t('polyps'),
    t('ephyraeFull'),
    t('zoneCurrentStaySince'),
    t('commonLatestRecord'),
  ]);
  expect(within(screen.getByRole('table')).queryByRole('button')).toBeNull();
  await user.selectOptions(select, 'ephyrae');
  expect(codes()).toEqual(['A-1', 'B-10', 'B-2', 'C-1']);
  await user.tab();
  const reverse = screen.getByRole('button', {
    name: t('commonSortSwitchAscending'),
  });
  expect(document.activeElement).toBe(reverse);
  await user.keyboard('{Enter}');
  expect(codes()).toEqual(['B-10', 'A-1', 'B-2', 'C-1']);
  expect(reverse.getAttribute('aria-label')).toBe(
    t('commonSortSwitchDescending'),
  );
  expect(select.value).toBe('ephyrae');
});

it('opens a lazy preview on hover and follows the box on click', async () => {
  const user = userEvent.setup();
  const { onOpenBox } = renderPage();
  const link = screen.getByRole('link', { name: 'B-10' });
  await user.hover(link);
  expect(await screen.findByRole('dialog', { name: 'B-10' })).toBeTruthy();
  expect(apiGet).toHaveBeenCalledWith('/api/boxes/1/', expect.anything());
  await user.click(link);
  expect(onOpenBox).toHaveBeenCalledWith(1);
});

it('preserves Ctrl+click and opens the focused box with Enter', async () => {
  const user = userEvent.setup();
  const { onOpenBox } = renderPage();
  const link = screen.getByRole('link', { name: 'B-2' });
  expect(link.getAttribute('href')).toBe('/boxes/B-2');
  const nativeClick = vi.fn((event: MouseEvent) => {
    expect(event.defaultPrevented).toBe(false);
    event.preventDefault();
  });
  document.addEventListener('click', nativeClick, { once: true });
  await user.keyboard('{Control>}');
  await user.click(link);
  await user.keyboard('{/Control}');
  expect(nativeClick).toHaveBeenCalledOnce();
  expect(onOpenBox).not.toHaveBeenCalled();

  await user.tab({ shift: true });
  await user.tab();
  expect(document.activeElement).toBe(link);
  expect(await screen.findByRole('dialog', { name: 'B-2' })).toBeTruthy();
  await user.keyboard('{Enter}');
  expect(onOpenBox).toHaveBeenCalledWith(3);
});
