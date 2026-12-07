import { render, waitFor, within } from '@testing-library/react';
import { Suspense } from 'react';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { createTranslator } from '../i18n';
import type { BoxDetail, BoxItem, ThermalZone, UserProfile } from '../types';
import BoxPage from './BoxPage';

// jsdom does not implement window.matchMedia, which the layout hooks query
// during render; the stub answers no media query so the tablet layout renders.
// jsdom also lacks ResizeObserver, which the insights lineage graph observes.
// The insights module is preloaded so the header commits without waiting for
// a cold dynamic-import transform.
beforeAll(async () => {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
  });
  class ResizeObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  globalThis.ResizeObserver =
    ResizeObserverStub as unknown as typeof ResizeObserver;
  await import('./BoxInsights');
});

const organization = { id: 1, name: 'Demo Lab', slug: 'demo-lab' };
const species = {
  id: 1,
  scientific_name: 'Aurelia aurita',
  common_name: '',
  genus_species_code: 'AAU',
};

function makeZone(overrides: Partial<ThermalZone> = {}): ThermalZone {
  return {
    id: 2,
    name: 'Armoire 4',
    zone_type: 'rack',
    organization,
    target_temperature_c: '25',
    capacity: 20,
    salinity_psu: '32.5',
    is_active: true,
    box_count: 3,
    current_polyp_totals: { polyp_count: 40, unknown_box_count: 0 },
    latest_temperature: {
      date: '2026-11-29',
      average_temperature_c: 24.5,
      min_temperature_c: 24,
      max_temperature_c: 25,
      measurement_count: 2,
    },
    latest_salinity: null,
    probes: [],
    ...overrides,
  } as ThermalZone;
}

function makeBox(overrides: Partial<BoxItem> = {}): BoxItem {
  return {
    id: 17,
    global_code: 'ATL-AAU-1.001',
    local_code: 'AAU-1.001',
    box_number: '001',
    status: 'active',
    organization,
    species,
    strain: {
      id: 1,
      code: 'AAU-ATL-1',
      number: 1,
      origin_code: 'ATL',
      species,
      name: 'Demo strain',
    },
    thermal_zone: { id: 2, name: 'Armoire 4' },
    entered_on: '2026-11-01',
    current_location_started_at: null,
    latest_measurement: null,
    current_polyp_state: {
      polyp_count: 12,
      revision: 'demo',
      source: null,
    },
    latest_salinity_psu: '31.0',
    ...overrides,
  } as BoxItem;
}

function makeBoxDetail(): BoxDetail {
  return makeBox() as BoxDetail;
}

function makeProfile(overrides: Partial<UserProfile> = {}): UserProfile {
  return {
    id: 1,
    email: 'tech@demo.lab',
    first_name: 'Demo',
    last_name: 'Technician',
    is_superuser: false,
    interface_language: 'fr',
    organizations: [organization],
    active_organization: organization,
    memberships: [
      {
        organization: { id: 1, name: 'Demo Lab', slug: 'demo-lab' },
        role: 'lab_technician',
        role_label: 'Technicien de laboratoire',
        is_responsable: false,
      },
    ],
    available_languages: [],
    ...overrides,
  };
}

function renderBoxPage({
  box = makeBox(),
  zones = [makeZone()],
}: {
  box?: BoxItem | null;
  zones?: ThermalZone[];
} = {}) {
  const { container } = render(
    // App mounts BoxPage inside a Suspense boundary for its lazy insights
    // panel; without one the whole tree suspends on that dynamic import.
    <Suspense fallback={null}>
      <BoxPage
        box={box}
        zones={zones}
        profile={makeProfile()}
        language="fr"
        qrLabelSelection={[]}
        isLoading={false}
        onCreateMeasurement={vi.fn()}
        isOperationCurrent={() => true}
        onUpdateMeasurement={vi.fn()}
        onRefreshMeasurementState={vi.fn(async () => makeBoxDetail())}
        onCorrectMovement={vi.fn()}
        onRefreshMovementState={vi.fn(async () => makeBoxDetail())}
        onMutateDnaValidation={vi.fn()}
        onRefreshDnaValidation={vi.fn(async () => makeBoxDetail())}
        onUpdatePlannedWeekday={vi.fn()}
        onCreateSubculture={vi.fn()}
        onMoveBox={vi.fn(async () => makeBoxDetail())}
        onDeactivateBox={vi.fn()}
        onReactivateBox={vi.fn()}
        onLoadLineageGraph={vi.fn()}
        measurementPrefill={null}
        onMeasurementPrefillConsumed={vi.fn()}
        onOpenBox={vi.fn()}
        onOpenZone={vi.fn()}
        onAddQrLabel={vi.fn()}
        onBack={vi.fn()}
        onOpenQrLabelSelection={vi.fn()}
        confirmAction={vi.fn(async () => true)}
        t={createTranslator('fr')}
      />
    </Suspense>,
  );
  return waitFor(
    () => {
      const header = container.querySelector<HTMLElement>(
        'header[data-layout]',
      );
      if (!header) throw new Error('the box header must render');
      return within(header);
    },
    { timeout: 3000 },
  );
}

describe('BoxPage header', () => {
  it('keeps the box salinity and temperature but no longer shows the zone salinity', async () => {
    const header = await renderBoxPage();
    // The removed item: the Sal. armoire (zone salinity) pill.
    expect(header.queryByText('Sal. armoire')).toBeNull();
    // The rest of the header summary still renders.
    expect(header.getByText('ATL-AAU-1.001')).toBeDefined();
    expect(header.getByText('Aurelia aurita')).toBeDefined();
    expect(header.getByText('Emplacement')).toBeDefined();
    expect(header.getByText('Armoire 4')).toBeDefined();
    expect(header.getByText('Salinité')).toBeDefined();
    expect(header.getByText('31.0')).toBeDefined();
    expect(header.getByText('Température')).toBeDefined();
    expect(header.getByText('24.5°C')).toBeDefined();
  });

  it('renders the summary without a zone and still no zone salinity', async () => {
    const header = await renderBoxPage({
      box: makeBox({ thermal_zone: null, latest_salinity_psu: null }),
      zones: [],
    });
    expect(header.queryByText('Sal. armoire')).toBeNull();
    expect(header.getByText('Sans emplacement')).toBeDefined();
    const salinityField = header.getByText('Salinité').parentElement;
    expect(salinityField).not.toBeNull();
    expect(within(salinityField as HTMLElement).getByText('-')).toBeDefined();
  });

  it('shows "Aucun" as the record day value when no day is planned', async () => {
    const header = await renderBoxPage({
      box: makeBox({ planned_weekday: null }),
    });
    const dayField = header.getByText('Jour de relevé').parentElement;
    expect(within(dayField as HTMLElement).getByText('Aucun')).toBeDefined();
  });

  it('drops the small "Fiche de la boîte" label and keeps the code as the focus heading', async () => {
    const header = await renderBoxPage();
    expect(header.queryByText('Fiche de la boîte')).toBeNull();
    const heading = header.getByRole('heading', { name: 'ATL-AAU-1.001' });
    expect(heading.hasAttribute('data-box-page-focus-target')).toBe(true);
  });
});
