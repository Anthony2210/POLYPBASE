import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentProps } from 'react';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

import { ApiError, apiGet, setActiveOrganizationContext } from '../api/client';
import * as boxHistory from '../hooks/useBoxHistory';
import type { BoxModificationsState } from '../hooks/useBoxModifications';
import { createTranslator, type Language } from '../i18n';
import type {
  BiologicalMeasurement,
  BoxDetail,
  ThermalZone,
  UserProfile,
} from '../types';
import type {
  BoxModificationsResponse,
  JournalEntry,
} from '../utils/auditJournal';
import type { HistoryEvent } from '../utils/boxHistory';
import BoxModificationsPanel from './BoxModificationsPanel';
import BoxPage from './BoxPage';

vi.mock('../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/client')>();
  return { ...actual, apiGet: vi.fn() };
});

vi.mock('./BoxTrackingChart', () => ({
  default: () => <p>Chart fixture</p>,
  buildLifecycleEvents: () => [],
}));

let layout: 'desktop' | 'tablet' | 'phone' = 'desktop';
function matchesLayout(query: string) {
  if (layout === 'desktop') return query.includes('pointer: fine');
  if (layout === 'phone') return !query.includes('pointer: fine');
  return false;
}

beforeAll(async () => {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: (query: string) => ({
      matches: matchesLayout(query),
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
const otherOrganization = { id: 2, name: 'Second Lab', slug: 'second-lab' };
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

function makeBox(overrides: Partial<BoxDetail> = {}): BoxDetail {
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
    biological_measurements: [],
    locations: [],
    movements: [],
    temperature_history: [],
    dna_validation: null,
    can_edit_dna_validation: true,
    ...overrides,
  } as unknown as BoxDetail;
}

function makeProfile(
  role: 'admin' | 'lab_technician' | 'viewer' = 'admin',
  activeOrg = organization,
): UserProfile {
  return {
    id: 1,
    email: `${role}@demo.lab`,
    first_name: 'Demo',
    last_name: role,
    is_superuser: false,
    interface_language: 'fr',
    organizations: [organization, otherOrganization],
    active_organization: activeOrg,
    memberships: [
      {
        organization,
        role,
        role_label: role,
        is_responsable: false,
      },
      {
        organization: otherOrganization,
        role: 'admin',
        role_label: 'admin',
        is_responsable: false,
      },
    ],
    available_languages: [],
  };
}

function makeEntry(overrides: Partial<JournalEntry> = {}): JournalEntry {
  return {
    created_at: '2026-12-14T10:15:00+00:00',
    person: { name: 'Mina Member' },
    action_code: 'biological_measurement_corrected',
    group: 'measurements',
    sentence_key: 'auditActionBiologicalMeasurementCorrectedText',
    facts: { boxCode: 'ATL-AAU-1.001' },
    details: {
      polypes: { before: 3, after: 0 },
      note: 'Comptage vérifié',
    },
    box: {
      code: 'ATL-AAU-1.001',
      href: '/boxes/ATL-AAU-1.001',
      formerly: null,
      species: 'Aurelia aurita',
    },
    location: null,
    comparison: {
      available: true,
      before: { polypes: 3 },
      after: { polypes: 0 },
    },
    proof_link: null,
    ...overrides,
  };
}

function makeResponse(
  overrides: Partial<BoxModificationsResponse> = {},
): BoxModificationsResponse {
  const results = overrides.results ?? [makeEntry()];
  return {
    results,
    limit: 40,
    total_count: overrides.total_count ?? results.length,
    has_more: false,
    next_cursor: null,
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function renderBoxPage({
  box = makeBox(),
  profile = makeProfile('admin'),
  language = 'fr' as Language,
  onUpdateMeasurement = vi.fn(async () => ({}) as BiologicalMeasurement),
  onCorrectMovement = vi.fn(async () => {}),
  onMutateDnaValidation = vi.fn(async () => {}),
  onRefreshDnaValidation = vi.fn(async () => makeBox()),
  onUpdateBoxDetails = vi.fn(async () => {}),
}: {
  box?: BoxDetail;
  profile?: UserProfile;
  language?: Language;
  onUpdateMeasurement?: ComponentProps<typeof BoxPage>['onUpdateMeasurement'];
  onCorrectMovement?: ComponentProps<typeof BoxPage>['onCorrectMovement'];
  onMutateDnaValidation?: ComponentProps<
    typeof BoxPage
  >['onMutateDnaValidation'];
  onRefreshDnaValidation?: ComponentProps<
    typeof BoxPage
  >['onRefreshDnaValidation'];
  onUpdateBoxDetails?: ComponentProps<typeof BoxPage>['onUpdateBoxDetails'];
} = {}) {
  const build = (
    nextBox: BoxDetail = box,
    nextProfile: UserProfile = profile,
    nextLanguage: Language = language,
  ) => (
    <BoxPage
      box={nextBox}
      zones={[makeZone(), makeZone({ id: 5, name: 'Étagère Nord' })]}
      profile={nextProfile}
      language={nextLanguage}
      qrLabelSelection={[]}
      isLoading={false}
      onCreateMeasurement={vi.fn(async () => ({}) as BiologicalMeasurement)}
      isOperationCurrent={() => true}
      onUpdateMeasurement={onUpdateMeasurement}
      onRefreshMeasurementState={vi.fn(async () => nextBox)}
      onCorrectMovement={onCorrectMovement}
      onRefreshMovementState={vi.fn(async () => nextBox)}
      onReadRemovalBox={vi.fn(async () => nextBox)}
      onMutateDnaValidation={onMutateDnaValidation}
      onRefreshDnaValidation={onRefreshDnaValidation}
      onUpdatePlannedWeekday={vi.fn(async () => {})}
      onUpdateBoxDetails={onUpdateBoxDetails}
      onCreateSubculture={vi.fn()}
      onMoveBox={vi.fn(async () => nextBox)}
      onDeactivateBox={vi.fn(async () => {})}
      onReactivateBox={vi.fn(async () => {})}
      onLoadLineageGraph={vi.fn()}
      measurementPrefill={null}
      onMeasurementPrefillConsumed={vi.fn()}
      onOpenBox={vi.fn()}
      onOpenZone={vi.fn()}
      onOpenSpecies={vi.fn()}
      onAddQrLabel={vi.fn()}
      onBack={vi.fn()}
      onOpenQrLabelSelection={vi.fn()}
      onConfirmPrintedLabels={vi.fn(async () => true)}
      confirmAction={vi.fn(async () => true)}
      t={createTranslator(nextLanguage)}
    />
  );
  const view = render(build());
  return {
    ...view,
    rerenderBox: (
      nextBox: BoxDetail,
      nextProfile: UserProfile = profile,
      nextLanguage: Language = language,
    ) => view.rerender(build(nextBox, nextProfile, nextLanguage)),
  };
}

let historySpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.resetAllMocks();
  layout = 'desktop';
  setActiveOrganizationContext(1);
  historySpy = vi.spyOn(boxHistory, 'useBoxHistory').mockReturnValue({
    events: [],
    loading: false,
    failed: false,
    retry: vi.fn(),
  });
});

afterEach(() => {
  historySpy.mockRestore();
  cleanup();
});

describe('Box modifications tab integration', () => {
  it.each(['admin', 'lab_technician'] as const)(
    'shows the Journal tab after Parenté for %s only once total_count > 0',
    async (role) => {
      const pending = deferred<BoxModificationsResponse>();
      vi.mocked(apiGet).mockReturnValueOnce(pending.promise);

      renderBoxPage({ profile: makeProfile(role) });

      // Loading the count must not delay the box page or show an empty tab.
      expect(
        await screen.findByRole('heading', { name: 'ATL-AAU-1.001' }),
      ).toBeTruthy();
      expect(
        await screen.findByRole('tab', { name: 'Graphique' }),
      ).toBeTruthy();
      expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual([
        'Graphique',
        'Détails',
        'Parenté',
      ]);

      await act(async () => {
        pending.resolve(makeResponse({ total_count: 1 }));
      });

      await waitFor(() => {
        expect(
          screen.getAllByRole('tab').map((tab) => tab.textContent),
        ).toEqual(['Graphique', 'Détails', 'Parenté', 'Journal']);
      });

      expect(vi.mocked(apiGet)).toHaveBeenCalledWith(
        '/api/boxes/17/modifications/?limit=40',
        expect.objectContaining({ cache: 'no-store' }),
      );
    },
  );

  it('never renders the tab and sends zero requests for a viewer or foreign active institution', async () => {
    const { rerenderBox } = renderBoxPage({ profile: makeProfile('viewer') });

    await screen.findByRole('heading', { name: 'ATL-AAU-1.001' });
    await screen.findByRole('tab', { name: 'Graphique' });
    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual([
      'Graphique',
      'Détails',
      'Parenté',
    ]);
    expect(vi.mocked(apiGet)).not.toHaveBeenCalled();

    // Admin in another active institution also sends no request for box 17 (org 1).
    rerenderBox(makeBox(), makeProfile('admin', otherOrganization));
    expect(screen.queryByRole('tab', { name: 'Journal' })).toBeNull();
    expect(vi.mocked(apiGet)).not.toHaveBeenCalled();
  });

  it('keeps the Journal tab hidden when total_count is 0', async () => {
    vi.mocked(apiGet).mockResolvedValueOnce(
      makeResponse({ results: [], total_count: 0 }),
    );

    renderBoxPage();
    await screen.findByRole('heading', { name: 'ATL-AAU-1.001' });
    await screen.findByRole('tab', { name: 'Graphique' });
    await waitFor(() => {
      expect(vi.mocked(apiGet)).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByRole('tab', { name: 'Journal' })).toBeNull();
  });

  it.each([
    ['fr', ['Graphique', 'Détails', 'Parenté', 'Journal']],
    ['en', ['Chart', 'Details', 'Lineage', 'Journal']],
    ['ja', ['グラフ', '詳細', '系譜', '履歴']],
  ] as const)(
    'supports localized tab order and keyboard navigation across all 4 tabs (%s)',
    async (language, names) => {
      const user = userEvent.setup();
      vi.mocked(apiGet).mockResolvedValueOnce(makeResponse());

      renderBoxPage({ language });
      const modTab = await screen.findByRole('tab', { name: names[3] });
      expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual(
        names,
      );

      const chartTab = screen.getByRole('tab', { name: names[0] });
      chartTab.focus();
      await user.keyboard('{End}');
      expect(document.activeElement).toBe(modTab);
      expect(modTab.getAttribute('aria-selected')).toBe('true');

      await user.keyboard('{ArrowRight}');
      expect(document.activeElement).toBe(chartTab);
      expect(chartTab.getAttribute('aria-selected')).toBe('true');

      await user.keyboard('{ArrowLeft}');
      expect(document.activeElement).toBe(modTab);
      expect(modTab.getAttribute('aria-selected')).toBe('true');

      await user.keyboard('{Home}');
      expect(document.activeElement).toBe(chartTab);
    },
  );

  it('paginates newest first with the API cursor, never sends offset, avoids duplicates on double-click, and retries load-more errors', async () => {
    const user = userEvent.setup();
    const page2 = deferred<BoxModificationsResponse>();

    vi.mocked(apiGet)
      .mockResolvedValueOnce(
        makeResponse({
          results: [
            makeEntry({
              created_at: '2026-12-14T11:00:00+00:00',
              details: { polypes: { before: 10, after: 8 } },
            }),
          ],
          total_count: 2,
          has_more: true,
          next_cursor: 'cursor-page-2',
        }),
      )
      .mockRejectedValueOnce(new ApiError(503, 'Temporary network error'))
      .mockReturnValueOnce(page2.promise);

    renderBoxPage();
    await user.click(await screen.findByRole('tab', { name: 'Journal' }));

    const tFr = createTranslator('fr');
    const showMore = screen.getByRole('button', {
      name: tFr('searchShowMore'),
    });

    // First click fails: existing row stays visible and compact retry appears.
    await user.click(showMore);
    expect(await screen.findByText('Temporary network error')).toBeTruthy();
    expect(screen.getAllByRole('listitem')).toHaveLength(1);

    // Retry with double-click only triggers a single cursor request.
    const retryButton = screen.getByRole('button', {
      name: tFr('commonRetry'),
    });
    fireEvent.click(retryButton);
    fireEvent.click(retryButton);
    expect(vi.mocked(apiGet)).toHaveBeenCalledTimes(3);

    await act(async () => {
      page2.resolve(
        makeResponse({
          results: [
            makeEntry({
              created_at: '2026-12-14T09:00:00+00:00',
              details: { polypes: { before: 12, after: 10 } },
            }),
          ],
          total_count: 2,
          has_more: false,
          next_cursor: null,
        }),
      );
    });

    await waitFor(() => {
      expect(screen.getAllByRole('listitem')).toHaveLength(2);
    });
    const rows = screen.getAllByRole('listitem');
    expect(rows[0].textContent).toContain('10→Après: 8');
    expect(rows[1].textContent).toContain('12→Après: 10');

    const cursorCallUrl = vi.mocked(apiGet).mock.calls[2][0];
    expect(cursorCallUrl).toBe(
      '/api/boxes/17/modifications/?limit=40&cursor=cursor-page-2',
    );
    expect(cursorCallUrl).not.toContain('offset=');
    expect(
      screen.queryByRole('button', { name: tFr('searchShowMore') }),
    ).toBeNull();
  });

  it('discards stale responses when the box or institution changes and falls back to Graphique if the tab disappears while open', async () => {
    const user = userEvent.setup();
    const box17Deferred = deferred<BoxModificationsResponse>();
    const box18Deferred = deferred<BoxModificationsResponse>();

    vi.mocked(apiGet)
      .mockResolvedValueOnce(
        makeResponse({
          results: [
            makeEntry({
              location: 'Correction boîte 17',
            }),
          ],
          total_count: 1,
        }),
      )
      .mockReturnValueOnce(box18Deferred.promise)
      .mockReturnValueOnce(box17Deferred.promise)
      .mockResolvedValueOnce(makeResponse({ results: [], total_count: 0 }));

    const { rerenderBox } = renderBoxPage({ box: makeBox({ id: 17 }) });
    const modTab = await screen.findByRole('tab', { name: 'Journal' });
    await user.click(modTab);
    expect(screen.getByText('Correction boîte 17')).toBeTruthy();

    // Switch to box 18: box 17 entries disappear immediately and active tab resets to Graphique.
    rerenderBox(makeBox({ id: 18, global_code: 'ATL-AAU-1.002' }));
    expect(screen.queryByText('Correction boîte 17')).toBeNull();
    expect(
      screen
        .getByRole('tab', { name: 'Graphique' })
        .getAttribute('aria-selected'),
    ).toBe('true');

    // Box 18 returns 0 modifications: tab stays hidden.
    await act(async () => {
      box18Deferred.resolve(makeResponse({ results: [], total_count: 0 }));
    });
    expect(screen.queryByRole('tab', { name: 'Journal' })).toBeNull();

    // Switch back to box 17 while in-flight, then switch institution before it resolves.
    rerenderBox(makeBox({ id: 17 }));
    act(() => {
      setActiveOrganizationContext(2);
    });
    rerenderBox(
      makeBox({ id: 17, organization: otherOrganization }),
      makeProfile('admin', otherOrganization),
    );
    await act(async () => {
      box17Deferred.resolve(
        makeResponse({
          results: [makeEntry({ location: 'Fuite ancienne structure' })],
          total_count: 1,
        }),
      );
    });
    expect(screen.queryByText('Fuite ancienne structure')).toBeNull();
  });

  it('falls back to Graphique when the open Journal tab disappears after role downgrade', async () => {
    const user = userEvent.setup();
    vi.mocked(apiGet).mockResolvedValueOnce(makeResponse());

    const { rerenderBox } = renderBoxPage({ profile: makeProfile('admin') });
    await user.click(await screen.findByRole('tab', { name: 'Journal' }));
    expect(
      screen
        .getByRole('tab', { name: 'Journal' })
        .getAttribute('aria-selected'),
    ).toBe('true');

    rerenderBox(makeBox(), makeProfile('viewer'));
    await waitFor(() => {
      expect(screen.queryByRole('tab', { name: 'Journal' })).toBeNull();
      expect(
        screen
          .getByRole('tab', { name: 'Graphique' })
          .getAttribute('aria-selected'),
      ).toBe('true');
    });
  });

  it('shows the Journal tab after the first details save of a box without modifications', async () => {
    const user = userEvent.setup();
    const onUpdateBoxDetails = vi.fn(async () => {});
    vi.mocked(apiGet)
      .mockResolvedValueOnce(makeResponse({ results: [], total_count: 0 }))
      .mockResolvedValueOnce(
        makeResponse({
          results: [
            makeEntry({
              action_code: 'box_details_updated',
              group: 'boxes',
              sentence_key: 'auditActionBoxDetailsUpdatedText',
              details: { note: { before: null, after: 'Colonie dense' } },
              comparison: null,
            }),
          ],
          total_count: 1,
        }),
      );

    renderBoxPage({
      box: makeBox({
        notes: '',
        can_edit_details: true,
        can_edit_entered_on: true,
      } as Partial<BoxDetail>),
      onUpdateBoxDetails,
    });

    await waitFor(() => expect(vi.mocked(apiGet)).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('tab', { name: 'Journal' })).toBeNull();

    await user.click(screen.getByRole('button', { name: /Plus d’actions/ }));
    await user.click(
      screen.getByRole('menuitem', { name: 'Modifier les informations' }),
    );
    const dialog = screen.getByRole('dialog', {
      name: 'Modifier les informations',
    });
    await user.type(within(dialog).getByLabelText('Note'), 'Colonie dense');
    await user.click(
      within(dialog).getByRole('button', { name: 'Enregistrer' }),
    );

    expect(onUpdateBoxDetails).toHaveBeenCalledWith(17, {
      notes: 'Colonie dense',
      expected: { notes: '' },
    });
    const tab = await screen.findByRole('tab', { name: 'Journal' });
    expect(vi.mocked(apiGet)).toHaveBeenCalledTimes(2);
    await user.click(tab);
    await user.click(await screen.findByRole('button', { name: /^Note : / }));
    const note = await screen.findByRole('dialog', { name: /^Note : / });
    expect(within(note).getByText('Colonie dense')).toBeTruthy();
  });

  it('refreshes tab presence and rows after measurement, movement, and DNA corrections on the page', async () => {
    const user = userEvent.setup();
    const today = new Date();
    today.setMinutes(today.getMinutes() - today.getTimezoneOffset());
    const measuredOn = today.toISOString().slice(0, 10);

    const measurement: BiologicalMeasurement = {
      id: 91,
      measured_on: measuredOn,
      polyp_count: 5,
      ephyrae_count: 1,
      salinity_psu: '31.0',
      culture_status: null,
      needs_attention: null,
      notes: 'Initial note',
      user: null,
      user_identity: null,
      created_at: `${measuredOn}T08:00:00Z`,
      can_edit: true,
      edit_deadline: null,
      edit_restriction: null,
    } as BiologicalMeasurement;

    const movement: BoxDetail['movements'][number] = {
      id: 44,
      kind: 'ordinary',
      revision: 1,
      has_origin_link: true,
      has_destination_link: true,
      from_thermal_zone: makeZone({ id: 5, name: 'Étagère Nord' }),
      to_thermal_zone: makeZone({ id: 2, name: 'Armoire 4' }),
      moved_at: '2026-12-10T10:00:00Z',
      notes: 'Déplacement initial',
      user: null,
      user_identity: null,
    };

    const historyEvent: HistoryEvent = {
      id: 'movement:44',
      kind: 'ordinary',
      temporal_precision: 'exact',
      occurred_at: movement.moved_at,
      iso_year: 2026,
      iso_week: 50,
      from_thermal_zone: movement.from_thermal_zone,
      to_thermal_zone: movement.to_thermal_zone,
      actor: null,
      provenance: 'box_movement',
      evidence: {},
      reconciliation_status: 'recorded',
      recorded_movement_id: movement.id,
      can_correct: true,
      notes: movement.notes,
    };
    historySpy.mockReturnValue({
      events: [historyEvent],
      loading: false,
      failed: false,
      retry: vi.fn(),
    });

    vi.mocked(apiGet)
      // Initial mount: 0 modifications -> tab hidden
      .mockResolvedValueOnce(makeResponse({ results: [], total_count: 0 }))
      // After measurement edit: 1 modification -> tab appears
      .mockResolvedValueOnce(
        makeResponse({
          results: [
            makeEntry({
              details: { polypes: { before: 5, after: 0 } },
            }),
          ],
          total_count: 1,
        }),
      )
      // After movement correction: 2 modifications
      .mockResolvedValueOnce(
        makeResponse({
          results: [
            makeEntry({
              created_at: '2026-12-14T11:30:00+00:00',
              action_code: 'box_movement_corrected',
              group: 'boxes',
              sentence_key: 'auditActionBoxMovementCorrectedText',
              details: {},
              comparison: {
                available: true,
                before: { note: 'Déplacement initial' },
                after: { note: 'Note de déplacement corrigée' },
              },
            }),
            makeEntry({ details: { polypes: { before: 5, after: 0 } } }),
          ],
          total_count: 2,
        }),
      )
      // After DNA validation update: 3 modifications
      .mockResolvedValueOnce(
        makeResponse({
          results: [
            makeEntry({
              created_at: '2026-12-14T12:00:00+00:00',
              action_code: 'box_dna_validation_updated',
              group: 'boxes',
              sentence_key: 'auditActionBoxDnaValidationUpdatedText',
              details: {},
              comparison: null,
              proof_link: {
                href: 'https://example.invalid/dna-updated',
                label_key: 'dnaEvidenceLabel',
              },
            }),
            makeEntry({
              created_at: '2026-12-14T11:30:00+00:00',
              action_code: 'box_movement_corrected',
              group: 'boxes',
              sentence_key: 'auditActionBoxMovementCorrectedText',
              details: {},
              comparison: {
                available: true,
                before: { note: 'Déplacement initial' },
                after: { note: 'Note de déplacement corrigée' },
              },
            }),
            makeEntry({ details: { polypes: { before: 5, after: 0 } } }),
          ],
          total_count: 3,
        }),
      );

    const onUpdateMeasurement = vi.fn(async () => measurement);
    const onCorrectMovement = vi.fn(async () => {});
    const onMutateDnaValidation = vi.fn(async () => {});
    const box = makeBox({
      latest_measurement: measurement,
      biological_measurements: [measurement],
      movements: [movement],
      dna_validation: {
        id: 7,
        evidence_url: 'https://example.invalid/dna-initial',
        revision: 1,
        created_by: 'Demo admin',
        created_at: '2026-12-01T10:00:00Z',
      },
    });

    renderBoxPage({
      box,
      onUpdateMeasurement,
      onCorrectMovement,
      onMutateDnaValidation,
    });

    await waitFor(() => {
      expect(vi.mocked(apiGet)).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByRole('tab', { name: 'Journal' })).toBeNull();

    // 1. Edit weekly measurement -> tab appears after refresh.
    await user.click(
      screen.getByRole('button', { name: 'Modifier le relevé' }),
    );
    const polypsInput = screen.getByLabelText('Polypes');
    fireEvent.change(polypsInput, { target: { value: '0' } });
    await user.click(
      screen.getByRole('button', { name: 'Enregistrer les modifications' }),
    );
    await waitFor(() => {
      expect(onUpdateMeasurement).toHaveBeenCalledTimes(1);
      expect(screen.getByRole('tab', { name: 'Journal' })).toBeTruthy();
    });

    // 2. Correct movement from Details -> refreshes modifications list.
    await user.click(screen.getByRole('tab', { name: 'Détails' }));
    const moveRow = screen.getByRole('row', { name: /Étagère Nord/ });
    await user.click(
      within(moveRow).getByRole('button', { name: 'Plus d’actions' }),
    );
    await user.click(
      screen.getByRole('menuitem', { name: 'Corriger le déplacement' }),
    );
    fireEvent.change(screen.getByDisplayValue('Déplacement initial'), {
      target: { value: 'Déplacement corrigé' },
    });
    await user.click(
      within(
        screen.getByRole('dialog', { name: 'Corriger le déplacement' }),
      ).getByRole('button', { name: 'Enregistrer' }),
    );
    await waitFor(() => {
      expect(onCorrectMovement).toHaveBeenCalledTimes(1);
      expect(vi.mocked(apiGet)).toHaveBeenCalledTimes(3);
    });

    // 3. Update DNA validation -> refreshes modifications list again.
    await user.click(screen.getByRole('button', { name: /ADN.*validée/i }));
    const dnaDialog = screen.getByRole('dialog');
    const urlInput = within(dnaDialog).getByRole('textbox');
    fireEvent.change(urlInput, {
      target: { value: 'https://example.invalid/dna-updated' },
    });
    await user.click(
      within(dnaDialog).getByRole('button', { name: /Enregistrer/i }),
    );
    await waitFor(() => {
      expect(onMutateDnaValidation).toHaveBeenCalledTimes(1);
      expect(vi.mocked(apiGet)).toHaveBeenCalledTimes(4);
    });

    await user.click(screen.getByRole('tab', { name: 'Journal' }));
    expect(screen.getAllByRole('listitem')).toHaveLength(3);
    expect(screen.getByText('Validation ADN modifiée')).toBeTruthy();
    expect(screen.getByText('Déplacement corrigé')).toBeTruthy();
    expect(screen.queryByText('Note de déplacement corrigée')).toBeNull();
    await user.click(
      screen.getByRole('button', {
        name: 'Note : Déplacement corrigé. Texte modifié',
      }),
    );
    const note = await screen.findByRole('dialog', {
      name: 'Note : Déplacement corrigé. Texte modifié',
    });
    expect(note.textContent).toBe(
      'NoteAvantDéplacement initialAprèsNote de déplacement corrigée',
    );
  });
});

describe('BoxModificationsPanel rendering and states', () => {
  function makeState(
    overrides: Partial<BoxModificationsState> = {},
  ): BoxModificationsState {
    return {
      entries: [],
      totalCount: 0,
      hasMore: false,
      nextCursor: null,
      hasLoadedOnce: true,
      lastLoadedAt: new Date('2026-12-14T12:00:00Z'),
      isLoading: false,
      error: null,
      isLoadingMore: false,
      loadMoreError: null,
      loadMore: vi.fn(),
      retry: vi.fn(),
      ...overrides,
    };
  }

  it('hides the repeating box code, stays read-only, preserves 0 vs empty, masks foreign zones, and labels all listed actions including box_details_updated', () => {
    const tFr = createTranslator('fr');
    const longNote =
      'Observation détaillée sur la colonie après transfert et acclimatation prolongée avec une référence très longue sans coupure_0123456789012345678901234567890123456789.';
    const entries: JournalEntry[] = [
      // 1. box_details_updated (PR #239): date_entree, volume_litres (0.00 vs null), long note
      makeEntry({
        created_at: '2026-12-14T15:00:00+00:00',
        action_code: 'box_details_updated',
        group: 'boxes',
        sentence_key: 'auditActionBoxDetailsUpdatedText',
        details: {
          date_entree: { before: '2026-10-01', after: '2026-10-15' },
          volume_litres: { before: null, after: '0.00' },
          note: { before: null, after: longNote },
        },
        comparison: null,
      }),
      // 2. box_details_updated reverse direction: 0.00 -> null and date cleared
      makeEntry({
        created_at: '2026-12-14T14:30:00+00:00',
        action_code: 'box_details_updated',
        group: 'boxes',
        sentence_key: 'auditActionBoxDetailsUpdatedText',
        details: {
          date_entree: { before: '2026-10-01', after: null },
          volume_litres: { before: '0.00', after: null },
          note: { before: 'Ancienne note', after: null },
        },
        comparison: null,
      }),
      // 3. biological_measurement_corrected: 0 distinct from empty in both directions + estimates
      makeEntry({
        created_at: '2026-12-14T14:00:00+00:00',
        action_code: 'biological_measurement_corrected',
        group: 'measurements',
        sentence_key: 'auditActionBiologicalMeasurementCorrectedText',
        details: {
          polypes: { before: 0, after: null },
          ephyrules: { before: null, after: 0 },
          salinite_psu: { before: 0, after: 31.5 },
        },
        comparison: {
          available: true,
          before: { polypes: 0, ephyrules: null, salinite_psu: 0 },
          after: { polypes: null, ephyrules: 0, salinite_psu: 31.5 },
        },
      }),
      // 4. box_movement_corrected with masked foreign zone (location: null, nouvelle_zone after: null) and ISO datetime
      makeEntry({
        created_at: '2026-12-14T13:00:00+00:00',
        action_code: 'box_movement_corrected',
        group: 'boxes',
        sentence_key: 'auditActionBoxMovementCorrectedText',
        details: {},
        location: null,
        comparison: {
          available: true,
          before: {
            nouvelle_zone: 'Armoire visible',
            date_deplacement: '2026-11-03T09:30:00+00:00',
          },
          after: {
            nouvelle_zone: null,
            date_deplacement: '2026-11-04T09:30:00+00:00',
          },
        },
      }),
      // 5. box_movement_inserted
      makeEntry({
        created_at: '2026-12-14T12:30:00+00:00',
        action_code: 'box_movement_inserted',
        group: 'boxes',
        sentence_key: 'auditActionBoxMovementInsertedText',
        details: {},
        location: 'Étagère Nord',
        comparison: null,
      }),
      // 6. box_movement_removed
      makeEntry({
        created_at: '2026-12-14T12:00:00+00:00',
        action_code: 'box_movement_removed',
        group: 'boxes',
        sentence_key: 'auditActionBoxMovementRemovedText',
        details: {},
        movement_removed: {
          origin: 'Armoire A',
          destination: 'Armoire B',
          moved_date: '2026-12-11',
          reason: 'Erreur de saisie',
        },
        comparison: null,
      }),
      // 7. box_identity_corrected with comparison unavailable fallback
      makeEntry({
        created_at: '2026-12-14T11:30:00+00:00',
        action_code: 'box_identity_corrected',
        group: 'boxes',
        sentence_key: 'auditActionBoxIdentityCorrectedText',
        details: {},
        comparison: {
          available: false,
          label_key: 'auditComparisonUnavailable',
        },
      }),
      // 8. box_dna_validation_updated & revoked
      makeEntry({
        created_at: '2026-12-14T11:00:00+00:00',
        action_code: 'box_dna_validation_updated',
        group: 'boxes',
        sentence_key: 'auditActionBoxDnaValidationUpdatedText',
        details: {},
        comparison: null,
        proof_link: {
          href: 'https://example.invalid/proof',
          label_key: 'dnaEvidenceLabel',
        },
      }),
      makeEntry({
        created_at: '2026-12-14T10:30:00+00:00',
        action_code: 'box_dna_validation_revoked',
        group: 'boxes',
        sentence_key: 'auditActionBoxDnaValidationRevokedText',
        details: {},
        comparison: null,
        proof_link: null,
      }),
    ];

    render(
      <BoxModificationsPanel
        modifications={makeState({ entries, totalCount: entries.length })}
        t={tFr}
        timeZone="Europe/Paris"
      />,
    );

    const rows = screen.getAllByRole('listitem');
    expect(rows).toHaveLength(entries.length);

    // Repeating box code is hidden across rows; only note bubbles are buttons (read-only).
    for (const row of rows) {
      expect(row.textContent).not.toContain('ATL-AAU-1.001');
      expect(
        within(row)
          .queryAllByRole('button')
          .filter(
            (button) => button.getAttribute('aria-haspopup') !== 'dialog',
          ),
      ).toHaveLength(0);
    }

    // 1. box_details_updated: readable labels, formatted dates, 0.00 L distinct from empty, full long note
    expect(rows[0].textContent).toContain('Informations modifiées');
    expect(rows[0].textContent).toContain('Début du suivi');
    expect(rows[0].textContent).toContain('1 oct. 2026');
    expect(rows[0].textContent).toContain('15 oct. 2026');
    expect(rows[0].textContent).toContain('Volume (L)');
    expect(rows[0].textContent).toContain('Avant: Non précisé→Après: 0,00 L');
    expect(rows[0].textContent).not.toContain(longNote);
    fireEvent.click(
      within(rows[0]).getByRole('button', {
        name: 'Note : Informations modifiées. Texte modifié',
      }),
    );
    expect(screen.getByRole('dialog').textContent).toBe(
      `NoteAvantNon préciséAprès${longNote}`,
    );
    fireEvent.keyDown(document, { key: 'Escape' });

    // 2. box_details_updated reverse: 0,00 L -> Non précisé
    expect(rows[1].textContent).toContain('Avant: 0,00 L→Après: Non précisé');
    expect(rows[1].textContent).toContain(
      'Avant: 1 oct. 2026→Après: Non précisé',
    );
    fireEvent.click(
      within(rows[1]).getByRole('button', {
        name: 'Note : Informations modifiées. Texte modifié',
      }),
    );
    expect(screen.getByRole('dialog').textContent).toBe(
      'NoteAvantAncienne noteAprèsNon précisé',
    );
    fireEvent.keyDown(document, { key: 'Escape' });

    // 3. biological_measurement_corrected: 0 distinct from empty in both directions
    expect(rows[2].textContent).toContain('Avant: 0→Après: Non précisé');
    expect(rows[2].textContent).toContain('Avant: Non précisé→Après: 0');
    expect(rows[2].textContent).toContain('Avant: 0 PSU→Après: 31,5 PSU');

    // 4. box_movement_corrected: masked zone uses auditValueNotSpecified and ISO datetime is formatted
    expect(rows[3].textContent).toContain('Nouvelle zone');
    expect(rows[3].textContent).toContain(
      'Avant: Armoire visible→Après: Non précisé',
    );
    expect(rows[3].textContent).toContain('Date du déplacement');
    expect(rows[3].textContent).not.toContain('2026-11-03T09:30:00+00:00');
    expect(rows[3].textContent).toContain('3 nov. 2026');

    // 5. box_movement_inserted
    expect(rows[4].textContent).toContain('Déplacement passé ajouté');
    expect(rows[4].textContent).toContain('Étagère Nord');

    // 6. box_movement_removed
    expect(rows[5].textContent).toContain('Déplacement supprimé');
    expect(rows[5].textContent).toContain(
      'Armoire A → Armoire B, le 11 déc. 2026 / Motif : Erreur de saisie',
    );

    // 7. box_identity_corrected unavailable comparison
    expect(rows[6].textContent).toContain('Identité corrigée');
    expect(rows[6].textContent).toContain(tFr('auditComparisonUnavailable'));

    // 8. DNA validation updated with proof link + revoked
    expect(rows[7].textContent).toContain('Validation ADN modifiée');
    const proofLink = within(rows[7]).getByRole('link', {
      name: tFr('dnaEvidenceLabel'),
    });
    expect(proofLink.getAttribute('href')).toBe(
      'https://example.invalid/proof',
    );
    expect(rows[8].textContent).toContain('Validation ADN retirée');
  });

  it.each([
    [
      'en',
      'Details updated',
      'Tracking start',
      'Volume (L)',
      '0.00 L',
      'Not specified',
    ],
    [
      'ja',
      '基本情報を変更しました',
      '管理開始日',
      '容量（L）',
      '0.00 L',
      '未指定',
    ],
  ] as const)(
    'localizes box_details_updated fields in %s without repeating the box code',
    (language, sentence, dateLabel, volumeLabel, zeroVolume, missingLabel) => {
      const t = createTranslator(language);
      render(
        <BoxModificationsPanel
          modifications={makeState({
            entries: [
              makeEntry({
                action_code: 'box_details_updated',
                group: 'boxes',
                sentence_key: 'auditActionBoxDetailsUpdatedText',
                details: {
                  date_entree: { before: '2026-10-01', after: '2026-10-15' },
                  volume_litres: { before: null, after: '0.00' },
                  note: { before: null, after: 'Sample lab note' },
                },
                comparison: null,
              }),
            ],
            totalCount: 1,
          })}
          t={t}
          timeZone="UTC"
        />,
      );

      const row = screen.getByRole('listitem');
      expect(row.textContent).toContain(sentence);
      expect(row.textContent).not.toContain('ATL-AAU-1.001');
      expect(row.textContent).toContain(dateLabel);
      expect(row.textContent).toContain(volumeLabel);
      expect(row.textContent).toContain(zeroVolume);
      expect(row.textContent).toContain(missingLabel);
      expect(row.textContent).not.toContain('Sample lab note');
      const button = within(row).getByRole('button');
      expect(button.getAttribute('aria-label')).toBe(
        t('auditJournalNoteOpenChanged')
          .replace('{label}', t('auditMetaNote'))
          .replace('{action}', sentence),
      );
      fireEvent.click(button);
      expect(screen.getByRole('dialog').textContent).toContain(
        'Sample lab note',
      );
    },
  );

  it('renders loading, initial error with retry, stale refresh banner, and empty states', async () => {
    const user = userEvent.setup();
    const tFr = createTranslator('fr');
    const retry = vi.fn();

    // Initial loading
    const { rerender } = render(
      <BoxModificationsPanel
        modifications={makeState({
          hasLoadedOnce: false,
          isLoading: true,
        })}
        t={tFr}
      />,
    );
    expect(screen.getByRole('status')).toBeTruthy();

    // Initial error with retry
    rerender(
      <BoxModificationsPanel
        modifications={makeState({
          hasLoadedOnce: false,
          error: 'Server unreachable',
          retry,
        })}
        t={tFr}
      />,
    );
    expect(screen.getByText(tFr('boxModificationsErrorTitle'))).toBeTruthy();
    expect(screen.getByText('Server unreachable')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: tFr('commonRetry') }));
    expect(retry).toHaveBeenCalledTimes(1);

    // Stale refresh error keeps loaded entries visible
    rerender(
      <BoxModificationsPanel
        modifications={makeState({
          entries: [makeEntry({ location: 'Données conservées' })],
          totalCount: 1,
          error: 'Refresh failed',
          retry,
        })}
        t={tFr}
      />,
    );
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(screen.getByText('Données conservées')).toBeTruthy();

    // Empty state
    rerender(
      <BoxModificationsPanel
        modifications={makeState({ entries: [], totalCount: 0 })}
        t={tFr}
      />,
    );
    expect(screen.getByText(tFr('boxModificationsEmpty'))).toBeTruthy();
  });
});
