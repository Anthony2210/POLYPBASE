import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';

import { ApiError, apiGet } from '../api/client';
import { createTranslator } from '../i18n';
import type {
  BiologicalMeasurement,
  BoxInventoryItem,
  BoxInventoryResponse,
  ThermalZone,
  ThermalZoneSummary,
  UserProfile,
} from '../types';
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

const demoZoneSummary: ThermalZoneSummary = {
  id: 31,
  name: 'Armoire Scypho A',
  zone_type: 'cabinet',
  target_temperature_c: '15.0',
  capacity: 24,
  is_active: true,
};

const demoZones = [
  {
    ...demoZoneSummary,
  },
] as ThermalZone[];

function makeMeasurement(
  overrides: Partial<BiologicalMeasurement> = {},
): BiologicalMeasurement {
  return {
    id: 1,
    measured_on: '2025-01-10',
    polyp_count: 0,
    polyp_count_estimated: false,
    ephyrae_count: 0,
    ephyrae_count_estimated: false,
    salinity_psu: null,
    culture_status: null,
    needs_attention: false,
    notes: null,
    user: null,
    user_identity: null,
    created_at: '2025-01-10T09:00:00Z',
    can_edit: true,
    edit_deadline: null,
    edit_restriction: null,
    ...overrides,
  } as BiologicalMeasurement;
}

function makeBox(overrides: Partial<BoxInventoryItem> = {}): BoxInventoryItem {
  return {
    ...response.results[0],
    ...overrides,
  };
}

function makeInventoryResponse(
  results: BoxInventoryItem[],
  summary: BoxInventoryResponse['summary'],
  overrides: Partial<BoxInventoryResponse> = {},
): BoxInventoryResponse {
  return {
    ...response,
    count: overrides.count ?? results.length,
    results,
    summary,
    ...overrides,
  };
}

function renderInventoryWithHandlers(
  overrides: Partial<Parameters<typeof BoxInventoryAdminSection>[0]> = {},
) {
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
      zones={demoZones}
      {...overrides}
    />,
  );
}

it('hides the "À traiter" view switch when institution counts are zero', async () => {
  vi.mocked(apiGet).mockResolvedValueOnce(
    makeInventoryResponse([makeBox({ thermal_zone: demoZoneSummary })], {
      pending_review_count: 0,
      active_without_location_count: 0,
      pending_without_location_count: 0,
    }),
  );

  renderInventoryWithHandlers();

  expect(await screen.findByText('DEMO-AAU-1.001')).toBeDefined();
  expect(
    screen.queryByRole('group', { name: 'Vue de l’inventaire' }),
  ).toBeNull();
  expect(screen.queryByRole('button', { name: /À traiter/ })).toBeNull();
});

it('uses whole-institution counts, moves review aid and batch selection to "À traiter", and offers direct row actions', async () => {
  const user = userEvent.setup();
  const pendingBox = makeBox({
    id: 201,
    global_code: 'DEMO-AAU-2.001',
    status: 'pending_review',
    thermal_zone: demoZoneSummary,
    latest_measurement: makeMeasurement({
      measured_on: '2025-01-10',
      polyp_count: 0,
      ephyrae_count: 0,
    }),
  });
  const unlocatedBox = makeBox({
    id: 202,
    global_code: 'DEMO-AAU-2.002',
    status: 'active',
    thermal_zone: null,
    latest_measurement: null,
  });
  // Whole-institution summary counts exceed the single-row current page.
  const summary = {
    pending_review_count: 3,
    active_without_location_count: 2,
    pending_without_location_count: 1,
  };

  vi.mocked(apiGet).mockImplementation(async (url) => {
    if (url.includes('status=pending_review')) {
      return makeInventoryResponse([pendingBox], summary, { count: 3 });
    }
    if (url.includes('status=active') && url.includes('location=none')) {
      return makeInventoryResponse([unlocatedBox], summary, { count: 2 });
    }
    return makeInventoryResponse([pendingBox], summary, { count: 40 });
  });

  renderInventoryWithHandlers();

  expect(await screen.findByText('DEMO-AAU-2.001')).toBeDefined();
  // View switch reflects institution-wide total (3 + 2 = 5), not page length (1).
  const viewSwitch = screen.getByRole('group', { name: 'Vue de l’inventaire' });
  const allTab = within(viewSwitch).getByRole('button', {
    name: 'Toutes les boîtes',
  });
  const todoTab = within(viewSwitch).getByRole('button', {
    name: 'À traiter (5)',
  });
  expect(allTab.getAttribute('aria-pressed')).toBe('true');
  expect(todoTab.getAttribute('aria-pressed')).toBe('false');

  // Review aid and batch selection are absent in "Toutes les boîtes", even when filtering by status.
  expect(
    screen.queryByRole('button', { name: 'Aide à la qualification' }),
  ).toBeNull();
  expect(
    screen.queryByRole('button', { name: 'Sélectionner des boîtes' }),
  ).toBeNull();

  // Switch via keyboard ArrowRight on SegmentedControl.
  allTab.focus();
  await user.keyboard('{ArrowRight}');
  expect(document.activeElement).toBe(todoTab);
  expect(todoTab.getAttribute('aria-pressed')).toBe('true');

  // Both groups appear with institution-wide counts and direct row actions.
  const pendingHeading = await screen.findByRole('heading', {
    level: 3,
    name: /À vérifier\s*\(3\)/,
  });
  const pendingGroup = pendingHeading.closest('section');
  expect(pendingGroup).not.toBeNull();
  if (!pendingGroup) throw new Error('Expected pending group section');
  expect(
    within(pendingGroup).getByRole('button', { name: 'Qualifier la boîte' }),
  ).toBeDefined();
  // 0 polyps and 0 ephyrae remain visible as real values.
  expect(within(pendingGroup).getAllByText('0').length).toBeGreaterThanOrEqual(
    2,
  );
  // Qualification aid and batch selection live in the pending group.
  expect(
    within(pendingGroup).getByRole('button', {
      name: 'Aide à la qualification',
    }),
  ).toBeDefined();
  expect(
    within(pendingGroup).getByRole('button', {
      name: 'Sélectionner des boîtes',
    }),
  ).toBeDefined();

  const unlocatedHeading = screen.getByRole('heading', {
    level: 3,
    name: /Actives sans emplacement\s*\(2\)/,
  });
  const unlocatedGroup = unlocatedHeading.closest('section');
  expect(unlocatedGroup).not.toBeNull();
  if (!unlocatedGroup) throw new Error('Expected unlocated group section');
  expect(within(unlocatedGroup).getByText('DEMO-AAU-2.002')).toBeDefined();
  expect(within(unlocatedGroup).getByText('Sans emplacement')).toBeDefined();
  expect(within(unlocatedGroup).getByText('Aucun relevé')).toBeDefined();
  expect(
    within(unlocatedGroup).getByRole('button', {
      name: 'Attribuer un emplacement',
    }),
  ).toBeDefined();
  // Both tables use the same 5 columns in the same order.
  const pendingColumns = Array.from(
    pendingGroup.querySelectorAll('.box-inventory-table-head span'),
  ).map((span) => span.textContent);
  const unlocatedColumns = Array.from(
    unlocatedGroup.querySelectorAll('.box-inventory-table-head span'),
  ).map((span) => span.textContent);
  expect(unlocatedColumns).toEqual(pendingColumns);
});

it('returns to "Toutes les boîtes" with logical keyboard focus when the last item is handled in "À traiter"', async () => {
  const user = userEvent.setup();
  const pendingBox = makeBox({
    id: 301,
    global_code: 'DEMO-AAU-3.001',
    status: 'pending_review',
    thermal_zone: demoZoneSummary,
  });
  let pendingRemaining = 1;
  const onQualify = vi.fn(async () => {
    pendingRemaining = 0;
  });

  vi.mocked(apiGet).mockImplementation(async (url) => {
    const currentSummary = {
      pending_review_count: pendingRemaining,
      active_without_location_count: 0,
      pending_without_location_count: 0,
    };
    if (url.includes('status=pending_review')) {
      return makeInventoryResponse(
        pendingRemaining ? [pendingBox] : [],
        currentSummary,
      );
    }
    return makeInventoryResponse(
      [
        {
          ...pendingBox,
          status: pendingRemaining ? 'pending_review' : 'active',
        },
      ],
      currentSummary,
    );
  });

  renderInventoryWithHandlers({ onQualify });

  await user.click(
    await screen.findByRole('button', { name: 'À traiter (1)' }),
  );
  const qualifyButton = await screen.findByRole('button', {
    name: 'Qualifier la boîte',
  });
  // Group 2 is hidden when its count is 0.
  expect(
    screen.queryByRole('heading', { name: /Actives sans emplacement/ }),
  ).toBeNull();

  await user.click(qualifyButton);
  await user.click(
    await screen.findByRole('button', { name: 'Confirmer la qualification' }),
  );

  expect(onQualify).toHaveBeenCalledWith(301, {
    target_status: 'active',
    thermal_zone_id: undefined,
  });

  // Automatically returns to "Toutes les boîtes", hides "À traiter", and moves focus logically.
  const searchInput = await screen.findByPlaceholderText('Code ou espèce');
  await waitFor(() => {
    expect(document.activeElement).toBe(searchInput);
  });
  expect(screen.queryByRole('button', { name: /À traiter/ })).toBeNull();
  expect(
    screen
      .getAllByRole('status')
      .some((el) =>
        el.textContent?.includes(
          'Toutes les boîtes à traiter ont été traitées.',
        ),
      ),
  ).toBe(true);
});

it('handles the last active-without-location box in "À traiter" and returns to "Toutes les boîtes"', async () => {
  const user = userEvent.setup();
  const unlocatedBox = makeBox({
    id: 302,
    global_code: 'DEMO-AAU-3.002',
    status: 'active',
    thermal_zone: null,
  });
  let unlocatedRemaining = 1;
  const onAssignLocation = vi.fn(async () => {
    unlocatedRemaining = 0;
  });

  vi.mocked(apiGet).mockImplementation(async (url) => {
    const currentSummary = {
      pending_review_count: 0,
      active_without_location_count: unlocatedRemaining,
      pending_without_location_count: 0,
    };
    if (url.includes('location=none')) {
      return makeInventoryResponse(
        unlocatedRemaining ? [unlocatedBox] : [],
        currentSummary,
      );
    }
    return makeInventoryResponse(
      [
        {
          ...unlocatedBox,
          thermal_zone: unlocatedRemaining ? null : demoZoneSummary,
        },
      ],
      currentSummary,
    );
  });

  renderInventoryWithHandlers({ onAssignLocation });

  await user.click(
    await screen.findByRole('button', { name: 'À traiter (1)' }),
  );
  expect(screen.queryByRole('heading', { name: /À vérifier/ })).toBeNull();
  await user.click(
    await screen.findByRole('button', { name: 'Attribuer un emplacement' }),
  );
  await user.selectOptions(
    screen.getByLabelText('Nouvel emplacement obligatoire'),
    '31',
  );
  await user.click(
    screen.getByRole('button', { name: 'Attribuer l’emplacement' }),
  );

  expect(onAssignLocation).toHaveBeenCalledWith(302, {
    thermal_zone_id: 31,
    notes: '',
  });
  const searchInput = await screen.findByPlaceholderText('Code ou espèce');
  await waitFor(() => {
    expect(document.activeElement).toBe(searchInput);
  });
  expect(screen.queryByRole('button', { name: /À traiter/ })).toBeNull();
});

it('never hides "À traiter" silently while loading or when a post-action refresh fails', async () => {
  const user = userEvent.setup();
  const pendingBox = makeBox({
    id: 401,
    global_code: 'DEMO-AAU-4.001',
    status: 'pending_review',
    thermal_zone: demoZoneSummary,
  });
  let remaining = 1;
  let pendingCallCount = 0;
  let rejectPendingRefresh: ((reason?: unknown) => void) | null = null;

  vi.mocked(apiGet).mockImplementation((url) => {
    const currentSummary = {
      pending_review_count: remaining,
      active_without_location_count: 0,
      pending_without_location_count: 0,
    };
    if (url.includes('status=pending_review')) {
      pendingCallCount += 1;
      if (pendingCallCount === 1) {
        return Promise.resolve(
          makeInventoryResponse([pendingBox], currentSummary),
        );
      }
      if (pendingCallCount === 2) {
        return new Promise<BoxInventoryResponse>((_resolve, reject) => {
          rejectPendingRefresh = reject;
        });
      }
      remaining = 0;
      return Promise.resolve(
        makeInventoryResponse([], {
          pending_review_count: 0,
          active_without_location_count: 0,
          pending_without_location_count: 0,
        }),
      );
    }
    return Promise.resolve(makeInventoryResponse([pendingBox], currentSummary));
  });

  renderInventoryWithHandlers({
    onQualify: vi.fn(async () => {}),
  });

  await user.click(
    await screen.findByRole('button', { name: 'À traiter (1)' }),
  );
  await user.click(
    await screen.findByRole('button', { name: 'Qualifier la boîte' }),
  );
  await user.click(
    await screen.findByRole('button', { name: 'Confirmer la qualification' }),
  );

  // While post-action refresh is in flight, "À traiter" stays visible and open.
  expect(
    screen
      .getByRole('button', { name: 'À traiter (1)' })
      .getAttribute('aria-pressed'),
  ).toBe('true');

  // When the refresh fails, "À traiter" stays open with StaleDataBanner instead of hiding silently.
  await act(async () => {
    rejectPendingRefresh?.(new ApiError(500, 'Refresh failed'));
  });
  expect(
    screen
      .getByRole('button', { name: 'À traiter (1)' })
      .getAttribute('aria-pressed'),
  ).toBe('true');
  expect(screen.getByRole('alert').textContent).toMatch(
    /La liste affichée date de \d{2}:\d{2}/,
  );

  // Retrying succeeds with 0/0 and then returns cleanly to "Toutes les boîtes".
  await user.click(screen.getByRole('button', { name: 'Réessayer' }));
  expect(await screen.findByPlaceholderText('Code ou espèce')).toBeDefined();
  expect(screen.queryByRole('button', { name: /À traiter/ })).toBeNull();
});

it('supports batch selection in "À traiter" and restores focus after closing the batch report on the last items', async () => {
  const user = userEvent.setup();
  const pendingBoxes = [
    makeBox({
      id: 501,
      global_code: 'DEMO-AAU-5.001',
      status: 'pending_review',
      thermal_zone: demoZoneSummary,
    }),
    makeBox({
      id: 502,
      global_code: 'DEMO-AAU-5.002',
      status: 'pending_review',
      thermal_zone: demoZoneSummary,
    }),
  ];
  let remaining = 2;
  const onBatchQualify = vi.fn(async () => {
    remaining = 0;
    return {
      requested_count: 2,
      success_count: 2,
      failure_count: 0,
      active_with_location_count: 2,
      active_without_location_count: 0,
      successes: pendingBoxes.map((box) => ({
        box_id: box.id,
        global_code: box.global_code,
        status: 'active' as const,
        has_location: true,
      })),
      failures: [],
    };
  });

  vi.mocked(apiGet).mockImplementation(async (url) => {
    const currentSummary = {
      pending_review_count: remaining,
      active_without_location_count: 0,
      pending_without_location_count: 0,
    };
    if (url.includes('status=pending_review')) {
      return makeInventoryResponse(
        remaining ? pendingBoxes : [],
        currentSummary,
      );
    }
    return makeInventoryResponse(pendingBoxes, currentSummary);
  });

  renderInventoryWithHandlers({ onBatchQualify });

  await user.click(
    await screen.findByRole('button', { name: 'À traiter (2)' }),
  );
  await user.click(
    await screen.findByRole('button', { name: 'Sélectionner des boîtes' }),
  );
  await user.click(
    screen.getByRole('checkbox', {
      name: 'Sélectionner la boîte DEMO-AAU-5.001',
    }),
  );
  await user.click(
    screen.getByRole('checkbox', {
      name: 'Sélectionner la boîte DEMO-AAU-5.002',
    }),
  );
  await user.click(screen.getByRole('button', { name: 'Qualifier actives' }));
  await user.click(
    await screen.findByRole('button', { name: 'Confirmer la qualification' }),
  );

  expect(onBatchQualify).toHaveBeenCalledWith({
    box_ids: [501, 502],
    target_status: 'active',
  });
  // Report modal stays open; closing it moves focus logically into "Toutes les boîtes".
  const closeReport = await screen.findByRole('button', {
    name: 'Fermer le rapport',
  });
  await user.click(closeReport);
  const searchInput = await screen.findByPlaceholderText('Code ou espèce');
  await waitFor(() => {
    expect(document.activeElement).toBe(searchInput);
  });
  expect(screen.queryByRole('button', { name: /À traiter/ })).toBeNull();
});

it('keeps "À traiter" open with a filtered empty state when the qualification aid matches no boxes', async () => {
  const user = userEvent.setup();
  const pendingBox = makeBox({
    id: 601,
    global_code: 'DEMO-AAU-6.001',
    status: 'pending_review',
    latest_measurement: makeMeasurement({
      measured_on: '2026-12-01',
      polyp_count: 15,
      ephyrae_count: 0,
    }),
  });
  const summary = {
    pending_review_count: 1,
    active_without_location_count: 0,
    pending_without_location_count: 0,
  };

  vi.mocked(apiGet).mockImplementation(async (url) => {
    if (url.includes('measurement_filter=none')) {
      return makeInventoryResponse([], summary, { count: 0 });
    }
    return makeInventoryResponse([pendingBox], summary, { count: 1 });
  });

  renderInventoryWithHandlers();

  await user.click(
    await screen.findByRole('button', { name: 'À traiter (1)' }),
  );
  await user.click(
    await screen.findByRole('button', { name: 'Aide à la qualification' }),
  );
  await user.click(screen.getByRole('button', { name: 'Sans relevé' }));

  expect(
    await screen.findByText('Aucune boîte ne correspond à ces filtres'),
  ).toBeDefined();
  expect(
    screen
      .getByRole('button', { name: 'À traiter (1)' })
      .getAttribute('aria-pressed'),
  ).toBe('true');

  await user.click(screen.getByRole('button', { name: 'Effacer les filtres' }));
  expect(await screen.findByText('DEMO-AAU-6.001')).toBeDefined();
});

it('transitions from pending group to active-without-location group when a pending box becomes active without a location', async () => {
  const user = userEvent.setup();
  const box = makeBox({
    id: 701,
    global_code: 'DEMO-AAU-7.001',
    status: 'pending_review',
    thermal_zone: null,
  });
  let isActiveUnlocated = false;
  const onQualify = vi.fn(async () => {
    isActiveUnlocated = true;
  });

  vi.mocked(apiGet).mockImplementation(async (url) => {
    const currentSummary = isActiveUnlocated
      ? {
          pending_review_count: 0,
          active_without_location_count: 1,
          pending_without_location_count: 0,
        }
      : {
          pending_review_count: 1,
          active_without_location_count: 0,
          pending_without_location_count: 1,
        };
    if (url.includes('status=pending_review')) {
      return makeInventoryResponse(
        isActiveUnlocated ? [] : [box],
        currentSummary,
      );
    }
    if (url.includes('location=none')) {
      return makeInventoryResponse(
        isActiveUnlocated ? [{ ...box, status: 'active' }] : [],
        currentSummary,
      );
    }
    return makeInventoryResponse([box], currentSummary);
  });

  renderInventoryWithHandlers({ onQualify });

  await user.click(
    await screen.findByRole('button', { name: 'À traiter (1)' }),
  );
  await user.click(
    await screen.findByRole('button', { name: 'Qualifier la boîte' }),
  );
  await user.click(
    await screen.findByRole('button', { name: 'Confirmer la qualification' }),
  );

  // Group 1 hides, Group 2 opens, "À traiter (1)" stays open, and focus moves to Group 2 heading.
  const unlocatedHeading = await screen.findByRole('heading', {
    level: 3,
    name: /Actives sans emplacement\s*\(1\)/,
  });
  await waitFor(() => {
    expect(document.activeElement).toBe(unlocatedHeading);
  });
  expect(screen.queryByRole('heading', { name: /À vérifier/ })).toBeNull();
  expect(
    screen
      .getByRole('button', { name: 'À traiter (1)' })
      .getAttribute('aria-pressed'),
  ).toBe('true');
});

it('shows InlineError without hiding "À traiter" when a group fails on first open', async () => {
  const user = userEvent.setup();
  const pendingBox = makeBox({
    id: 801,
    global_code: 'DEMO-AAU-8.001',
    status: 'pending_review',
    thermal_zone: demoZoneSummary,
  });
  const summary = {
    pending_review_count: 1,
    active_without_location_count: 0,
    pending_without_location_count: 0,
  };
  let shouldFailPending = true;

  vi.mocked(apiGet).mockImplementation(async (url) => {
    if (url.includes('status=pending_review')) {
      if (shouldFailPending) {
        shouldFailPending = false;
        throw new ApiError(500, 'Group load failed');
      }
      return makeInventoryResponse([pendingBox], summary);
    }
    return makeInventoryResponse([pendingBox], summary);
  });

  renderInventoryWithHandlers();

  await user.click(
    await screen.findByRole('button', { name: 'À traiter (1)' }),
  );
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain('Inventaire indisponible');
  expect(alert.textContent).toContain('Group load failed');
  expect(
    screen
      .getByRole('button', { name: 'À traiter (1)' })
      .getAttribute('aria-pressed'),
  ).toBe('true');

  await user.click(screen.getByRole('button', { name: 'Réessayer' }));
  expect(await screen.findByText('DEMO-AAU-8.001')).toBeDefined();
});
