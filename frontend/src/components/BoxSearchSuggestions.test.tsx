import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { renderWithLocale } from '../test/renderWithLocale';
import type { BiologicalMeasurement, BoxItem } from '../types';
import { filterBoxes } from '../utils/boxLookup';
import PilotageView from './PilotageView';
import QrReader from './QrReader';

beforeAll(() => {
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = vi.fn();
  }
});

function makeMeasurement(
  polypCount: number,
  ephyraeCount: number,
  measuredOn = '2026-12-20',
): BiologicalMeasurement {
  return {
    id: 1,
    measured_on: measuredOn,
    polyp_count: polypCount,
    polyp_count_estimated: false,
    ephyrae_count: ephyraeCount,
    ephyrae_count_estimated: false,
    salinity_psu: null,
    culture_status: null,
    needs_attention: false,
    notes: null,
    user: 'tech',
    user_identity: null,
    created_at: `${measuredOn}T10:00:00Z`,
    can_edit: false,
    edit_deadline: null,
    edit_restriction: null,
  } as BiologicalMeasurement;
}

function makeBox(
  id: number,
  overrides: Partial<BoxItem> & {
    zoneName?: string | null;
    speciesName?: string;
  } = {},
): BoxItem {
  const {
    zoneName = 'Zone froide',
    speciesName = 'Aurelia aurita',
    ...rest
  } = overrides;
  const species = {
    id: 1,
    scientific_name: speciesName,
    common_name: '',
    genus_species_code: 'AAU',
  };
  return {
    id,
    global_code: `AAU-LAB-${String(id).padStart(3, '0')}`,
    previous_global_code: '',
    former_codes: [],
    local_code: '',
    box_number: String(id),
    status: 'active',
    organization: { id: 1, name: 'Lab Alpha', slug: 'lab-alpha' },
    species,
    strain: {
      id: 1,
      code: 'AAU-LAB-1',
      number: 1,
      origin_code: 'LAB',
      species,
    },
    thermal_zone: zoneName
      ? {
          id: 10,
          name: zoneName,
          zone_type: 'incubator',
          target_temperature_c: '15.0',
          capacity: null,
          is_active: true,
        }
      : null,
    entered_on: '2026-01-01',
    current_location_started_at: null,
    latest_measurement: makeMeasurement(12, 3),
    current_polyp_state: { polyp_count: 12, revision: '1', source: null },
    latest_salinity_psu: null,
    ...rest,
  };
}

function renderPilotage({
  boxes,
  search,
  isPhoneLayout = false,
  restoredSearchFilter,
  onRequestBoxCollection = vi.fn(),
  onSelectSearchResult = vi.fn(),
}: {
  boxes: BoxItem[];
  search: string;
  isPhoneLayout?: boolean;
  restoredSearchFilter?: 'active' | 'inactive' | 'all';
  onRequestBoxCollection?: () => void;
  onSelectSearchResult?: (
    id: number,
    snapshot: { query: string; filter: 'active' | 'inactive' | 'all' },
  ) => void;
}) {
  const searchResults = filterBoxes(boxes, search);
  return renderWithLocale('fr', (t) => (
    <PilotageView
      activeOrganizationId={null}
      boxCollectionStatus="ready"
      onRequestBoxCollection={onRequestBoxCollection}
      onRetryBoxCollection={vi.fn()}
      onOpenQrReader={vi.fn()}
      exportOptions={null}
      isLoading={false}
      isCreateBoxOpen={false}
      isPhoneLayout={isPhoneLayout}
      isOptionsLoading={false}
      restoredSearchFilter={restoredSearchFilter}
      profile={null}
      recentBoxes={[]}
      search={search}
      searchResults={searchResults}
      onCreateBox={vi.fn()}
      onResolveBoxCreation={vi.fn()}
      isOperationCurrent={() => true}
      onCreateBoxOpenChange={vi.fn()}
      onRequestOptions={vi.fn()}
      t={t}
      onSearch={vi.fn()}
      onSelectBox={vi.fn()}
      onSelectSearchResult={onSelectSearchResult}
      onOpenBoxByCode={vi.fn()}
      onOpenZone={vi.fn()}
      onOpenOverview={vi.fn()}
      zones={[]}
    />
  ));
}

describe('Box search suggestions', () => {
  it('shows only the matched former code as a secondary line and preserves 0 readings', () => {
    const boxes = [
      makeBox(1, {
        global_code: 'NEW-LAB-001',
        former_codes: ['OLD-LAB-001', 'OTHER-OLD-999'],
        latest_measurement: makeMeasurement(0, 0, '2026-12-20'),
        zoneName: null,
      }),
    ];

    renderPilotage({ boxes, search: 'OLD-LAB-001' });

    const option = screen.getByRole('option');
    expect(within(option).getByText('NEW-LAB-001')).toBeTruthy();
    expect(within(option).getByText('Ancien code : OLD-LAB-001')).toBeTruthy();
    expect(within(option).queryByText(/OTHER-OLD-999/)).toBeNull();
    expect(within(option).getByText('Aurelia aurita')).toBeTruthy();
    expect(within(option).getByText('0 polypes')).toBeTruthy();
    expect(within(option).getByText('0 éphyr.')).toBeTruthy();
    expect(within(option).getByText('20 déc. 2026')).toBeTruthy();
    expect(within(option).getByText('Sans emplacement')).toBeTruthy();
  });

  it('hides suggestions below 2 characters, keeps exact Enter lookup, and prefetches on focus', async () => {
    const user = userEvent.setup();
    const onRequestBoxCollection = vi.fn();
    const onSelectSearchResult = vi.fn();
    const boxes = [
      makeBox(1, { global_code: 'A', box_number: '1' }),
      makeBox(2, { global_code: 'AB-002', box_number: '2' }),
    ];

    renderPilotage({
      boxes,
      search: 'A',
      onRequestBoxCollection,
      onSelectSearchResult,
    });

    expect(screen.queryAllByRole('option')).toHaveLength(0);
    const input = screen.getByRole('searchbox');
    await user.click(input);
    expect(onRequestBoxCollection).toHaveBeenCalledTimes(1);

    await user.keyboard('{Enter}');
    expect(onSelectSearchResult).toHaveBeenCalledWith(1, {
      query: 'A',
      filter: 'active',
    });
  });

  it('keeps pending_review boxes visible only under All', async () => {
    const user = userEvent.setup();
    const boxes = [
      makeBox(1, { global_code: 'REV-001', status: 'active' }),
      makeBox(2, { global_code: 'REV-002', status: 'pending_review' }),
      makeBox(3, { global_code: 'REV-003', status: 'inactive' }),
    ];

    renderPilotage({ boxes, search: 'REV' });

    expect(screen.getAllByRole('option')).toHaveLength(1);
    expect(screen.getByText('REV-001')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Inactives' }));
    expect(screen.getAllByRole('option')).toHaveLength(1);
    expect(screen.getByText('REV-003')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Toutes' }));
    expect(screen.getAllByRole('option')).toHaveLength(3);
    expect(screen.getByText('REV-002')).toBeTruthy();
  });

  it('adds 15 rows per Voir plus click on desktop and continues arrow navigation into added rows', async () => {
    const user = userEvent.setup();
    const boxes = Array.from({ length: 32 }, (_, index) =>
      makeBox(index + 1, {
        global_code: `BULK-${String(index + 1).padStart(3, '0')}`,
      }),
    );

    renderPilotage({ boxes, search: 'BULK', isPhoneLayout: false });

    expect(screen.getByText('15 sur 32')).toBeTruthy();
    expect(screen.getAllByRole('option')).toHaveLength(15);

    const loadMore = screen.getByRole('button', { name: 'Voir plus' });
    await user.click(loadMore);

    expect(screen.getByText('30 sur 32')).toBeTruthy();
    expect(screen.getAllByRole('option')).toHaveLength(30);
    expect(document.activeElement?.id).toBe('box-search-result-16');

    // ArrowDown continues into the newly revealed rows from the 16th row.
    const input = screen.getByRole('searchbox');
    await user.click(input);
    await user.keyboard('{ArrowDown}');
    expect(input.getAttribute('aria-activedescendant')).toBe(
      'box-search-result-17',
    );

    await user.click(screen.getByRole('button', { name: 'Voir plus' }));
    expect(screen.getAllByRole('option')).toHaveLength(32);
    expect(screen.queryByRole('button', { name: 'Voir plus' })).toBeNull();
    expect(screen.getByText('32')).toBeTruthy();
  });

  it('adds 5 rows per Voir plus click on phone Pilotage', async () => {
    const user = userEvent.setup();
    const boxes = Array.from({ length: 12 }, (_, index) =>
      makeBox(index + 1, {
        global_code: `PHN-${String(index + 1).padStart(3, '0')}`,
      }),
    );

    renderPilotage({
      boxes,
      search: 'PHN',
      isPhoneLayout: true,
      restoredSearchFilter: 'active',
    });

    expect(screen.getByText('5 sur 12')).toBeTruthy();
    expect(screen.getAllByRole('option')).toHaveLength(5);

    await user.click(screen.getByRole('button', { name: 'Voir plus' }));
    expect(screen.getByText('10 sur 12')).toBeTruthy();
    expect(screen.getAllByRole('option')).toHaveLength(10);
  });

  it('renders unified row content, former code, Voir plus (+5), and search snapshot in the QR reader search', async () => {
    const user = userEvent.setup();
    const onSelectSearchResult = vi.fn();
    const boxes = [
      makeBox(1, {
        global_code: 'CUR-001',
        former_codes: ['MOD-OLD-001'],
        latest_measurement: makeMeasurement(0, 4, '2026-12-19'),
        zoneName: 'Incubateur B',
      }),
      ...Array.from({ length: 7 }, (_, index) =>
        makeBox(index + 2, {
          global_code: `MOD-${index + 2}`,
          latest_measurement: null,
          zoneName: null,
        }),
      ),
    ];

    renderWithLocale('fr', (t) => (
      <QrReader
        boxes={boxes}
        recentBoxes={[]}
        boxCollectionStatus="ready"
        onRequestBoxCollection={vi.fn()}
        onRetryBoxCollection={vi.fn()}
        onResolveBoxCode={vi.fn().mockResolvedValue(null)}
        initialSearch={{ query: 'MOD', filter: 'active' }}
        isPhoneLayout
        onClose={vi.fn()}
        onOpenScannedBox={vi.fn()}
        onSelectBox={vi.fn()}
        onSelectSearchResult={onSelectSearchResult}
        t={t}
      />
    ));

    expect(screen.getByText('5 sur 8')).toBeTruthy();
    const firstOption = screen.getAllByRole('option')[0];
    expect(within(firstOption).getByText('CUR-001')).toBeTruthy();
    expect(
      within(firstOption).getByText('Ancien code : MOD-OLD-001'),
    ).toBeTruthy();
    expect(within(firstOption).getByText('0 polypes')).toBeTruthy();
    expect(within(firstOption).getByText('4 éphyr.')).toBeTruthy();
    expect(within(firstOption).getByText('19 déc. 2026')).toBeTruthy();
    expect(within(firstOption).getByText('Incubateur B')).toBeTruthy();

    const secondOption = screen.getAllByRole('option')[1];
    expect(
      within(secondOption).getByText('Aucun relevé pour cette boîte.'),
    ).toBeTruthy();
    expect(within(secondOption).getByText('Sans emplacement')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Voir plus' }));
    expect(screen.getAllByRole('option')).toHaveLength(8);
    expect(screen.queryByRole('button', { name: 'Voir plus' })).toBeNull();

    await user.click(firstOption);
    expect(onSelectSearchResult).toHaveBeenCalledWith(1, {
      query: 'MOD',
      filter: 'active',
    });
  });
});
