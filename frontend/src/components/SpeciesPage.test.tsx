import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../api/client', () => {
  // BoxTrackingPreview fetches only when its popover opens; the static render stays offline.
  const contextSignal = new AbortController().signal;
  return {
    ApiError: class ApiError extends Error {
      status: number;
      data: unknown;
      constructor(status: number, message: string, data: unknown = null) {
        super(message);
        this.status = status;
        this.data = data;
      }
    },
    ApiResourceCancelledError: class ApiResourceCancelledError extends Error {},
    apiGet: vi.fn(async (path: string) => {
      if (path.startsWith('/api/boxes/'))
        throw new Error('the tracking preview fetches only when opened');
      return responses[path as keyof typeof responses] as never;
    }),
    apiGetResource: vi.fn(async () => {
      throw new Error('not fetched in this test');
    }),
    apiPost: vi.fn(),
    getOrganizationResourceSignal: () => contextSignal,
  };
});

import { createTranslator } from '../i18n';
import type { BoxItem } from '../types';
import type { SpeciesStrain } from '../utils/speciesCatalog';
import type {
  MemberSpeciesBoxesResponse,
  MemberSpeciesCapabilities,
  MemberSpeciesDetail,
} from '../utils/memberSpecies';
import SpeciesPage from './SpeciesPage';

beforeAll(() => {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
  });
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

const organization = { id: 1, name: 'Demo Lab', slug: 'demo-lab' };
const species = {
  id: 7,
  scientific_name: 'Aurelia aurita',
  common_name: '',
  genus_species_code: 'AAU',
};

function makeStrain(overrides: Partial<SpeciesStrain> = {}): SpeciesStrain {
  return {
    id: 11,
    code: 'AAU-ATL-1',
    name: '',
    strain_number: 1,
    active_box_count: 1,
    is_box_usable: true,
    is_owned: true,
    recorded_provenance_name: 'Baie de Quiberon',
    recorded_country_code: 'FR',
    origin: {
      source_type: 'field_collection',
      event_date: null,
      description: '',
      origin_institution_name: '',
      latitude: null,
      longitude: null,
      technique: '',
    },
    ...overrides,
  };
}

function makeBox(overrides: Partial<BoxItem> = {}): BoxItem {
  return {
    id: 17,
    global_code: 'AAU-ATL-1.001',
    local_code: '',
    box_number: '001',
    status: 'active',
    organization,
    species,
    strain: {
      id: 11,
      code: 'AAU-ATL-1',
      number: 1,
      origin_code: 'ATL',
      species,
    },
    thermal_zone: { id: 2, name: 'Armoire 4' },
    entered_on: '2026-11-01',
    current_location_started_at: null,
    latest_measurement: null,
    current_polyp_state: { polyp_count: 12, revision: 'demo', source: null },
    latest_salinity_psu: null,
    ...overrides,
  } as BoxItem;
}

function capabilities(
  overrides: Partial<MemberSpeciesCapabilities> = {},
): MemberSpeciesCapabilities {
  return {
    can_add_box: false,
    can_add_strain: false,
    can_edit_species: false,
    can_use_worms: false,
    ...overrides,
  };
}

function makeDetail(
  overrides: Partial<MemberSpeciesDetail> = {},
): MemberSpeciesDetail {
  return {
    species_id: 7,
    shared_scientific_name: 'Aurelia aurita',
    institution_species_id: 3,
    scientific_name: 'Aurelia aurita',
    worms_aphia_id: 135199,
    worms_url: 'https://www.marinespecies.org/aphia.php?p=taxdetails&id=135199',
    species_code: 'AAU',
    requires_historical_adoption: false,
    strain_count: 2,
    box_count: 3,
    active_box_count: 2,
    capabilities: capabilities(),
    strains: [
      makeStrain(),
      makeStrain({
        id: 12,
        code: 'AAU-ATL-2',
        strain_number: 2,
        recorded_provenance_name: null,
        recorded_country_code: null,
        origin: null,
      }),
    ],
    ...overrides,
  };
}

const boxesResponse: MemberSpeciesBoxesResponse = {
  species_id: 7,
  boxes: [
    makeBox(),
    makeBox({ id: 18, global_code: 'AAU-ATL-1.002', box_number: '002' }),
    makeBox({
      id: 19,
      global_code: 'AAU-ATL-2.001',
      box_number: '001',
      strain: {
        id: 12,
        code: 'AAU-ATL-2',
        number: 2,
        origin_code: 'ATL',
        species,
      },
    }),
  ],
};

let responses: Record<string, unknown> = {};

function renderPage({
  detail = makeDetail(),
  onCreateBox,
}: {
  detail?: MemberSpeciesDetail;
  onCreateBox?: (strainId: number) => void;
} = {}) {
  responses = {
    '/api/species/7/': detail,
    '/api/species/7/boxes/': boxesResponse,
  };
  return render(
    <SpeciesPage
      speciesId={7}
      organizationId={1}
      language="fr"
      onOpenBox={vi.fn()}
      onOpenZone={vi.fn()}
      onCreateBox={onCreateBox}
      onBack={vi.fn()}
      t={createTranslator('fr')}
    />,
  );
}

describe('SpeciesPage (member-facing species page)', () => {
  it('renders the header with name and code on one line and the counts line', async () => {
    renderPage();
    const title = await screen.findByRole('heading', { level: 1 });
    expect(title.textContent).toBe('Aurelia aurita(AAU)');
    const summary = document.querySelector('.species-page-summary');
    expect(summary?.textContent).toContain(
      '2 souches, 3 boîtes dont 2 actives',
    );
    // The recorded WoRMS reference stays a plain external link.
    const worms = screen.getByRole('link', { name: /WoRMS 135199/ });
    expect(worms.getAttribute('href')).toBe(
      'https://www.marinespecies.org/aphia.php?p=taxdetails&id=135199',
    );
  });

  it('shows strain code, country and location provenance and acquisition type', async () => {
    renderPage();
    await screen.findByRole('heading', { level: 1 });
    const headings = screen.getAllByRole('heading', { level: 4 });
    expect(headings[0].textContent).toContain('AAU-ATL-1');
    expect(headings[0].textContent).toContain('France, Baie de Quiberon');
    expect(headings[0].textContent).toContain(
      'Prélèvement dans le milieu naturel',
    );
    // No recorded provenance: "inconnu", never "Pays : Non enregistré".
    expect(headings[1].textContent).toContain('AAU-ATL-2');
    expect(headings[1].textContent).toContain('inconnu');
    expect(headings[1].textContent).not.toContain('Non enregistré');
  });

  it('renders the box tables with the shared box-link class', async () => {
    renderPage();
    await screen.findByRole('heading', { level: 1 });
    const boxLinks = document.querySelectorAll('.box-tracking-preview-link');
    expect(boxLinks.length).toBe(3);
    expect(boxLinks[0].getAttribute('href')).toBe('/boxes/AAU-ATL-1.001');
  });

  it('shows no action button for a reader capability payload', async () => {
    renderPage({ detail: makeDetail({ capabilities: capabilities() }) });
    await screen.findByRole('heading', { level: 1 });
    await waitFor(() =>
      expect(document.querySelectorAll('.species-strain').length).toBe(2),
    );
    expect(screen.queryByRole('button', { name: /Nouvelle boîte/ })).toBeNull();
  });

  it('shows "Nouvelle boîte" per usable strain only when can_add_box is true', async () => {
    const onCreateBox = vi.fn();
    renderPage({
      detail: makeDetail({
        capabilities: capabilities({ can_add_box: true }),
      }),
      onCreateBox,
    });
    await screen.findByRole('heading', { level: 1 });
    const buttons = await screen.findAllByRole('button', {
      name: /Nouvelle boîte/,
    });
    expect(buttons.length).toBe(2);
    const user = userEvent.setup();
    await user.click(buttons[0]);
    expect(onCreateBox).toHaveBeenCalledWith(11);
  });

  it('hides the box action for an unusable strain even when can_add_box is true', async () => {
    renderPage({
      detail: makeDetail({
        capabilities: capabilities({ can_add_box: true }),
        strains: [makeStrain({ is_box_usable: false })],
      }),
      onCreateBox: vi.fn(),
    });
    await screen.findByRole('heading', { level: 1 });
    await waitFor(() =>
      expect(document.querySelectorAll('.species-strain').length).toBe(1),
    );
    expect(screen.queryByRole('button', { name: /Nouvelle boîte/ })).toBeNull();
  });
});
