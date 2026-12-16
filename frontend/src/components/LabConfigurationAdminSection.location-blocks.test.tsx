import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { apiGet } = vi.hoisted(() => ({ apiGet: vi.fn() }));

vi.mock('../api/client', () => ({
  ApiError: class ApiError extends Error {
    status = 500;
    data = null;
  },
  ApiResourceCancelledError: class ApiResourceCancelledError extends Error {},
  apiGet,
}));

import { createTranslator, type TranslationKey } from '../i18n';
import type { ThermalZone } from '../types';
import LabConfigurationAdminSection from './LabConfigurationAdminSection';

const anticipated = (key: string) =>
  createTranslator('en')(key as TranslationKey);
const block = { id: 3, name: 'North rack', display_order: 1 };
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
  const t = createTranslator('en');
  return {
    onUpdateZone,
    ...renderWithLocale('en', (translator) => (
      <LabConfigurationAdminSection
        organizationId={5}
        zones={[zone]}
        onCreateZone={vi.fn()}
        onUpdateZone={onUpdateZone}
        onLoadZoneDeletion={vi.fn()}
        onDeleteZone={vi.fn()}
        onOpenZone={vi.fn()}
        onCreateLocationBlock={vi.fn()}
        onUpdateLocationBlock={vi.fn()}
        onDeleteLocationBlock={vi.fn()}
        t={translator}
      />
    )),
    t,
  };
}

import { renderWithLocale } from '../test/renderWithLocale';

describe('LabConfigurationAdminSection location blocks', () => {
  beforeEach(() => {
    apiGet.mockReset().mockResolvedValue({ results: [block], next: null });
  });

  it('loads block options and assigns or clears a location block', async () => {
    const user = userEvent.setup();
    const { onUpdateZone } = renderSection();
    const selector = await screen.findByLabelText(
      anticipated('adminLabAssignBlock'),
    );

    await user.selectOptions(selector, String(block.id));
    await waitFor(() =>
      expect(onUpdateZone).toHaveBeenCalledWith(11, { block_id: 3 }),
    );
    await user.selectOptions(selector, '');
    await waitFor(() =>
      expect(onUpdateZone).toHaveBeenLastCalledWith(11, { block_id: null }),
    );
  });
});
