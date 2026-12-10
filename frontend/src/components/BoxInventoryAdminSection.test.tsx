import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { apiGet } from '../api/client';
import { createTranslator } from '../i18n';
import type { BoxInventoryResponse, UserProfile } from '../types';
import BoxInventoryAdminSection from './BoxInventoryAdminSection';

vi.mock('../api/client', () => ({ apiGet: vi.fn() }));

const response: BoxInventoryResponse = {
  count: 1,
  next: null,
  previous: null,
  results: [
    {
      id: 17,
      global_code: 'DEMO-AAU-1.001',
      local_code: 'AAU-1.001',
      status: 'active',
      species: {
        id: 42,
        scientific_name: 'Aurelia aurita',
        common_name: '',
        genus_species_code: 'AAU',
      },
      thermal_zone: null,
      created_on: '2026-01-01',
      inventory_created_on: '2026-01-01',
      latest_measurement: null,
      current_polyp_state: {
        polyp_count: null,
        revision: 'demo',
        source: null,
      },
      last_location: null,
    },
  ],
  summary: {
    pending_review_count: 0,
    active_without_location_count: 0,
    pending_without_location_count: 0,
  },
  filter_options: { creation_years: [], reference_date: '2026-01-01' },
  selection: { eligible_count: 0, max_count: 0 },
};

const profile = {
  is_superuser: false,
  active_organization: { id: 7 },
  memberships: [{ organization: { id: 7 }, role: 'admin' }],
} as UserProfile;

it('links an inventory box species to its member-facing species page', async () => {
  vi.mocked(apiGet).mockResolvedValue(response);
  const onOpenMemberSpecies = vi.fn();

  render(
    <BoxInventoryAdminSection
      language="fr"
      profile={profile}
      onAssignLocation={async () => {}}
      onBatchQualify={async () => ({
        requested_count: 0,
        success_count: 0,
        failure_count: 0,
        active_with_location_count: 0,
        active_without_location_count: 0,
        successes: [],
        failures: [],
      })}
      onDeactivate={async () => {}}
      onOpenBox={vi.fn()}
      onOpenZone={vi.fn()}
      onOpenMemberSpecies={onOpenMemberSpecies}
      onQualify={async () => {}}
      onReactivate={async () => {}}
      t={createTranslator('fr')}
      zones={[]}
    />,
  );

  const speciesLink = await screen.findByRole('link', {
    name: 'Aurelia aurita',
  });
  expect(speciesLink.getAttribute('href')).toBe('/species/42');
  expect(speciesLink.classList.contains('entity-link')).toBe(true);
  fireEvent.click(speciesLink);
  expect(onOpenMemberSpecies).toHaveBeenCalledWith(42);
});

it('keeps the species name as plain text when no page can be resolved', async () => {
  vi.mocked(apiGet).mockResolvedValue(response);

  render(
    <BoxInventoryAdminSection
      language="fr"
      profile={null}
      onAssignLocation={async () => {}}
      onBatchQualify={async () => ({
        requested_count: 0,
        success_count: 0,
        failure_count: 0,
        active_with_location_count: 0,
        active_without_location_count: 0,
        successes: [],
        failures: [],
      })}
      onDeactivate={async () => {}}
      onOpenBox={vi.fn()}
      onOpenZone={vi.fn()}
      onOpenMemberSpecies={vi.fn()}
      onQualify={async () => {}}
      onReactivate={async () => {}}
      t={createTranslator('fr')}
      zones={[]}
    />,
  );

  expect(await screen.findByText('Aurelia aurita')).toBeDefined();
  expect(screen.queryByRole('link', { name: 'Aurelia aurita' })).toBeNull();
});
