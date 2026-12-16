import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { apiGet } = vi.hoisted(() => ({ apiGet: vi.fn() }));

vi.mock('../api/client', () => ({
  ApiError: class ApiError extends Error {
    status = 500;
    data = null;
  },
  ApiResourceCancelledError: class ApiResourceCancelledError extends Error {},
  apiGet,
}));

import { createTranslator } from '../i18n';
import type { ThermalZone } from '../types';
import LabConfigurationAdminSection from './LabConfigurationAdminSection';

const t = createTranslator('en');
const block = { id: 3, name: 'North rack' };
const zone = {
  id: 11,
  name: 'Cold room',
  zone_type: 'cabinet',
  organization: { id: 5, name: 'Demo Lab', slug: null },
  target_temperature_c: null,
  capacity: null,
  salinity_psu: null,
  is_active: true,
  box_count: 0,
  current_polyp_totals: { polyp_count: 0, unknown_box_count: 0 },
  latest_temperature: null,
  latest_salinity: null,
  probes: [],
  block: null,
} as ThermalZone;

function renderSection(onUpdateZone = vi.fn().mockResolvedValue(undefined)) {
  const onSetLocationBlockLocations = vi.fn().mockResolvedValue(undefined);
  return {
    onUpdateZone,
    onSetLocationBlockLocations,
    ...renderWithLocale('en', (translator) => (
      <LabConfigurationAdminSection
        organizationId={5}
        zones={[zone, { ...zone, id: 12, name: 'Warm room', block }]}
        onCreateZone={vi.fn()}
        onUpdateZone={onUpdateZone}
        onLoadZoneDeletion={vi.fn().mockResolvedValue({
          status: 'ready',
          deletable: false,
          reasons: [],
          box_count: 0,
        })}
        onDeleteZone={vi.fn()}
        onOpenZone={vi.fn()}
        onCreateLocationBlock={vi.fn()}
        onUpdateLocationBlock={vi.fn()}
        onDeleteLocationBlock={vi.fn()}
        onSetLocationBlockLocations={onSetLocationBlockLocations}
        t={translator}
      />
    )),
    t,
  };
}

import { renderWithLocale } from '../test/renderWithLocale';

describe('LabConfigurationAdminSection location blocks', () => {
  beforeAll(() => {
    globalThis.ResizeObserver ??= class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  });

  beforeEach(() => {
    apiGet.mockReset().mockResolvedValue({
      results: [block, { id: 4, name: 'alpha' }],
      next: null,
    });
  });

  it('assigns a selected location through the block membership dialog', async () => {
    const user = userEvent.setup();
    const { onSetLocationBlockLocations } = renderSection();
    const group = within(
      await screen.findByRole('region', { name: 'North rack (1)' }),
    );
    await user.click(
      group.getByRole('button', {
        name: `${t('boxInventoryActions')} North rack`,
      }),
    );
    await user.click(
      within(screen.getByRole('menu')).getByRole('menuitem', {
        name: t('adminLabChooseLocations'),
      }),
    );
    const dialog = within(screen.getByRole('dialog'));
    expect(
      (dialog.getByRole('checkbox', { name: 'Warm room' }) as HTMLInputElement)
        .checked,
    ).toBe(true);
    await user.type(dialog.getByRole('searchbox'), 'cold');
    expect(dialog.queryByRole('checkbox', { name: 'Warm room' })).toBeNull();
    await user.click(dialog.getByRole('checkbox', { name: 'Cold room' }));
    await user.click(screen.getByRole('button', { name: t('commonSave') }));
    await waitFor(() =>
      expect(onSetLocationBlockLocations).toHaveBeenCalledWith(3, [12, 11]),
    );
  });

  it('renders ordered groups, empty blocks and unassigned locations without a block column', async () => {
    const user = userEvent.setup();
    renderSection();
    const groups = await screen.findAllByRole('heading', { level: 3 });
    expect(groups.map((heading) => heading.textContent)).toEqual([
      'alpha (0)',
      'North rack (1)',
      'No block (1)',
    ]);
    const addLocation = screen.getByRole('button', {
      name: t('adminLabAddLocation'),
    });
    expect(addLocation.classList.contains('secondary-button')).toBe(true);
    expect(addLocation.querySelectorAll('svg')).toHaveLength(0);
    const blockGroup = screen.getByRole('region', { name: 'North rack (1)' });
    const blockTitle = within(blockGroup).getByRole('heading', {
      name: 'North rack (1)',
    });
    const actions = within(blockGroup).getByRole('button', {
      name: `${t('boxInventoryActions')} North rack`,
    });

    expect(
      blockTitle.compareDocumentPosition(actions) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    await user.click(actions);
    expect(
      within(screen.getByRole('menu')).getByRole('menuitem', {
        name: t('adminLabChooseLocations'),
      }),
    ).toBeTruthy();
    await user.keyboard('{Escape}');
    const empty = within(screen.getByRole('region', { name: 'alpha (0)' }));
    expect(
      within(empty.getByRole('table')).getByText(t('adminLabNoLocations')),
    ).toBeTruthy();
    const unassigned = within(
      screen.getByRole('region', { name: 'No block (1)' }),
    );
    expect(unassigned.getByRole('link', { name: 'Cold room' })).toBeTruthy();
    expect(
      unassigned.queryByRole('button', {
        name: `${t('boxInventoryActions')} No block`,
      }),
    ).toBeNull();
    expect(
      screen.queryByRole('columnheader', { name: 'Location block' }),
    ).toBeNull();
  });

  it('opens location edit and delete actions from each row menu', async () => {
    const user = userEvent.setup();
    renderSection();
    await user.click(
      await screen.findByRole('button', {
        name: `${t('boxInventoryActions')} Warm room`,
      }),
    );
    await user.click(
      screen.getByRole('menuitem', { name: t('adminLabEditLocation') }),
    );
    const coldRoomActions = screen.getByRole('button', {
      name: `${t('boxInventoryActions')} Cold room`,
    });
    await user.click(coldRoomActions);
    expect(
      (
        screen.getByRole('menuitem', {
          name: t('adminLabEditLocation'),
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(
      within(screen.getByRole('row', { name: /Warm room/ })).queryByText(
        t('adminLabNoBlock'),
      ),
    ).toBeNull();

    await user.click(coldRoomActions);
    await user.click(
      screen.getByRole('menuitem', { name: t('adminLabDeleteLocation') }),
    );
    expect(
      await screen.findByRole('dialog', { name: /Cold room/ }),
    ).toBeTruthy();
  });
});
