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
      if (failure) throw failure;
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
import type { Language } from '../i18n';
import type { BoxItem } from '../types';
import type { SpeciesStrain } from '../utils/speciesCatalog';
import type {
  MemberSpeciesBoxesResponse,
  MemberSpeciesCapabilities,
  MemberSpeciesDetail,
} from '../utils/memberSpecies';
import {
  type SpeciesCodeChangeApplied,
  resetSpeciesCodeChangeAttemptStore,
} from '../utils/speciesCodeChange';
import SpeciesPage from './SpeciesPage';

let desktopMatch = false;
let phoneMatch = false;
const desktopListeners = new Set<(event: MediaQueryListEvent) => void>();
const phoneListeners = new Set<(event: MediaQueryListEvent) => void>();

function setDesktopMatch(matches: boolean) {
  desktopMatch = matches;
  const event = { matches } as MediaQueryListEvent;
  for (const listener of desktopListeners) listener(event);
}

function setPhoneMatch(matches: boolean) {
  phoneMatch = matches;
  const event = { matches } as MediaQueryListEvent;
  for (const listener of phoneListeners) listener(event);
}

beforeAll(() => {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: (query: string) => ({
      get matches() {
        if (query.includes('1024px')) return desktopMatch;
        if (query.includes('759px')) return phoneMatch;
        return false;
      },
      media: query,
      addEventListener: (
        _type: string,
        listener: (event: MediaQueryListEvent) => void,
      ) => {
        if (query.includes('1024px')) desktopListeners.add(listener);
        if (query.includes('759px')) phoneListeners.add(listener);
      },
      removeEventListener: (
        _type: string,
        listener: (event: MediaQueryListEvent) => void,
      ) => {
        desktopListeners.delete(listener);
        phoneListeners.delete(listener);
      },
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
    can_create_strain: true,
    strain_creation_issue: null,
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
    makeBox({
      latest_measurement: {
        polyp_count: 0,
        ephyrae_count: 2,
      } as BoxItem['latest_measurement'],
    }),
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
let failure: unknown = null;

function renderPage({
  detail = makeDetail(),
  boxes = boxesResponse,
  language = 'fr',
  onCreateBox,
  onSpeciesCodeChanged,
}: {
  detail?: MemberSpeciesDetail;
  boxes?: MemberSpeciesBoxesResponse;
  language?: Language;
  onCreateBox?: (strainId: number) => void;
  onSpeciesCodeChanged?: (applied: SpeciesCodeChangeApplied) => void;
} = {}) {
  failure = null;
  responses = {
    '/api/species/7/': detail,
    '/api/species/7/boxes/?view=table': boxes,
  };
  return render(
    <SpeciesPage
      speciesId={7}
      organizationId={1}
      language={language}
      onOpenBox={vi.fn()}
      onOpenZone={vi.fn()}
      onCreateBox={onCreateBox}
      onSpeciesCodeChanged={onSpeciesCodeChanged}
      onBack={vi.fn()}
      t={createTranslator('fr')}
    />,
  );
}

function readHeaderFields() {
  const fields = document.querySelector('.species-page-fields');
  if (!fields) return [];
  return [...fields.querySelectorAll('dt')].map((dt) => [
    dt.textContent,
    dt.nextElementSibling?.textContent,
  ]);
}

async function openMoreMenu(user: ReturnType<typeof userEvent.setup>) {
  const trigger = await screen.findByRole('button', {
    name: /Plus d’actions Aurelia aurita/,
  });
  await user.click(trigger);
  return trigger;
}

describe('SpeciesPage (member-facing species page)', () => {
  it('renders the SheetHeader with scientific name, code below, counts fields, and WoRMS link', async () => {
    setDesktopMatch(true);
    setPhoneMatch(false);
    renderPage();
    const title = await screen.findByRole('heading', { level: 1 });
    expect(title.textContent).toBe('Aurelia aurita');
    expect(document.querySelector('.species-page-code')?.textContent).toBe(
      'AAU',
    );
    expect(readHeaderFields()).toEqual([
      ['Souches', '2'],
      ['Boîtes actives', '2'],
      ['Boîtes inactives', '1'],
      ['WoRMS', '135199'],
    ]);
    const worms = screen.getByRole('link', { name: '135199' });
    expect(worms.getAttribute('href')).toBe(
      'https://www.marinespecies.org/aphia.php?p=taxdetails&id=135199',
    );
    expect(worms.getAttribute('target')).toBe('_blank');
    setDesktopMatch(false);
  });

  it('displays 0 for active/inactive boxes and omits box totals when null', async () => {
    const zeroView = renderPage({
      detail: makeDetail({
        strain_count: 1,
        box_count: 0,
        active_box_count: 0,
      }),
    });
    await screen.findByRole('heading', { level: 1 });
    expect(readHeaderFields()).toEqual([
      ['Souches', '1'],
      ['Boîtes actives', '0'],
      ['Boîtes inactives', '0'],
      ['WoRMS', '135199'],
    ]);
    zeroView.unmount();

    renderPage({
      detail: makeDetail({
        box_count: null as unknown as number,
        active_box_count: null as unknown as number,
      }),
    });
    await screen.findByRole('heading', { level: 1 });
    expect(readHeaderFields()).toEqual([
      ['Souches', '2'],
      ['WoRMS', '135199'],
    ]);
  });

  it('sets responsive SheetHeader layout across desktop, tablet, and phone', async () => {
    setDesktopMatch(true);
    setPhoneMatch(false);
    const desktop = renderPage();
    await screen.findByRole('heading', { level: 1 });
    expect(
      document
        .querySelector('header[data-layout]')
        ?.getAttribute('data-layout'),
    ).toBe('desktop');
    desktop.unmount();

    setDesktopMatch(false);
    setPhoneMatch(false);
    const tablet = renderPage();
    await screen.findByRole('heading', { level: 1 });
    expect(
      document
        .querySelector('header[data-layout]')
        ?.getAttribute('data-layout'),
    ).toBe('tablet');
    tablet.unmount();

    setDesktopMatch(false);
    setPhoneMatch(true);
    const phone = renderPage();
    await screen.findByRole('heading', { level: 1 });
    expect(
      document
        .querySelector('header[data-layout]')
        ?.getAttribute('data-layout'),
    ).toBe('phone');
    phone.unmount();
    setPhoneMatch(false);
  });

  it('shows strain code, country and location provenance and acquisition type', async () => {
    renderPage();
    await screen.findByRole('heading', { level: 1 });
    const headings = screen.getAllByRole('heading', { level: 2 });
    expect(headings.map((heading) => heading.textContent)).toEqual([
      'AAU-ATL-1',
      'AAU-ATL-2',
    ]);
    const [known, missing] = headings.map((heading) =>
      heading.closest('header'),
    );
    expect(known?.textContent).toContain('Provenance France, Baie de Quiberon');
    expect(known?.textContent).toContain(
      'Acquisition Prélèvement dans le milieu naturel',
    );
    expect(known?.textContent).not.toMatch(/\d+ boîtes?/);
    expect(missing?.textContent).toContain('Provenance non renseignée');
    expect(missing?.textContent).toContain('Acquisition non renseignée');
    expect(missing?.textContent).not.toContain('inconnu');
  });

  it('deduplicates a recorded location that repeats the country in every language', async () => {
    for (const language of ['fr', 'en', 'ja'] as const) {
      const { unmount } = renderPage({
        language,
        detail: makeDetail({
          strains: [
            makeStrain({
              recorded_country_code: 'DE',
              recorded_provenance_name: 'Allemagne',
            }),
          ],
        }),
      });
      await screen.findByRole('heading', { level: 1 });
      const heading = screen.getByRole('heading', { name: 'AAU-ATL-1' });
      const strainHeader = heading.closest('header');
      expect(strainHeader?.textContent).not.toContain('Allemagne, Allemagne');
      if (language === 'fr') {
        expect(strainHeader?.textContent).toContain('Provenance Allemagne');
      }
      unmount();
    }
  });

  it('shows the recorded donor institution in the strain metadata line', async () => {
    renderPage({
      detail: makeDetail({
        strains: [
          makeStrain({
            origin: {
              source_type: 'donation',
              event_date: null,
              description: '',
              origin_institution_name: 'Station marine',
              latitude: null,
              longitude: null,
              technique: '',
            },
          }),
        ],
      }),
    });
    await screen.findByRole('heading', { level: 1 });
    const header = screen
      .getByRole('heading', { name: 'AAU-ATL-1' })
      .closest('header');
    expect(header?.textContent).toContain('Origine Station marine');
  });

  it('groups strains without boxes after boxed strains in one compact card', async () => {
    const detail = makeDetail({
      capabilities: capabilities({ can_add_box: true }),
      strains: [
        makeStrain(),
        makeStrain({ id: 12, code: 'AAU-ATL-2', strain_number: 2 }),
        makeStrain({ id: 13, code: 'AAU-ATL-3', strain_number: 3 }),
      ],
    });
    renderPage({
      detail,
      boxes: {
        species_id: 7,
        boxes: boxesResponse.boxes.filter((box) => box.strain.id === 11),
      },
      onCreateBox: vi.fn(),
    });
    await screen.findByRole('link', { name: 'AAU-ATL-1.001' });
    const groupTitle = screen.getByRole('heading', {
      name: 'Souches sans boîte',
    });
    const noBoxCard = groupTitle.nextElementSibling;
    expect(noBoxCard?.tagName).toBe('UL');
    expect(
      Array.from(
        noBoxCard?.querySelectorAll('h3') ?? [],
        (heading) => heading.textContent,
      ),
    ).toEqual(['AAU-ATL-2', 'AAU-ATL-3']);
    expect(document.querySelectorAll('.species-strain')).toHaveLength(1);
    expect(noBoxCard?.querySelector('.box-inventory-list')).toBeNull();
    expect(screen.queryByText('Aucune boîte pour cette souche.')).toBeNull();
    expect(
      screen.getAllByRole('button', { name: 'Nouvelle boîte' }),
    ).toHaveLength(3);
    const boxedCard = document.querySelector('.species-strain');
    if (!boxedCard) throw new Error('Expected the boxed strain card');
    expect(
      boxedCard.compareDocumentPosition(groupTitle) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('shows explicit unknown markers and both parts on partial unknown', async () => {
    renderPage({
      detail: makeDetail({
        strains: [
          makeStrain({
            id: 13,
            code: 'AAU-ATL-3',
            strain_number: 3,
            recorded_provenance_name: null,
            recorded_country_code: null,
            recorded_country_unknown: true,
            recorded_location_unknown: false,
            origin: null,
          }),
          makeStrain({
            id: 14,
            code: 'AAU-ATL-4',
            strain_number: 4,
            recorded_provenance_name: null,
            recorded_country_code: 'FR',
            recorded_location_unknown: true,
            origin: null,
          }),
        ],
      }),
    });
    await screen.findByRole('heading', { level: 1 });
    expect(screen.getByText('Pays inconnu')).toBeTruthy();
    expect(screen.getByText('France, Lieu inconnu')).toBeTruthy();
  });

  it('keeps the existing strain table headers, links, scientific values and action cell unchanged', async () => {
    renderPage();
    await screen.findByRole('link', { name: 'AAU-ATL-1.001' });
    const t = createTranslator('fr');
    const table = document.querySelector(
      '.box-inventory-list.species-box-list',
    );
    const headers = table?.querySelectorAll('.box-inventory-table-head > span');
    expect(Array.from(headers ?? [], (cell) => cell.textContent)).toEqual([
      t('commonBox'),
      t('zoneLabel'),
      t('boxInventoryDates'),
      t('commonLatestRecord'),
      '',
    ]);
    const row = table?.querySelector('article.box-inventory-row');
    expect(
      row?.querySelector('.box-tracking-preview-link')?.getAttribute('href'),
    ).toBe('/boxes/AAU-ATL-1.001');
    expect(
      row?.querySelector('.box-inventory-location a')?.getAttribute('href'),
    ).toBe('/zones/2');
    expect(row?.querySelectorAll('.box-inventory-dates strong')).toHaveLength(
      2,
    );
    expect(
      Array.from(
        row?.querySelectorAll('.box-inventory-counts strong') ?? [],
        (cell) => cell.textContent,
      ),
    ).toEqual(['0', '2']);
    expect(row?.querySelector('.box-inventory-actions button')).not.toBeNull();
    expect(
      document.querySelectorAll('.box-tracking-preview-link'),
    ).toHaveLength(3);
  });

  it('shows no action button and hides the menu for a reader capability payload', async () => {
    renderPage({ detail: makeDetail({ capabilities: capabilities() }) });
    await screen.findByRole('heading', { level: 1 });
    await waitFor(() =>
      expect(document.querySelectorAll('.species-strain').length).toBe(2),
    );
    expect(screen.queryByRole('button', { name: /Nouvelle boîte/ })).toBeNull();
    expect(
      screen.queryByRole('button', { name: 'Ajouter une souche' }),
    ).toBeNull();
    expect(screen.queryByRole('button', { name: /Plus d’actions/ })).toBeNull();
    expect(document.querySelector('.species-page-actions')).toBeNull();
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
    expect(buttons[0].className).toBe('secondary-button');
    expect(buttons[0].querySelector('svg')).toBeNull();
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

  it('shows Ajouter une souche and the horizontal more menu with permitted admin actions', async () => {
    setDesktopMatch(true);
    const user = userEvent.setup();
    renderPage({
      detail: makeDetail({
        capabilities: capabilities({
          can_add_box: true,
          can_add_strain: true,
          can_edit_species: true,
          can_use_worms: true,
        }),
      }),
      onCreateBox: vi.fn(),
    });
    await screen.findByRole('heading', { level: 1 });
    const addStrain = screen.getByRole('button', {
      name: 'Ajouter une souche',
    });
    expect(addStrain.className).toContain('secondary-button');
    expect(addStrain.closest('.species-page-actions')).not.toBeNull();

    const trigger = await openMoreMenu(user);
    expect(trigger.closest('.species-header-more')).not.toBeNull();
    const items = screen
      .getAllByRole('menuitem')
      .map((item) => item.textContent);
    expect(items).toEqual([
      'Modifier le nom',
      'Changer le code',
      'Vérifier sur WoRMS',
    ]);

    // "Nouvelle boîte" stays per strain.
    expect(
      screen.getAllByRole('button', { name: /Nouvelle boîte/ }).length,
    ).toBe(2);
    setDesktopMatch(false);
  });

  it('technician capabilities show only the per-strain box action, no header actions or menu', async () => {
    renderPage({
      detail: makeDetail({ capabilities: capabilities({ can_add_box: true }) }),
      onCreateBox: vi.fn(),
    });
    await screen.findByRole('heading', { level: 1 });
    await waitFor(() =>
      expect(document.querySelectorAll('.species-strain').length).toBe(2),
    );
    expect(
      screen.getAllByRole('button', { name: /Nouvelle boîte/ }).length,
    ).toBe(2);
    expect(
      screen.queryByRole('button', { name: /Ajouter une souche/ }),
    ).toBeNull();
    expect(screen.queryByRole('button', { name: /Plus d’actions/ })).toBeNull();
    expect(document.querySelector('.species-page-actions')).toBeNull();
  });

  it('a 403 shows the member-access denial copy, not the administrator one', async () => {
    failure = new (await import('../api/client')).ApiError(403, 'no');
    const t = createTranslator('fr');
    const user = userEvent.setup();
    const onBack = vi.fn();
    render(
      <SpeciesPage
        speciesId={7}
        organizationId={1}
        language="fr"
        onOpenBox={vi.fn()}
        onOpenZone={vi.fn()}
        onBack={onBack}
        t={t}
      />,
    );
    expect(screen.getByText(t('loading'))).toBeTruthy();
    const back = screen.getByRole('button', { name: t('back') });
    expect(
      await screen.findByText(
        'Accès refusé. Merci de contacter un administrateur.',
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/réservée aux administrateurs/)).toBeNull();
    await user.tab();
    expect(document.activeElement).toBe(back);
    await user.keyboard('{Enter}');
    expect(onBack).toHaveBeenCalledOnce();
  });
});

describe('SpeciesPage WoRMS check (Admin, one species)', () => {
  const CHECK = '/api/admin/institution-species/3/worms-check/';
  const APPLY = '/api/admin/institution-species/3/worms-name/';
  const admin = capabilities({
    can_add_box: true,
    can_add_strain: true,
    can_edit_species: true,
    can_use_worms: true,
  });
  const proposal = {
    institution_species_id: 3,
    revision: 4,
    status: 'new_accepted_name',
    current: { scientific_name: 'Aurelia aurita', worms_aphia_id: 135199 },
    worms_status: 'unaccepted',
    accepted: {
      scientific_name: 'Aurelia coerulea',
      worms_aphia_id: 287206,
      authority: 'von Lendenfeld, 1884',
      worms_url:
        'https://www.marinespecies.org/aphia.php?p=taxdetails&id=287206',
    },
  };

  async function client() {
    const module = await import('../api/client');
    return {
      ApiError: module.ApiError,
      apiGet: vi.mocked(module.apiGet),
      apiPost: vi.mocked(module.apiPost),
    };
  }

  async function openCheck(check: unknown) {
    renderPage({ detail: makeDetail({ capabilities: admin }) });
    responses[CHECK] = check;
    const user = userEvent.setup();
    await openMoreMenu(user);
    await user.click(
      await screen.findByRole('menuitem', { name: 'Vérifier sur WoRMS' }),
    );
    return user;
  }

  it('is offered only to an Admin on a species with a WoRMS reference', async () => {
    const view = renderPage();
    await screen.findByRole('heading', { level: 1 });
    expect(screen.queryByRole('button', { name: /Plus d’actions/ })).toBeNull();
    view.unmount();

    const user = userEvent.setup();
    renderPage({
      detail: makeDetail({
        capabilities: admin,
        worms_aphia_id: null,
        worms_url: null,
      }),
    });
    await openMoreMenu(user);
    expect(
      screen.queryByRole('menuitem', { name: 'Vérifier sur WoRMS' }),
    ).toBeNull();
  });

  it('shows both names side by side and applies only after confirmation', async () => {
    const { apiPost, apiGet } = await client();
    apiPost.mockResolvedValueOnce({
      id: 3,
      species_id: 7,
      scientific_name: 'Aurelia coerulea',
      worms_aphia_id: 287206,
      worms_url: null,
      species_code: 'AAU',
      revision: 5,
      strain_count: 2,
      previous_names: [],
      previous_name: {
        scientific_name: 'Aurelia aurita',
        worms_aphia_id: 135199,
        replaced_at: '2026-12-15T10:00:00Z',
      },
      code_change_suggestion: {
        current_code: 'AAU',
        proposed_code: 'ACO',
        feasible: true,
        strains_to_rename: 2,
        boxes_to_rename: 3,
        advisory_only: true,
      },
    });
    const user = await openCheck(proposal);
    const dialog = await screen.findByRole('dialog', {
      name: 'Vérifier sur WoRMS',
    });
    expect(
      await screen.findByText(/WoRMS indique un autre nom accepté/),
    ).toBeTruthy();
    const names = [...dialog.querySelectorAll('dt')].map((node) => [
      node.textContent,
      node.nextElementSibling?.textContent,
    ]);
    expect(names).toEqual([
      ['Nom enregistré', 'Aurelia aurita'],
      ['Nom accepté par WoRMS', 'Aurelia coerulea'],
    ]);
    expect(apiPost).not.toHaveBeenCalled();

    await user.click(
      screen.getByRole('button', { name: 'Mettre à jour le nom' }),
    );
    expect(apiPost).toHaveBeenCalledWith(APPLY, {
      expected_revision: 4,
      scientific_name: 'Aurelia coerulea',
      worms_aphia_id: 287206,
    });
    expect(
      await screen.findByText(
        'Nom mis à jour. L’ancien nom Aurelia aurita reste dans l’historique de l’espèce.',
      ),
    ).toBeTruthy();
    expect(screen.getByText(/Le code d’espèce reste AAU/)).toBeTruthy();
    expect(screen.getByText(/Le code ACO correspondrait/)).toBeTruthy();

    const reads = apiGet.mock.calls.filter(
      ([path]) => path === '/api/species/7/',
    ).length;
    const closes = screen.getAllByRole('button', { name: 'Fermer' });
    await user.click(closes[closes.length - 1]);
    await waitFor(() =>
      expect(
        apiGet.mock.calls.filter(([path]) => path === '/api/species/7/').length,
      ).toBe(reads + 1),
    );
  });

  it('cancelling a proposal writes nothing', async () => {
    const { apiPost } = await client();
    apiPost.mockClear();
    const user = await openCheck(proposal);
    await screen.findByText(/WoRMS indique un autre nom accepté/);
    await user.click(screen.getByRole('button', { name: 'Annuler' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(apiPost).not.toHaveBeenCalled();
  });

  it('reports an unchanged name', async () => {
    await openCheck({ ...proposal, status: 'unchanged', accepted: undefined });
    expect(
      await screen.findByText(
        'Le nom enregistré est toujours le nom accepté par WoRMS. Rien n’a été modifié.',
      ),
    ).toBeTruthy();
    expect(
      screen.queryByRole('button', { name: 'Mettre à jour le nom' }),
    ).toBeNull();
  });

  it('reports a reference WoRMS cannot find, with nothing to apply', async () => {
    const { apiPost } = await client();
    apiPost.mockClear();
    await openCheck({
      institution_species_id: 3,
      revision: 4,
      status: 'not_found',
      current: proposal.current,
    });
    const dialog = await screen.findByRole('dialog', {
      name: 'Vérifier sur WoRMS',
    });
    expect(
      await screen.findByText(
        'WoRMS ne trouve pas la référence 135199. Le nom enregistré n’a pas été modifié.',
      ),
    ).toBeTruthy();
    expect(dialog.querySelector('dl')).toBeNull();
    expect(
      screen.queryByRole('button', { name: 'Mettre à jour le nom' }),
    ).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(apiPost).not.toHaveBeenCalled();
  });

  it('reports a record without an accepted name, with nothing to apply', async () => {
    const { apiPost } = await client();
    apiPost.mockClear();
    await openCheck({
      institution_species_id: 3,
      revision: 4,
      status: 'no_accepted_name',
      worms_status: 'nomen dubium',
      current: proposal.current,
    });
    const dialog = await screen.findByRole('dialog', {
      name: 'Vérifier sur WoRMS',
    });
    expect(
      await screen.findByText(
        'WoRMS n’indique pas de nom accepté pour cette référence. Le nom enregistré n’a pas été modifié.',
      ),
    ).toBeTruthy();
    expect(dialog.querySelector('dl')).toBeNull();
    expect(
      screen.queryByRole('button', { name: 'Mettre à jour le nom' }),
    ).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(apiPost).not.toHaveBeenCalled();
  });

  it('offers a retry when WoRMS is unavailable', async () => {
    const { ApiError, apiGet } = await client();
    renderPage({ detail: makeDetail({ capabilities: admin }) });
    const user = userEvent.setup();
    apiGet.mockRejectedValueOnce(
      new ApiError(503, 'down', { code: 'worms_reference_unavailable' }),
    );
    await openMoreMenu(user);
    await user.click(
      await screen.findByRole('menuitem', { name: 'Vérifier sur WoRMS' }),
    );
    expect(
      await screen.findByText(
        'WoRMS ne répond pas pour le moment. Rien n’a été modifié.',
      ),
    ).toBeTruthy();
    responses[CHECK] = proposal;
    await user.click(screen.getByRole('button', { name: 'Réessayer' }));
    expect(
      await screen.findByText(/WoRMS indique un autre nom accepté/),
    ).toBeTruthy();
  });

  it('a stale revision on apply asks to reload', async () => {
    const { ApiError, apiPost } = await client();
    apiPost.mockRejectedValueOnce(
      new ApiError(409, 'stale', {
        code: 'stale_revision',
        current_revision: 5,
      }),
    );
    const user = await openCheck(proposal);
    await user.click(
      await screen.findByRole('button', { name: 'Mettre à jour le nom' }),
    );
    expect(
      await screen.findByText(
        'Cette espèce a été modifiée entre-temps. Rechargez-la avant de la modifier.',
      ),
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Recharger' })).toBeTruthy();
  });

  it('keeps previous names visible in the header footer when present', async () => {
    renderPage({
      detail: makeDetail({
        scientific_name: 'Aurelia coerulea',
        previous_names: [
          {
            scientific_name: 'Aurelia aurita',
            worms_aphia_id: 135199,
            replaced_at: '2026-12-15T10:00:00Z',
          },
        ],
      }),
    });
    await screen.findByRole('heading', { level: 1 });
    expect(
      document.querySelector('.species-page-previous-names')?.textContent,
    ).toBe('Anciens noms : Aurelia aurita');
  });
});

describe('SpeciesPage AAA code change (Admin, desktop only)', () => {
  const admin = capabilities({
    can_add_box: true,
    can_add_strain: true,
    can_edit_species: true,
    can_use_worms: true,
  });
  const FP = 'a'.repeat(64);
  const PREVIEW_PATH =
    '/api/admin/institution-species/3/code-change-preview/?proposed_code=AUR';
  const WORMS_PREVIEW_PATH =
    '/api/admin/institution-species/3/code-change-preview/?proposed_code=ACO';
  const previewPayload = {
    format: 'polypbase.species_code_change.preview.v1',
    organization_id: 1,
    institution_species: {
      id: 3,
      species_id: 7,
      scientific_name: 'Aurelia aurita',
      revision: 4,
    },
    code_assignment_id: 9,
    current_code: 'AAU',
    proposed_code: 'AUR',
    feasible: true,
    blockers: [],
    warnings: [],
    strains: [
      {
        id: 11,
        current_code: 'AAU-ATL-1',
        proposed_code: 'AUR-ATL-1',
        ownership: 'institution_owned',
        action: 'rename',
        reasons: [],
        box_count: 2,
      },
    ],
    boxes: [
      {
        id: 17,
        strain_id: 11,
        status: 'active',
        current_local_id: 'AAU-ATL-1.001',
        proposed_local_id: 'AUR-ATL-1.001',
        previous_local_id: null,
        global_id: '11111111-1111-4111-8111-111111111111',
        is_merged_alias: false,
        action: 'rename',
        reasons: [],
      },
    ],
    summary: {
      strains: 1,
      strains_to_rename: 1,
      strains_blocked: 0,
      strains_unchanged: 0,
      boxes: 1,
      boxes_to_rename: 1,
      boxes_blocked: 0,
      boxes_unchanged: 0,
      boxes_missing_global_id: 0,
      blockers: 0,
    },
    dependencies: [],
    plan_fingerprint: FP,
    advisory_only: true,
    revalidation_required: true,
    mutation_available: false,
  };
  const appliedPayload: SpeciesCodeChangeApplied = {
    operation: 'species_code_change',
    batch_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    request_id: '11111111-2222-4333-8444-555555555555',
    organization_id: 1,
    profile_id: 3,
    species_id: 7,
    assignment_id: 9,
    old_code: 'AAU',
    new_code: 'AUR',
    old_revision: 4,
    new_revision: 5,
    plan_fingerprint: FP,
    strains: [{ id: 11, old_code: 'AAU-ATL-1', new_code: 'AUR-ATL-1' }],
    boxes: [
      { id: 17, old_local_id: 'AAU-ATL-1.001', new_local_id: 'AUR-ATL-1.001' },
    ],
    retained_merged_box_ids: [],
    replayed: false,
  };

  async function client() {
    const module = await import('../api/client');
    return {
      apiGet: vi.mocked(module.apiGet),
      apiPost: vi.mocked(module.apiPost),
    };
  }

  it('hides Change code for non-Admin and on non-desktop layouts', async () => {
    const user = userEvent.setup();
    setDesktopMatch(false);
    const nonDesktop = renderPage({
      detail: makeDetail({ capabilities: admin }),
    });
    await openMoreMenu(user);
    expect(
      screen.queryByRole('menuitem', { name: 'Changer le code' }),
    ).toBeNull();
    nonDesktop.unmount();

    setDesktopMatch(true);
    const tech = renderPage({
      detail: makeDetail({ capabilities: capabilities({ can_add_box: true }) }),
    });
    await screen.findByRole('heading', { level: 1 });
    expect(screen.queryByRole('button', { name: /Plus d’actions/ })).toBeNull();
    tech.unmount();
    setDesktopMatch(false);
  });

  it('returns keyboard focus to the more-menu trigger when the dialog closes', async () => {
    resetSpeciesCodeChangeAttemptStore();
    window.sessionStorage.clear();
    setDesktopMatch(true);
    const user = userEvent.setup();

    renderPage({ detail: makeDetail({ capabilities: admin }) });
    const trigger = await openMoreMenu(user);
    await user.click(screen.getByRole('menuitem', { name: 'Changer le code' }));

    expect(
      await screen.findByRole('dialog', { name: 'Changer le code' }),
    ).toBeTruthy();
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(document.activeElement).toBe(trigger);
    setDesktopMatch(false);
  });

  it('applies a code change from the menu, refreshes species/boxes, notifies App, and shows short confirmation', async () => {
    resetSpeciesCodeChangeAttemptStore();
    window.sessionStorage.clear();
    setDesktopMatch(true);
    const { apiGet, apiPost } = await client();
    apiPost.mockReset();
    apiPost.mockResolvedValueOnce(appliedPayload);
    const onSpeciesCodeChanged = vi.fn();

    renderPage({
      detail: makeDetail({ capabilities: admin }),
      onSpeciesCodeChanged,
    });
    responses[PREVIEW_PATH] = previewPayload;

    const user = userEvent.setup();
    await openMoreMenu(user);
    await user.click(screen.getByRole('menuitem', { name: 'Changer le code' }));
    await user.type(screen.getByLabelText('Nouveau code (3 lettres)'), 'AUR');

    const submitButton = await screen.findByRole('button', {
      name: 'Changer le code',
    });
    await waitFor(() =>
      expect((submitButton as HTMLButtonElement).disabled).toBe(false),
    );

    const detailReadsBefore = apiGet.mock.calls.filter(
      ([path]) => path === '/api/species/7/',
    ).length;
    const boxReadsBefore = apiGet.mock.calls.filter(
      ([path]) => path === '/api/species/7/boxes/?view=table',
    ).length;

    await user.click(submitButton);

    await waitFor(() => {
      expect(onSpeciesCodeChanged).toHaveBeenCalledWith(appliedPayload);
      expect(
        apiGet.mock.calls.filter(([path]) => path === '/api/species/7/').length,
      ).toBe(detailReadsBefore + 1);
      expect(
        apiGet.mock.calls.filter(
          ([path]) => path === '/api/species/7/boxes/?view=table',
        ).length,
      ).toBe(boxReadsBefore + 1);
    });

    expect(await screen.findByText('Code changé : AAU → AUR')).toBeTruthy();
    setDesktopMatch(false);
  });

  it('opens prefilled code-change dialog optionally from the WoRMS suggestion without applying', async () => {
    resetSpeciesCodeChangeAttemptStore();
    window.sessionStorage.clear();
    setDesktopMatch(true);
    const { apiPost } = await client();
    apiPost.mockReset();
    apiPost.mockResolvedValueOnce({
      id: 3,
      species_id: 7,
      scientific_name: 'Aurelia coerulea',
      worms_aphia_id: 287206,
      worms_url: null,
      species_code: 'AAU',
      revision: 5,
      strain_count: 2,
      previous_names: [],
      previous_name: {
        scientific_name: 'Aurelia aurita',
        worms_aphia_id: 135199,
        replaced_at: '2026-12-15T10:00:00Z',
      },
      code_change_suggestion: {
        current_code: 'AAU',
        proposed_code: 'ACO',
        feasible: true,
        strains_to_rename: 1,
        boxes_to_rename: 1,
        advisory_only: true,
      },
    });

    renderPage({ detail: makeDetail({ capabilities: admin }) });
    responses['/api/admin/institution-species/3/worms-check/'] = {
      institution_species_id: 3,
      revision: 4,
      status: 'new_accepted_name',
      current: { scientific_name: 'Aurelia aurita', worms_aphia_id: 135199 },
      worms_status: 'unaccepted',
      accepted: {
        scientific_name: 'Aurelia coerulea',
        worms_aphia_id: 287206,
        authority: 'von Lendenfeld, 1884',
        worms_url:
          'https://www.marinespecies.org/aphia.php?p=taxdetails&id=287206',
      },
    };
    responses[WORMS_PREVIEW_PATH] = {
      ...previewPayload,
      proposed_code: 'ACO',
    };

    const user = userEvent.setup();
    await openMoreMenu(user);
    await user.click(
      screen.getByRole('menuitem', { name: 'Vérifier sur WoRMS' }),
    );
    await user.click(
      await screen.findByRole('button', { name: 'Mettre à jour le nom' }),
    );

    const openCodeChange = await screen.findByRole('button', {
      name: 'Changer le code en ACO',
    });
    await user.click(openCodeChange);

    // Prefilled dialog opens and previews read-only; no second POST happened.
    expect(
      await screen.findByText('1 boîte et 1 souche changent de code'),
    ).toBeTruthy();
    expect(apiPost).toHaveBeenCalledTimes(1);
    setDesktopMatch(false);
  });

  it('still completes and refreshes if the window resizes below desktop while apply is in flight', async () => {
    resetSpeciesCodeChangeAttemptStore();
    window.sessionStorage.clear();
    setDesktopMatch(true);
    const { apiPost } = await client();
    apiPost.mockReset();
    let resolveApply!: (value: SpeciesCodeChangeApplied) => void;
    apiPost.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveApply = resolve;
        }),
    );
    const onSpeciesCodeChanged = vi.fn();

    renderPage({
      detail: makeDetail({ capabilities: admin }),
      onSpeciesCodeChanged,
    });
    responses[PREVIEW_PATH] = previewPayload;

    const user = userEvent.setup();
    await openMoreMenu(user);
    await user.click(screen.getByRole('menuitem', { name: 'Changer le code' }));
    await user.type(screen.getByLabelText('Nouveau code (3 lettres)'), 'AUR');
    const submitButton = await screen.findByRole('button', {
      name: 'Changer le code',
    });
    await waitFor(() =>
      expect((submitButton as HTMLButtonElement).disabled).toBe(false),
    );
    await user.click(submitButton);

    // Window resizes below desktop -> dialog unmounts while POST is still in flight.
    setDesktopMatch(false);
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    // Server succeeds in background -> species page still refreshes and confirms!
    resolveApply(appliedPayload);
    await waitFor(() => {
      expect(onSpeciesCodeChanged).toHaveBeenCalledWith(appliedPayload);
    });
    expect(await screen.findByText('Code changé : AAU → AUR')).toBeTruthy();
  });
});
