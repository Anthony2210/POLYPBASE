import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { renderWithLocale } from '../test/renderWithLocale';
import type { BoxItem, OverviewBox } from '../types';
import OverviewPlanningPage from './OverviewPlanningPage';
import QrReader from './QrReader';

function makeOverviewBox(
  id: number,
  code: string,
  speciesName: string,
  zoneName: string,
): OverviewBox {
  return {
    id,
    earliest_biological_measurement_on: '2026-01-01',
    history_start_date: '2026-01-01',
    history_end_date: '2026-03-01',
    global_code: code,
    species_id: id,
    species_name: speciesName,
    strain_code: `ST-${id}`,
    thermal_zone: { id, name: zoneName },
    planned_weekday: 1,
    weekly_status: 'due_today',
    recorded_current_week: false,
    missed_weeks: [],
    locations: [],
    movements: [],
    measurements: [],
    temperatures: [],
  };
}

function makeBoxItem(
  id: number,
  code: string,
  status: 'active' | 'inactive',
): BoxItem {
  const species = {
    id: 1,
    scientific_name: 'Aurelia aurita',
    common_name: '',
    genus_species_code: 'AAU',
  };
  return {
    id,
    global_code: code,
    local_code: code,
    box_number: String(id),
    status,
    organization: { id: 1, name: 'Lab Alpha', slug: 'lab-alpha' },
    species,
    strain: {
      id: 1,
      code: 'ST-1',
      number: 1,
      origin_code: 'FR',
      species,
    },
    thermal_zone: null,
    entered_on: '2026-01-01',
    current_location_started_at: null,
    latest_measurement: null,
    current_polyp_state: { polyp_count: null, revision: '0', source: null },
    latest_salinity_psu: null,
  };
}

describe('OverviewPlanningPage defaultGrouping', () => {
  it('starts from the stored grouping preference and keeps manual changes local', async () => {
    const user = userEvent.setup();
    const boxes = [
      makeOverviewBox(1, 'AAU-001', 'Aurelia aurita', 'Room 15C'),
      makeOverviewBox(2, 'CSU-002', 'Chrysaora hysoscella', 'Room 20C'),
    ];

    renderWithLocale('en', (t) => (
      <OverviewPlanningPage
        boxes={boxes}
        save={vi.fn().mockResolvedValue(undefined)}
        planningWrites={{}}
        defaultGrouping="location"
        onOpen={vi.fn()}
        speciesLabel={(box) => box.species_name}
        t={t}
      />
    ));

    const select = screen.getByLabelText('Group by') as HTMLSelectElement;
    expect(select.value).toBe('location');

    await user.selectOptions(select, 'species');
    expect(select.value).toBe('species');

    const resetButton = screen.getByRole('button', { name: 'Reset' });
    await user.click(resetButton);
    expect(select.value).toBe('location');
  });
});

describe('QR reader search defaultSearchFilter', () => {
  it('starts from the device default search filter and keeps manual overrides local', async () => {
    const user = userEvent.setup();
    const boxes = [
      makeBoxItem(1, 'AAU-001', 'active'),
      makeBoxItem(2, 'AAU-002', 'inactive'),
    ];

    renderWithLocale('en', (t) => (
      <QrReader
        boxes={boxes}
        recentBoxes={[]}
        boxCollectionStatus="ready"
        onRequestBoxCollection={vi.fn()}
        onRetryBoxCollection={vi.fn()}
        onResolveBoxCode={vi.fn().mockResolvedValue(null)}
        defaultSearchFilter="inactive"
        isPhoneLayout
        onClose={vi.fn()}
        onOpenScannedBox={vi.fn()}
        onSelectBox={vi.fn()}
        onSelectSearchResult={vi.fn()}
        t={t}
      />
    ));

    await user.click(screen.getByRole('button', { name: 'Search by hand' }));
    await user.type(screen.getByRole('searchbox'), 'AAU');

    const inactiveButton = screen.getByRole('button', { name: 'Inactive' });
    const allButton = screen.getByRole('button', { name: 'All' });
    expect(inactiveButton.getAttribute('aria-pressed')).toBe('true');
    expect(allButton.getAttribute('aria-pressed')).toBe('false');

    await user.click(allButton);
    expect(allButton.getAttribute('aria-pressed')).toBe('true');
    expect(inactiveButton.getAttribute('aria-pressed')).toBe('false');
  });
});
