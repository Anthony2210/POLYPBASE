import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { ApiError, apiGet } from '../api/client';
import { createTranslator } from '../i18n';
import type { BoxInventoryResponse, UserProfile } from '../types';
import BoxInventoryAdminSection from './BoxInventoryAdminSection';

vi.mock('../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/client')>();
  return { ...actual, apiGet: vi.fn() };
});

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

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

const emptyResponse: BoxInventoryResponse = {
  ...response,
  count: 0,
  results: [],
};

function renderInventory() {
  return render(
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
      onOpenMemberSpecies={vi.fn()}
      onQualify={async () => {}}
      onReactivate={async () => {}}
      t={createTranslator('fr')}
      zones={[]}
    />,
  );
}

it('keeps previous rows visible while filtering and shows stale-data banner on refresh failure', async () => {
  let resolveSecond: ((value: BoxInventoryResponse) => void) | null = null;
  let rejectSecond: ((reason?: unknown) => void) | null = null;
  vi.mocked(apiGet)
    .mockResolvedValueOnce(response)
    .mockImplementationOnce(
      () =>
        new Promise<BoxInventoryResponse>((resolve, reject) => {
          resolveSecond = resolve;
          rejectSecond = reject;
        }),
    )
    .mockResolvedValueOnce(response);

  renderInventory();
  expect(await screen.findByText('Aurelia aurita')).toBeDefined();

  // Change status filter: previous row stays visible while the new request is in flight.
  fireEvent.change(screen.getByLabelText('Statut'), {
    target: { value: 'inactive' },
  });
  expect(screen.getByText('Aurelia aurita')).toBeDefined();
  expect(
    screen.getByText('Aurelia aurita').closest('[aria-busy="true"]'),
  ).not.toBeNull();

  // Refresh fails: keep displayed row and show StaleDataBanner with HH:MM + Réessayer.
  await act(async () => {
    rejectSecond?.(new ApiError(500, 'Server down'));
  });
  expect(screen.getByText('Aurelia aurita')).toBeDefined();
  const alert = screen.getByRole('alert');
  expect(alert.textContent).toMatch(/La liste affichée date de \d{2}:\d{2}/);

  fireEvent.click(screen.getByRole('button', { name: 'Réessayer' }));
  expect(await screen.findByText('Aurelia aurita')).toBeDefined();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(resolveSecond).not.toBeNull();
});

it('distinguishes filtered empty state with Clear filters from truly empty inventory', async () => {
  vi.mocked(apiGet)
    .mockResolvedValueOnce(emptyResponse)
    .mockResolvedValueOnce(emptyResponse)
    .mockResolvedValueOnce(response);

  renderInventory();

  // Truly empty inventory (no filters): no "Effacer les filtres" button.
  expect(
    await screen.findByText('Aucune boîte dans l’inventaire'),
  ).toBeDefined();
  expect(
    screen.queryByRole('button', { name: 'Effacer les filtres' }),
  ).toBeNull();

  // Apply a filter that yields 0 rows: distinct filtered empty state + "Effacer les filtres".
  fireEvent.change(screen.getByLabelText('Statut'), {
    target: { value: 'inactive' },
  });
  expect(
    await screen.findByText('Aucune boîte ne correspond à ces filtres'),
  ).toBeDefined();
  const clearButton = screen.getByRole('button', {
    name: 'Effacer les filtres',
  });
  fireEvent.click(clearButton);

  expect(await screen.findByText('Aurelia aurita')).toBeDefined();
});

it('shows InlineError on initial load failure and retries cleanly', async () => {
  vi.mocked(apiGet)
    .mockRejectedValueOnce(new ApiError(500, 'Erreur serveur'))
    .mockResolvedValueOnce(response);

  renderInventory();

  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain('Inventaire indisponible');
  expect(alert.textContent).toContain('Erreur serveur');

  fireEvent.click(screen.getByRole('button', { name: 'Réessayer' }));
  expect(await screen.findByText('Aurelia aurita')).toBeDefined();
});

it('never hides a box with 0 polyps and 0 ephyrae behind an empty state', async () => {
  vi.mocked(apiGet).mockResolvedValueOnce({
    ...response,
    results: [
      {
        ...response.results[0],
        latest_measurement: {
          measured_on: '2026-01-10',
          polyp_count: 0,
          ephyrae_count: 0,
          strobilae_count: 0,
        },
        current_polyp_state: {
          polyp_count: 0,
          revision: 'zero',
          source: 'measurement',
        },
      },
    ],
  });

  renderInventory();
  expect(await screen.findByText('Aurelia aurita')).toBeDefined();
  expect(screen.queryByText('Aucune boîte dans l’inventaire')).toBeNull();
  expect(screen.getAllByText('0').length).toBeGreaterThanOrEqual(2);
});

it('reuses filter metadata with include_meta=0 on pagination and reloads it on filter change', async () => {
  const page1Response: BoxInventoryResponse = {
    ...response,
    count: 25,
    next: '?limit=24&offset=24',
    filter_options: {
      creation_years: [2021, 2024],
      reference_date: '2026-01-01',
    },
  };
  const page2SlimResponse = {
    count: 25,
    next: null,
    previous: '?limit=24&offset=0',
    results: [
      {
        ...response.results[0],
        id: 18,
        global_code: 'DEMO-AAU-1.002',
      },
    ],
    filter_options: { reference_date: '2026-01-01' },
    selection: { eligible_count: 0, max_count: 0 },
  };
  vi.mocked(apiGet)
    .mockResolvedValueOnce(page1Response)
    .mockResolvedValueOnce(page2SlimResponse)
    .mockResolvedValueOnce(response);

  renderInventory();
  expect(await screen.findByText('DEMO-AAU-1.001')).toBeDefined();
  expect(vi.mocked(apiGet)).toHaveBeenCalledTimes(1);
  expect(vi.mocked(apiGet).mock.calls[0][0]).not.toContain('include_meta=0');
  expect(screen.getByRole('option', { name: '2021' })).toBeDefined();

  fireEvent.click(screen.getByRole('button', { name: 'Page suivante' }));
  expect(await screen.findByText('DEMO-AAU-1.002')).toBeDefined();
  expect(vi.mocked(apiGet)).toHaveBeenCalledTimes(2);
  expect(vi.mocked(apiGet).mock.calls[1][0]).toContain('offset=24');
  expect(vi.mocked(apiGet).mock.calls[1][0]).toContain('include_meta=0');
  expect(screen.getByRole('option', { name: '2021' })).toBeDefined();

  fireEvent.change(screen.getByLabelText('Statut'), {
    target: { value: 'inactive' },
  });
  expect(await screen.findByText('DEMO-AAU-1.001')).toBeDefined();
  expect(vi.mocked(apiGet)).toHaveBeenCalledTimes(3);
  expect(vi.mocked(apiGet).mock.calls[2][0]).toContain('status=inactive');
  expect(vi.mocked(apiGet).mock.calls[2][0]).not.toContain('include_meta=0');
});
