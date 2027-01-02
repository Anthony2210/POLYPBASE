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
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../api/client';
import * as boxHistory from '../hooks/useBoxHistory';
import * as inactiveStatusRepairs from '../hooks/useInactiveStatusRepairs';
import * as missingWeeksHook from '../hooks/useMissingMeasurementWeeks';
import { createTranslator, type Language } from '../i18n';
import type {
  BiologicalMeasurement,
  BoxDetail,
  BoxItem,
  MeasurementCorrectionHandle,
  ThermalZone,
  UserProfile,
} from '../types';
import type { HistoryEvent } from '../utils/boxHistory';
import type { MovementRemovalReceipt } from '../utils/movementRemoval';
import { formatDisplayCalendarDate } from '../utils/dateFormat';
import BoxPage from './BoxPage';
import ReadingComment from './ReadingComment';

// jsdom does not implement window.matchMedia, which the layout hooks query
// during render; the stub answers no media query so the tablet layout renders.
// jsdom also lacks ResizeObserver, which the insights lineage graph observes.
// The insights module is preloaded so the header commits without waiting for
// a cold dynamic-import transform.
// Tests pick a layout; the default answers no media query (tablet layout).
let layout: 'tablet' | 'desktop' | 'phone' = 'tablet';
function matchesLayout(query: string) {
  if (layout === 'desktop') return query.includes('pointer: fine');
  if (layout === 'phone') return !query.includes('pointer: fine');
  return false;
}
// The layout hooks listen for changes; a test can switch layout while rendered.
const layoutListeners = new Set<() => void>();
function switchLayout(next: typeof layout) {
  layout = next;
  act(() => {
    for (const listener of [...layoutListeners]) listener();
  });
}

beforeAll(async () => {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: (query: string) => ({
      get matches() {
        return matchesLayout(query);
      },
      media: query,
      addEventListener: (_type: string, listener: () => void) =>
        layoutListeners.add(listener),
      removeEventListener: (_type: string, listener: () => void) =>
        layoutListeners.delete(listener),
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

// Partial fixture: the component ignores the returned measurement, so only the
// fields the call sites read are set and the rest is cast away.
function makeMeasurement(): BiologicalMeasurement {
  return {
    id: 1,
    measured_on: '2026-11-01',
    polyp_count: 0,
    ephyrae_count: 0,
    salinity_psu: null,
    culture_status: null,
    needs_attention: null,
    notes: null,
    user: null,
    user_identity: null,
    created_at: '2026-11-01T00:00:00Z',
    can_edit: true,
    edit_deadline: null,
    edit_restriction: null,
  } as BiologicalMeasurement;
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

async function renderBoxPageView({
  box = makeBox(),
  zones = [makeZone()],
  profile = makeProfile(),
  onCreateMeasurement = vi.fn(),
  measurementPrefill = null,
  onDeactivateBox = vi.fn(async () => {}),
  onReactivateBox = vi.fn(async () => {}),
  onOpenSpecies = vi.fn(),
  onBack = vi.fn(),
  onUpdatePlannedWeekday = vi.fn(),
  onUpdateBoxDetails = vi.fn(async () => {}),
  onRefreshMeasurementState = vi.fn(async () => makeBoxDetail()),
  onRepairInactiveStatus,
  onRemoveMovement,
  onRefreshMovementState = vi.fn(async () => makeBoxDetail()),
  onReadRemovalBox = vi.fn(async () => makeBoxDetail()),
  onInsertMovement,
  onMoveBox = vi.fn(async () => makeBoxDetail()),
  onCreateSubculture = vi.fn(),
  sessionRecovery,
  language = 'fr',
}: {
  language?: Language;
  box?: BoxItem | null;
  zones?: ThermalZone[];
  profile?: UserProfile;
  onCreateMeasurement?: ComponentProps<typeof BoxPage>['onCreateMeasurement'];
  measurementPrefill?: MeasurementCorrectionHandle | null;
  onDeactivateBox?: ComponentProps<typeof BoxPage>['onDeactivateBox'];
  onReactivateBox?: ComponentProps<typeof BoxPage>['onReactivateBox'];
  onOpenSpecies?: ComponentProps<typeof BoxPage>['onOpenSpecies'];
  onBack?: () => void;
  onUpdatePlannedWeekday?: ComponentProps<
    typeof BoxPage
  >['onUpdatePlannedWeekday'];
  onUpdateBoxDetails?: ComponentProps<typeof BoxPage>['onUpdateBoxDetails'];
  onRefreshMeasurementState?: ComponentProps<
    typeof BoxPage
  >['onRefreshMeasurementState'];
  onRepairInactiveStatus?: ComponentProps<
    typeof BoxPage
  >['onRepairInactiveStatus'];
  onRemoveMovement?: ComponentProps<typeof BoxPage>['onRemoveMovement'];
  onRefreshMovementState?: ComponentProps<
    typeof BoxPage
  >['onRefreshMovementState'];
  onReadRemovalBox?: ComponentProps<typeof BoxPage>['onReadRemovalBox'];
  onInsertMovement?: ComponentProps<typeof BoxPage>['onInsertMovement'];
  onMoveBox?: ComponentProps<typeof BoxPage>['onMoveBox'];
  onCreateSubculture?: ComponentProps<typeof BoxPage>['onCreateSubculture'];
  sessionRecovery?: ComponentProps<typeof BoxPage>['sessionRecovery'];
} = {}) {
  const page = (
    box: BoxItem | null,
    isLoading = false,
    viewer: UserProfile = profile,
  ) => (
    <BoxPage
      box={box}
      zones={zones}
      profile={viewer}
      language={language}
      qrLabelSelection={[]}
      isLoading={isLoading}
      onCreateMeasurement={onCreateMeasurement}
      isOperationCurrent={() => true}
      onUpdateMeasurement={vi.fn()}
      onRefreshMeasurementState={onRefreshMeasurementState}
      onCorrectMovement={vi.fn()}
      onRefreshMovementState={onRefreshMovementState}
      onReadRemovalBox={onReadRemovalBox}
      onInsertMovement={onInsertMovement}
      onMutateDnaValidation={vi.fn()}
      onRefreshDnaValidation={vi.fn(async () => makeBoxDetail())}
      onUpdatePlannedWeekday={onUpdatePlannedWeekday}
      onUpdateBoxDetails={onUpdateBoxDetails}
      onCreateSubculture={onCreateSubculture}
      onMoveBox={onMoveBox}
      onDeactivateBox={onDeactivateBox}
      onReactivateBox={onReactivateBox}
      onRepairInactiveStatus={onRepairInactiveStatus}
      onRemoveMovement={onRemoveMovement}
      onLoadLineageGraph={vi.fn()}
      measurementPrefill={measurementPrefill}
      onMeasurementPrefillConsumed={vi.fn()}
      onOpenBox={vi.fn()}
      onOpenZone={vi.fn()}
      onOpenSpecies={onOpenSpecies}
      onAddQrLabel={vi.fn()}
      onBack={onBack}
      onOpenQrLabelSelection={vi.fn()}
      onConfirmPrintedLabels={vi.fn(async () => true)}
      confirmAction={vi.fn(async () => true)}
      sessionRecovery={sessionRecovery}
      t={createTranslator(language)}
    />
  );
  const { container, rerender } = render(page(box));
  const header = await waitFor(
    () => {
      const header = container.querySelector<HTMLElement>(
        'header[data-layout]',
      );
      if (!header) throw new Error('the box header must render');
      return within(header);
    },
    { timeout: 3000 },
  );
  return {
    container,
    header,
    refreshBox: (next: BoxItem | null, isLoading = false) =>
      rerender(page(next, isLoading)),
    changeProfile: (next: UserProfile, nextBox: BoxItem | null = box) =>
      rerender(page(nextBox, false, next)),
  };
}

async function renderBoxPage(
  options?: Parameters<typeof renderBoxPageView>[0],
) {
  return (await renderBoxPageView(options)).header;
}

it('keeps Back first and focused on desktop while the box loads or is missing', async () => {
  const user = userEvent.setup();
  const onBack = vi.fn();
  const t = createTranslator('fr');
  layout = 'desktop';
  try {
    const { refreshBox } = await renderBoxPageView({ onBack });
    const back = screen.getByRole('button', { name: t('back') });
    await user.tab();
    expect(document.activeElement).toBe(back);

    refreshBox(null, true);
    expect(screen.getByText(t('boxSheet'))).toBeTruthy();
    expect(screen.getByRole('button', { name: t('back') })).toBe(back);
    await user.keyboard('{Enter}');

    refreshBox(null);
    expect(
      screen.getByRole('heading', { name: t('boxNotFound') }),
    ).toBeTruthy();
    expect(document.activeElement).toBe(back);
    await user.keyboard('{Enter}');
    expect(onBack).toHaveBeenCalledTimes(2);
  } finally {
    layout = 'tablet';
  }
});

it('keeps recorded movements hidden when the same box receives new chart data', async () => {
  const movedAt = '2026-11-07T10:00:00Z';
  const move: HistoryEvent = {
    id: 'movement:1',
    kind: 'ordinary',
    temporal_precision: 'exact',
    occurred_at: movedAt,
    iso_year: 2026,
    iso_week: 45,
    from_thermal_zone: makeZone({ id: 8, name: 'Origin' }),
    to_thermal_zone: makeZone(),
    actor: null,
    provenance: 'box_movement',
    evidence: {},
    reconciliation_status: 'recorded',
    recorded_movement_id: 1,
    can_correct: false,
    notes: '',
  };
  const historyState = {
    events: [move],
    loading: false,
    failed: false,
    retry: vi.fn(),
  };
  const history = vi
    .spyOn(boxHistory, 'useBoxHistory')
    .mockReturnValue(historyState);
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ results: [] })),
  );
  try {
    const box = {
      ...makeBoxDetail(),
      locations: [],
      movements: [],
      biological_measurements: [],
    };
    const { refreshBox } = await renderBoxPageView({ box });
    const toggle = () => screen.getByRole('button', { name: 'Déplacements' });
    const marks = () =>
      screen.queryAllByRole('button', { name: /^Déplacement - / });
    expect(marks()).toHaveLength(1);
    await userEvent.click(toggle());
    expect(toggle().getAttribute('aria-pressed')).toBe('false');
    expect(marks()).toHaveLength(0);

    const refreshed = {
      ...box,
      locations: [
        {
          id: 1,
          thermal_zone: makeZone(),
          starts_at: movedAt,
          ends_at: null,
          end_date_unknown: false,
          notes: '',
        },
      ],
    };
    history.mockReturnValue({
      ...historyState,
      events: [
        move,
        {
          ...move,
          id: 'movement:2',
          recorded_movement_id: 2,
          occurred_at: '2026-11-08T10:00:00Z',
        },
      ],
    });
    refreshBox(refreshed);
    expect(toggle().getAttribute('aria-pressed')).toBe('false');
    expect(marks()).toHaveLength(0);

    await userEvent.click(toggle());
    expect(toggle().getAttribute('aria-pressed')).toBe('true');
    expect(marks()).toHaveLength(2);
  } finally {
    cleanup();
    vi.unstubAllGlobals();
    history.mockRestore();
  }
});

it('opens the history correction editor with zero counts and empty optional values intact', async () => {
  const t = createTranslator('fr');
  const measurement = {
    ...makeMeasurement(),
    measured_on: '2026-12-14',
  };
  const prefill: MeasurementCorrectionHandle = {
    id: measurement.id,
    box_id: 17,
    box_code: 'ATL-AAU-1.001',
  };
  await renderBoxPageView({
    box: {
      ...makeBoxDetail(),
      latest_measurement: measurement,
      biological_measurements: [measurement],
    } as BoxDetail,
    measurementPrefill: prefill,
  });

  await waitFor(() => {
    expect(
      (screen.getByLabelText(t('polypCountLabel')) as HTMLInputElement).value,
    ).toBe('0');
  });
  expect(
    (screen.getByLabelText(t('ephyraeCountLabel')) as HTMLInputElement).value,
  ).toBe('0');
  expect(
    (screen.getByLabelText(t('salinityFull')) as HTMLInputElement).value,
  ).toBe('');
  expect(
    (screen.getByLabelText(t('observation')) as HTMLTextAreaElement).value,
  ).toBe('');
  expect(
    (screen.getByLabelText(t('measurementDate')) as HTMLInputElement).value,
  ).toBe('2026-12-14');
});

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
    expect(header.getByText('Salinité (PSU)')).toBeDefined();
    expect(header.getByText('31.0')).toBeDefined();
    expect(header.getByText('Température (°C)')).toBeDefined();
    expect(header.getByText('24.5')).toBeDefined();
  });

  it('renders the summary without a zone and still no zone salinity', async () => {
    const header = await renderBoxPage({
      box: makeBox({ thermal_zone: null, latest_salinity_psu: null }),
      zones: [],
    });
    expect(header.queryByText('Sal. armoire')).toBeNull();
    expect(header.getByText('Sans emplacement')).toBeDefined();
    const salinityField = header.getByText('Salinité (PSU)').parentElement;
    expect(salinityField).not.toBeNull();
    expect(within(salinityField as HTMLElement).getByText('-')).toBeDefined();
  });

  it('shows the no-day label when no day is planned', async () => {
    const header = await renderBoxPage({
      box: makeBox({ planned_weekday: null }),
    });
    const dayField = header.getByText('Jour de relevé').parentElement;
    expect(
      within(dayField as HTMLElement).getByText('aucun jour'),
    ).toBeDefined();
  });

  it('shows the first record date when the entry date is unknown', async () => {
    const header = await renderBoxPage({
      box: makeBox({ entered_on: null, first_measurement_on: '2026-11-07' }),
    });
    const dateField = header.getByText('Début du suivi')
      .parentElement as HTMLElement;
    expect(dateField.querySelector('dd')?.textContent).toBe('7 nov. 2026');
  });

  it('drops the small "Fiche de la boîte" label and keeps the code as the focus heading', async () => {
    const header = await renderBoxPage();
    expect(header.queryByText('Fiche de la boîte')).toBeNull();
    const heading = header.getByRole('heading', { name: 'ATL-AAU-1.001' });
    expect(heading.hasAttribute('data-box-page-focus-target')).toBe(true);
  });
});

describe('BoxPage header actions by layout', () => {
  const admin = () =>
    makeProfile({
      memberships: [
        {
          organization: { id: 1, name: 'Demo Lab', slug: 'demo-lab' },
          role: 'admin',
          role_label: 'Administrateur',
          is_responsable: false,
        },
      ],
    });

  afterEach(() => {
    layout = 'tablet';
    cleanup();
  });

  it.each(['admin', 'lab_technician', 'viewer'] as const)(
    'uses the server DNA capability for a %s with existing proof',
    async (role) => {
      const profile = makeProfile();
      profile.memberships[0].role = role;
      const box = {
        ...makeBox(),
        can_edit_dna_validation: role !== 'viewer',
        dna_validation: {
          id: 1,
          evidence_url: 'https://example.test/demo-proof',
          revision: 1,
          created_by: 'Demo account',
          created_at: '2026-11-01T10:00:00Z',
        },
      };
      const header = await renderBoxPage({ box, profile });
      const proof = header.queryByRole('button', { name: /ADN.*validée/i });
      if (role === 'viewer') {
        expect(proof).toBeNull();
        const icon = header.getByRole('img', { name: /ADN.*validée/i });
        expect(icon.textContent).toBe('');
        fireEvent.click(icon);
        expect(screen.queryByRole('dialog')).toBeNull();
        return;
      }
      fireEvent.click(proof as HTMLButtonElement);
      expect(screen.getByRole('dialog').getAttribute('aria-modal')).toBe(
        'true',
      );
      expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe(
        'https://example.test/demo-proof',
      );
    },
  );

  it.each(
    (['admin', 'lab_technician'] as const).flatMap((role) =>
      (['desktop', 'tablet', 'phone'] as const).map(
        (device) => [role, device] as const,
      ),
    ),
  )(
    'opens the original add-proof URL dialog for %s on %s',
    async (role, device) => {
      layout = device;
      const profile = makeProfile();
      profile.memberships[0].role = role;
      const header = await renderBoxPage({
        profile,
        box: {
          ...makeBox(),
          dna_validation: null,
          can_edit_dna_validation: true,
        } as BoxDetail,
      });
      const icon = header.getByRole('button', {
        name: 'Validation ADN : non renseignée',
      });
      expect(icon.getAttribute('title')).toBe(
        'Validation ADN : non renseignée',
      );
      expect(icon.textContent).toBe('');
      await userEvent.setup().click(icon);
      const dialog = screen.getByRole('dialog', {
        name: 'Ajouter une preuve ADN',
      });
      const input = within(dialog).getByRole('textbox') as HTMLInputElement;
      expect(input.type).toBe('url');
      expect(input.value).toBe('');
      expect(document.activeElement).toBe(input);
      await userEvent.setup().type(input, 'https://example.test/demo-proof');
      expect(input.value).toBe('https://example.test/demo-proof');
    },
  );

  it.each(['desktop', 'tablet', 'phone'] as const)(
    'shows all active info and actions on %s',
    async (device) => {
      layout = device;
      const header = await renderBoxPage({ profile: admin() });
      for (const label of [
        'Emplacement',
        'Jour de relevé',
        'Température (°C)',
        'Salinité (PSU)',
        'Début du suivi',
      ]) {
        expect(header.getByText(label)).toBeDefined();
      }
    },
  );

  it.each(['desktop', 'tablet', 'phone'] as const)(
    'hides inactive info and movement while keeping reactivation on %s',
    async (device) => {
      layout = device;
      const header = await renderBoxPage({
        box: makeBox({ status: 'inactive' }),
        profile: admin(),
      });
      for (const label of [
        'Emplacement',
        'Jour de relevé',
        'Température (°C)',
        'Salinité (PSU)',
      ]) {
        expect(header.queryByText(label)).toBeNull();
      }
      expect(header.getByText('Début du suivi')).toBeDefined();
      if (device === 'phone') {
        await userEvent
          .setup()
          .click(header.getByRole('button', { name: /Actions/ }));
        expect(screen.queryByRole('menuitem', { name: 'Déplacer' })).toBeNull();
        expect(
          screen.getByRole('menuitem', { name: 'Réactiver le suivi' }),
        ).toBeDefined();
      } else {
        expect(header.queryByRole('button', { name: 'Déplacer' })).toBeNull();
        expect(
          header.getByRole('button', { name: 'Réactiver le suivi' }),
        ).toBeDefined();
      }
    },
  );

  it.each(['desktop', 'tablet', 'phone'] as const)(
    'offers the weekday select in the %s admin header',
    async (device) => {
      layout = device;
      const header = await renderBoxPage({
        profile: admin(),
        box: makeBox({ planned_weekday: 3 }),
      });
      const select = header.getByRole<HTMLSelectElement>('combobox', {
        name: 'Jour de relevé',
      });
      expect(select.value).toBe('3');
      expect(Array.from(select.options, (option) => option.label)).toEqual([
        'aucun jour',
        'lundi',
        'mardi',
        'mercredi',
        'jeudi',
        'vendredi',
        'samedi',
        'dimanche',
      ]);
    },
  );

  it.each(['lab_technician', 'viewer', 'foreign_admin'] as const)(
    'renders plain weekday text for %s',
    async (role) => {
      const profile = role === 'foreign_admin' ? admin() : makeProfile();
      if (role === 'foreign_admin')
        profile.active_organization = { ...organization, id: 2 };
      else profile.memberships[0].role = role;
      const header = await renderBoxPage({
        profile,
        box: makeBox({ planned_weekday: 3 }),
      });
      expect(header.queryByRole('combobox')).toBeNull();
      expect(header.getByText('mercredi').tagName).toBe('DD');
    },
  );

  it('saves a selection once and clears feedback on success', async () => {
    let complete!: () => void;
    const onUpdatePlannedWeekday = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          complete = resolve;
        }),
    );
    const header = await renderBoxPage({
      profile: admin(),
      box: makeBox({ planned_weekday: 3 }),
      onUpdatePlannedWeekday,
    });
    const select = header.getByRole<HTMLSelectElement>('combobox');
    fireEvent.change(select, { target: { value: '5' } });
    expect(select.value).toBe('5');
    expect(select.disabled).toBe(true);
    expect(select.getAttribute('aria-busy')).toBe('true');
    expect(header.getByRole('status').textContent).toBe('');
    fireEvent.change(select, { target: { value: '7' } });
    expect(onUpdatePlannedWeekday).toHaveBeenCalledExactlyOnceWith(17, 5);
    await act(async () => complete());
    expect(select.disabled).toBe(false);
    expect(header.getByRole('status').textContent).toBe('');
    expect(header.queryByText('Jour de relevé enregistré.')).toBeNull();
  });

  it.each([
    [new Error('Offline'), 'Impossible d’enregistrer le jour de relevé.'],
    [new ApiError(403, 'Forbidden'), /Merci de contacter un administrateur/],
  ] as const)(
    'restores the previous day and reports a translated error (%s)',
    async (error, message) => {
      const onUpdatePlannedWeekday = vi.fn().mockRejectedValue(error);
      const header = await renderBoxPage({
        profile: admin(),
        box: makeBox({ planned_weekday: 3 }),
        onUpdatePlannedWeekday,
      });
      const select = header.getByRole<HTMLSelectElement>('combobox');
      fireEvent.change(select, { target: { value: '' } });
      expect(onUpdatePlannedWeekday).toHaveBeenCalledExactlyOnceWith(17, null);
      await waitFor(() =>
        expect(header.getByRole('status').textContent).toMatch(message),
      );
      expect(select.value).toBe('3');
      expect(select.disabled).toBe(false);
    },
  );

  it.each(['desktop', 'tablet', 'phone'] as const)(
    'omits the last movement card and keeps the remaining sections on %s',
    async (device) => {
      layout = device;
      await renderBoxPage({
        profile: admin(),
        box: {
          ...makeBox(),
          movements: [
            {
              id: 8,
              kind: 'ordinary',
              moved_at: '2026-11-18T10:00:00Z',
              notes: 'Demo move',
              from_thermal_zone: { id: 1, name: 'Demo origin' },
              to_thermal_zone: { id: 2, name: 'Armoire 4' },
            },
          ],
        } as BoxDetail,
      });
      expect(
        screen.queryByRole('heading', { name: 'Dernier déplacement' }),
      ).toBeNull();
      expect(
        screen.getByRole('tab', {
          name: createTranslator('fr')('analysisTabDetails'),
        }),
      ).toBeDefined();
    },
  );

  it.each(['active', 'pending_review', 'inactive'])(
    'shows the desktop QR only for an active or pending box (%s)',
    async (status) => {
      layout = 'desktop';
      const box = {
        ...makeBox({ status }),
        qr_image_url: '/api/boxes/17/qr.svg',
        scan_url: '/bac/demo-box',
      };
      const header = await renderBoxPage({ box, profile: admin() });
      const qr = header.queryByRole('button', { name: /QR.*ATL-AAU-1\.001/ });
      if (status === 'inactive') {
        expect(qr).toBeNull();
        expect(
          header
            .getByRole('heading', { name: 'ATL-AAU-1.001' })
            .closest('header')
            ?.querySelector('.box-header-tools'),
        ).toBeNull();
      } else {
        expect(qr?.classList.contains('box-hero-qr')).toBe(true);
      }
    },
  );

  it('offers no QR action for an inactive box on the phone', async () => {
    layout = 'phone';
    const box = {
      ...makeBox({ status: 'inactive' }),
      qr_image_url: '/api/boxes/17/qr.svg',
      scan_url: '/bac/demo-box',
    };
    const header = await renderBoxPage({ box, profile: admin() });
    fireEvent.click(header.getByRole('button', { name: /ATL-AAU-1\.001$/ }));
    expect(
      screen.getAllByRole('menuitem').map((item) => item.textContent),
    ).toEqual(['Réactiver le suivi']);
  });

  it('desktop deactivation asks for confirmation before calling the API', async () => {
    layout = 'desktop';
    const onDeactivateBox = vi.fn(async () => {});
    const header = await renderBoxPage({ profile: admin(), onDeactivateBox });
    // Deactivation is destructive: it sits behind the more-actions menu.
    fireEvent.click(header.getByRole('button', { name: /^Plus d’actions / }));
    fireEvent.click(
      screen.getByRole('menuitem', { name: 'Désactiver le suivi' }),
    );
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Désactiver la boîte')).toBeDefined();
    const submit = within(dialog).getByRole('button', {
      name: 'Confirmer la désactivation',
    }) as HTMLButtonElement;
    // A reason is required; nothing is sent before the explicit confirmation.
    expect(submit.disabled).toBe(true);
    expect(onDeactivateBox).not.toHaveBeenCalled();
    fireEvent.change(within(dialog).getByLabelText('Justification'), {
      target: { value: 'Demo stop' },
    });
    fireEvent.click(submit);
    await waitFor(() =>
      expect(onDeactivateBox).toHaveBeenCalledWith(17, { reason: 'Demo stop' }),
    );
  });

  it('desktop deactivation cancelled from the dialog sends nothing', async () => {
    layout = 'desktop';
    const onDeactivateBox = vi.fn(async () => {});
    const header = await renderBoxPage({ profile: admin(), onDeactivateBox });
    // Deactivation is destructive: it sits behind the more-actions menu.
    fireEvent.click(header.getByRole('button', { name: /^Plus d’actions / }));
    fireEvent.click(
      screen.getByRole('menuitem', { name: 'Désactiver le suivi' }),
    );
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Annuler' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(onDeactivateBox).not.toHaveBeenCalled();
  });

  it('desktop reactivation keeps its own treatment and confirmation', async () => {
    layout = 'desktop';
    const onReactivateBox = vi.fn(async () => {});
    const header = await renderBoxPage({
      box: makeBox({ status: 'inactive' }),
      profile: admin(),
      onReactivateBox,
    });
    const reactivate = header.getByRole('button', {
      name: 'Réactiver le suivi',
    });
    expect(reactivate.classList.contains('activate-box-trigger')).toBe(true);
    fireEvent.click(reactivate);
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Réactiver la boîte')).toBeDefined();
    expect(
      within(dialog).getByRole('button', { name: 'Confirmer la réactivation' }),
    ).toBeDefined();
    expect(onReactivateBox).not.toHaveBeenCalled();
  });

  for (const device of ['desktop', 'tablet', 'phone'] as const) {
    it.each(['admin', 'lab_technician', 'viewer'] as const)(
      `links an active %s to the member species page on ${device}`,
      async (role) => {
        layout = device;
        const profile = makeProfile();
        profile.memberships = profile.memberships.map((membership) => ({
          ...membership,
          role,
        }));
        const onOpenSpecies = vi.fn();
        const header = await renderBoxPage({ profile, onOpenSpecies });
        const link = header.getByRole('link', { name: 'Aurelia aurita' });
        expect(link.getAttribute('href')).toBe(
          `/species/${makeBox().species.id}`,
        );
        fireEvent.click(link);
        expect(onOpenSpecies).toHaveBeenCalledWith(makeBox().species.id);
      },
    );
  }

  it.each(['admin', 'lab_technician', 'viewer'] as const)(
    'offers correction only for the latest movement to %s when permitted',
    async (role) => {
      const profile = makeProfile();
      profile.memberships = profile.memberships.map((membership) => ({
        ...membership,
        role,
      }));
      const movements: BoxDetail['movements'] = [1, 2].map((id) => ({
        id,
        kind: 'ordinary',
        revision: 1,
        has_origin_link: true,
        has_destination_link: true,
        from_thermal_zone: makeZone({ id: 8, name: `Origin ${id}` }),
        to_thermal_zone: makeZone(),
        moved_at: `2026-11-${id === 1 ? '07' : '14'}T10:00:00Z`,
        notes: `Movement ${id}`,
        user: null,
        user_identity: null,
      }));
      const events: HistoryEvent[] = movements.map((movement) => ({
        id: `movement:${movement.id}`,
        kind: 'ordinary',
        temporal_precision: 'exact',
        occurred_at: movement.moved_at,
        iso_year: 2026,
        iso_week: movement.id === 1 ? 45 : 46,
        from_thermal_zone: movement.from_thermal_zone,
        to_thermal_zone: movement.to_thermal_zone,
        actor: null,
        provenance: 'box_movement',
        evidence: {},
        reconciliation_status: 'recorded',
        recorded_movement_id: movement.id,
        can_correct: true,
        notes: movement.notes,
      }));
      const history = vi.spyOn(boxHistory, 'useBoxHistory').mockReturnValue({
        events,
        loading: false,
        failed: false,
        retry: vi.fn(),
      });
      try {
        const box = { ...makeBoxDetail(), movements, locations: [] };
        await renderBoxPage({ box, profile });
        await userEvent.click(screen.getByRole('tab', { name: 'Détails' }));
        const latest = screen.getByRole('row', { name: /Origin 2/ });
        const older = screen.getByRole('row', { name: /Origin 1/ });
        const action = { name: 'Plus d’actions' };
        expect(within(older).queryByRole('button', action)).toBeNull();
        expect(within(latest).queryAllByRole('button', action)).toHaveLength(
          role === 'viewer' ? 0 : 1,
        );
        if (role !== 'viewer') {
          await userEvent.click(within(latest).getByRole('button', action));
          await userEvent.click(
            screen.getByRole('menuitem', { name: 'Corriger le déplacement' }),
          );
          expect(screen.getByDisplayValue('Movement 2')).toBeDefined();
          // The filled date never takes the first focus.
          const dialog = screen.getByRole('dialog', {
            name: 'Corriger le déplacement',
          });
          const date = dialog.querySelector('input[type="date"]');
          expect((date as HTMLInputElement | null)?.value).toBeTruthy();
          await waitFor(() =>
            expect(document.activeElement).toBe(
              within(dialog).queryByRole('combobox', {
                name: 'Destination',
              }) ?? within(dialog).getByRole('textbox'),
            ),
          );
        }
      } finally {
        history.mockRestore();
      }
    },
  );

  it('phone read-only viewers get no menu, QR or mutation control in the header', async () => {
    layout = 'phone';
    const header = await renderBoxPage({
      profile: makeProfile({
        memberships: [
          {
            organization: { id: 1, name: 'Demo Lab', slug: 'demo-lab' },
            role: 'viewer',
            role_label: 'Lecteur',
            is_responsable: false,
          },
        ],
      }),
    });
    // Both links navigate without changing box data.
    expect(header.queryAllByRole('button')).toEqual([]);
    expect(header.getAllByRole('link').map((link) => link.textContent)).toEqual(
      ['Aurelia aurita', 'Armoire 4'],
    );
    // Every field is still visible.
    for (const label of [
      'Emplacement',
      'Jour de relevé',
      'Salinité (PSU)',
      'Température (°C)',
    ])
      expect(header.getByText(label)).toBeDefined();
  });
});

describe('BoxPage on a transferred box', () => {
  const admin = () =>
    makeProfile({
      memberships: [
        {
          organization: { id: 1, name: 'Demo Lab', slug: 'demo-lab' },
          role: 'admin',
          role_label: 'Administrateur',
          is_responsable: false,
        },
      ],
    });

  it.each(['desktop', 'tablet', 'phone'] as const)(
    'offers an admin on %s no QR, action or weekday editor and no notice',
    async (current) => {
      layout = current;
      try {
        const t = createTranslator('fr');
        const box = {
          ...makeBox({ status: 'transferred', thermal_zone: null }),
          qr_image_url: '/api/boxes/17/qr.svg',
          scan_url: '/bac/demo-box',
        };
        const { container, header } = await renderBoxPageView({
          box,
          profile: admin(),
        });
        expect(
          container
            .querySelector('header[data-layout]')
            ?.getAttribute('data-tone'),
        ).toBe('transferred');
        // Exposed to screen readers like every other box status.
        expect(
          header.getByText('Suivi : Transférée').classList.contains('sr-only'),
        ).toBe(true);
        expect(header.queryAllByRole('button')).toEqual([]);
        expect(screen.queryByRole('note')).toBeNull();
        expect(
          screen.queryByText(/transférée à une autre structure/),
        ).toBeNull();
        expect(
          screen.queryByRole('heading', { name: t('newMeasurement') }),
        ).toBeNull();
      } finally {
        layout = 'tablet';
      }
    },
  );
});

describe('BoxPage measurement form', () => {
  function emptyMeasurementBox(): BoxDetail {
    return {
      ...makeBox(),
      latest_salinity_psu: null,
      can_create_measurement: true,
    } as BoxDetail;
  }

  it('leaves empty count and salinity inputs blank', async () => {
    const t = createTranslator('fr');
    layout = 'desktop';
    const { container } = await renderBoxPageView({
      box: emptyMeasurementBox(),
      zones: [],
    });
    expect(
      (
        screen.getByRole('checkbox', {
          name: `${t('measurementEstimation')}: ${t('polypCountLabel')}`,
        }) as HTMLInputElement
      ).disabled,
    ).toBe(true);
    expect(
      (
        screen.getByRole('checkbox', {
          name: `${t('measurementEstimation')}: ${t('ephyraeCountLabel')}`,
        }) as HTMLInputElement
      ).disabled,
    ).toBe(true);
    for (const id of [
      'measurement-polyps',
      'measurement-ephyrae',
      'measurement-salinity',
    ]) {
      const input = container.querySelector<HTMLInputElement>(`#${id}`);
      expect(input).not.toBeNull();
      expect(input?.value).toBe('');
      expect(input?.getAttribute('placeholder')).toBeNull();
    }
    for (const label of screen.getAllByLabelText(t('measurementEstimation'))) {
      expect((label as HTMLInputElement).disabled).toBe(true);
    }
  });

  it('seeds salinity when a pending correction belongs to another box', async () => {
    layout = 'desktop';
    const { container } = await renderBoxPageView({
      box: emptyMeasurementBox(),
      measurementPrefill: {
        id: 12,
        box_id: 99,
        box_code: 'ATL-AAU-1.099',
      },
    });

    await waitFor(() => {
      expect(
        container.querySelector<HTMLInputElement>('#measurement-salinity')
          ?.value,
      ).toBe('32.5');
    });
  });

  it('submits an entered zero as a real zero', async () => {
    const t = createTranslator('fr');
    layout = 'desktop';
    const onCreateMeasurement = vi.fn(async () => makeMeasurement());
    const { container } = await renderBoxPageView({
      box: emptyMeasurementBox(),
      zones: [],
      onCreateMeasurement,
    });
    const polyps = container.querySelector<HTMLInputElement>(
      '#measurement-polyps',
    ) as HTMLInputElement;
    const ephyrae = container.querySelector<HTMLInputElement>(
      '#measurement-ephyrae',
    ) as HTMLInputElement;
    fireEvent.change(polyps, { target: { value: '0' } });
    fireEvent.change(ephyrae, { target: { value: '0' } });
    const estimationCheckboxes = [
      screen.getByRole('checkbox', {
        name: `${t('measurementEstimation')}: ${t('polypCountLabel')}`,
      }),
      screen.getByRole('checkbox', {
        name: `${t('measurementEstimation')}: ${t('ephyraeCountLabel')}`,
      }),
    ];
    for (const checkbox of estimationCheckboxes) {
      expect((checkbox as HTMLInputElement).disabled).toBe(false);
    }
    fireEvent.click(estimationCheckboxes[0]);
    const form = container.querySelector<HTMLFormElement>('form.fake-form');
    expect(form).not.toBeNull();
    fireEvent.submit(form as HTMLFormElement);
    await waitFor(() =>
      expect(onCreateMeasurement).toHaveBeenCalledWith(
        17,
        expect.objectContaining({
          polyp_count: 0,
          ephyrae_count: 0,
          polyp_count_estimated: true,
          ephyrae_count_estimated: false,
        }),
      ),
    );
  });

  it.each([
    [400, 'measurement_date_in_future', 'measurementDateFutureError'],
    [
      400,
      'measurement_date_before_box_creation',
      'measurementDateBeforeCreationError',
    ],
    [403, 'measurement_week_too_old', 'measurementWeekTooOldForbidden'],
    [
      403,
      'measurement_week_change_forbidden',
      'measurementWeekChangeForbidden',
    ],
  ] as const)(
    'displays translated error for %i %s',
    async (status, code, translationKey) => {
      const t = createTranslator('fr');
      layout = 'desktop';
      const onCreateMeasurement = vi.fn(async () => {
        throw new ApiError(status, 'Rejected', { detail: 'Rejected', code });
      });
      const { container } = await renderBoxPageView({
        box: emptyMeasurementBox(),
        zones: [],
        onCreateMeasurement,
      });
      const polyps = container.querySelector<HTMLInputElement>(
        '#measurement-polyps',
      ) as HTMLInputElement;
      const ephyrae = container.querySelector<HTMLInputElement>(
        '#measurement-ephyrae',
      ) as HTMLInputElement;
      fireEvent.change(polyps, { target: { value: '0' } });
      fireEvent.change(ephyrae, { target: { value: '0' } });
      const form = container.querySelector<HTMLFormElement>('form.fake-form');
      expect(form).not.toBeNull();
      fireEvent.submit(form as HTMLFormElement);
      await waitFor(() =>
        expect(screen.getByText(t(translationKey))).toBeTruthy(),
      );
    },
  );
});

describe('BoxPage saves after the session ended', () => {
  const t = createTranslator('fr');
  const refused = () => new ApiError(403, 'Forbidden', { detail: 'Forbidden' });
  const recovery = (expired: boolean) => ({
    isSessionExpired: vi.fn(async () => expired),
    signInAgain: vi.fn(),
  });
  const recordBox = () =>
    ({ ...makeBox(), can_create_measurement: true }) as BoxDetail;

  async function saveRecord(sessionRecovery: ReturnType<typeof recovery>) {
    layout = 'desktop';
    const view = await renderBoxPageView({
      box: recordBox(),
      onCreateMeasurement: vi.fn(async () => {
        throw refused();
      }),
      sessionRecovery,
    });
    const field = (id: string) =>
      view.container.querySelector<HTMLInputElement>(id) as HTMLInputElement;
    fireEvent.change(field('#measurement-polyps'), { target: { value: '12' } });
    fireEvent.change(field('#measurement-ephyrae'), { target: { value: '0' } });
    fireEvent.submit(
      view.container.querySelector('form.fake-form') as HTMLFormElement,
    );
    return { ...view, field };
  }

  it('says the session expired and keeps the typed record', async () => {
    const sessionRecovery = recovery(true);
    const { field } = await saveRecord(sessionRecovery);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(t('commonSessionExpiredTitle'));
    expect(alert.textContent).toContain(t('commonSessionExpiredUnsaved'));
    expect(screen.queryByText(t('measurementForbidden'))).toBeNull();
    expect(sessionRecovery.isSessionExpired).toHaveBeenCalledOnce();
    expect(field('#measurement-polyps').value).toBe('12');
    expect(field('#measurement-ephyrae').value).toBe('0');
    await userEvent.setup().click(
      within(alert).getByRole('button', {
        name: t('commonSessionExpiredAction'),
      }),
    );
    expect(sessionRecovery.signInAgain).toHaveBeenCalledOnce();
  });

  it.each(['en', 'ja'] as const)(
    'says the session expired in %s',
    async (language) => {
      const local = createTranslator(language);
      layout = 'desktop';
      const view = await renderBoxPageView({
        box: recordBox(),
        language,
        onCreateMeasurement: vi.fn(async () => {
          throw refused();
        }),
        sessionRecovery: recovery(true),
      });
      const field = (id: string) =>
        view.container.querySelector<HTMLInputElement>(id) as HTMLInputElement;
      fireEvent.change(field('#measurement-polyps'), {
        target: { value: '12' },
      });
      fireEvent.change(field('#measurement-ephyrae'), {
        target: { value: '0' },
      });
      fireEvent.submit(
        view.container.querySelector('form.fake-form') as HTMLFormElement,
      );
      const alert = await screen.findByRole('alert');
      expect(alert.textContent).toContain(local('commonSessionExpiredTitle'));
      expect(alert.textContent).toContain(local('commonSessionExpiredUnsaved'));
      expect(
        within(alert).getByRole('button', {
          name: local('commonSessionExpiredAction'),
        }),
      ).toBeTruthy();
      expect(local('commonSessionExpiredUnsaved')).not.toBe(
        t('commonSessionExpiredUnsaved'),
      );
    },
  );

  it('keeps the account refusal while the session is still open', async () => {
    await saveRecord(recovery(false));
    expect(await screen.findByText(t('measurementForbidden'))).toBeTruthy();
    expect(screen.queryByText(t('commonSessionExpiredTitle'))).toBeNull();
  });

  it('says the session expired in the move dialog', async () => {
    layout = 'tablet';
    const sessionRecovery = recovery(true);
    await renderBoxPageView({
      box: makeBox(),
      zones: [makeZone(), makeZone({ id: 5, name: 'Étagère Nord' })],
      onMoveBox: vi.fn(async () => {
        throw refused();
      }),
      sessionRecovery,
    });
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: t('moveAction') }));
    const dialog = await screen.findByRole('dialog', {
      name: t('moveDialogTitle'),
    });
    const note = within(dialog).getByRole<HTMLTextAreaElement>('textbox');
    await user.type(note, 'Demo');
    await user.click(
      within(dialog).getByRole('button', { name: t('moveAction') }),
    );
    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toContain(t('commonSessionExpiredTitle'));
    expect(alert.textContent).not.toContain(t('moveForbidden'));
    expect(note.value).toBe('Demo');
  });

  it('says the session expired in the subculture dialog', async () => {
    layout = 'tablet';
    const onCreateSubculture = vi.fn(async () => {
      throw refused();
    });
    await renderBoxPageView({
      box: makeBox(),
      zones: [makeZone(), makeZone({ id: 5, name: 'Étagère Nord' })],
      onCreateSubculture,
      sessionRecovery: recovery(true),
    });
    const user = userEvent.setup();
    await user.click(
      screen.getByRole('button', { name: t('subcultureAction') }),
    );
    const dialog = await screen.findByRole('dialog');
    const submit = within(dialog)
      .getAllByRole<HTMLButtonElement>('button')
      .find((button) => button.type === 'submit') as HTMLButtonElement;
    await user.click(submit);
    expect(onCreateSubculture).toHaveBeenCalledOnce();
    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toContain(t('commonSessionExpiredTitle'));
    expect(alert.textContent).not.toContain(t('subcultureForbidden'));
  });
});

describe('BoxPage note, tracking dates and details edit', () => {
  const adminProfile = () =>
    makeProfile({
      memberships: [
        {
          organization: { id: 1, name: 'Demo Lab', slug: 'demo-lab' },
          role: 'admin',
          role_label: 'Administrateur',
          is_responsable: false,
        },
      ],
    });

  function makeDetail(overrides: Partial<BoxDetail> = {}): BoxDetail {
    return {
      ...makeBox(),
      notes: '',
      deactivated_on: null,
      can_edit_details: true,
      can_edit_entered_on: true,
      first_measurement_on: '2026-11-07',
      ...overrides,
    } as BoxDetail;
  }

  function headerValue(
    header: Awaited<ReturnType<typeof renderBoxPage>>,
    label: string,
  ) {
    const field = header.getByText(label).parentElement as HTMLElement;
    return field.querySelector('dd')?.textContent;
  }

  async function openDetailsDialog(
    header: Awaited<ReturnType<typeof renderBoxPage>>,
  ) {
    const user = userEvent.setup();
    await user.click(
      header.getByRole('button', {
        name: layout === 'phone' ? /^Actions/ : /Plus d’actions/,
      }),
    );
    await user.click(
      screen.getByRole('menuitem', { name: 'Modifier les informations' }),
    );
    return screen.getByRole('dialog', { name: 'Modifier les informations' });
  }

  function fields(dialog: HTMLElement) {
    return {
      note: within(dialog).getByLabelText('Note') as HTMLTextAreaElement,
      date: within(dialog).getByLabelText('Début du suivi') as HTMLInputElement,
      save: within(dialog).getByRole('button', { name: 'Enregistrer' }),
    };
  }

  function descriptionOf(element: HTMLElement) {
    return (element.getAttribute('aria-describedby') ?? '')
      .split(' ')
      .filter(Boolean)
      .map((id) => document.getElementById(id)?.textContent ?? '')
      .join(' ');
  }

  afterEach(() => {
    layout = 'tablet';
    cleanup();
  });

  it('shows the recorded entry date as the tracking start', async () => {
    const header = await renderBoxPage({ box: makeDetail() });
    expect(headerValue(header, 'Début du suivi')).toBe('1 nov. 2026');
    expect(header.queryByText('Premier relevé')).toBeNull();
    expect(header.queryByText('Fin du suivi')).toBeNull();
  });

  it('falls back to the missing-date text without entry date or record', async () => {
    const header = await renderBoxPage({
      box: makeDetail({ entered_on: null, first_measurement_on: null }),
    });
    expect(headerValue(header, 'Début du suivi')).toBe('aucune date');
  });

  it('shows the deactivation date as the tracking end of an inactive box', async () => {
    const header = await renderBoxPage({
      box: makeDetail({ status: 'inactive', deactivated_on: '2026-12-03' }),
    });
    expect(headerValue(header, 'Fin du suivi')).toBe('3 déc. 2026');
  });

  it('keeps the missing-date text when the end date is unknown', async () => {
    const header = await renderBoxPage({
      box: makeDetail({ status: 'inactive', deactivated_on: null }),
    });
    expect(headerValue(header, 'Fin du suivi')).toBe('aucune date');
  });

  it.each(['desktop', 'tablet', 'phone'] as const)(
    'shows the note to a technician on %s, without an edit action',
    async (device) => {
      layout = device;
      const header = await renderBoxPage({
        box: makeDetail({
          notes: 'Demo note for the box.',
          can_edit_details: false,
          can_edit_entered_on: false,
        }),
      });
      expect(header.getByText('Demo note for the box.')).toBeDefined();
      const trigger = header.queryByRole('button', {
        name: device === 'phone' ? /^Actions/ : /Plus d’actions/,
      });
      if (trigger) {
        await userEvent.setup().click(trigger);
        expect(
          screen.queryByRole('menuitem', { name: 'Modifier les informations' }),
        ).toBeNull();
      }
    },
  );

  it('shows the note of a transferred box with no edit action and no end date', async () => {
    const header = await renderBoxPage({
      // A forged capability must not reveal the action on a transferred box.
      box: makeDetail({
        status: 'transferred',
        notes: 'Demo transferred note.',
        deactivated_on: '2026-12-03',
      }),
      profile: adminProfile(),
    });
    expect(header.getByText('Demo transferred note.')).toBeDefined();
    expect(header.queryByText('Fin du suivi')).toBeNull();
    expect(header.queryByRole('button', { name: /Plus d’actions/ })).toBeNull();
  });

  it.each(['desktop', 'tablet', 'phone'] as const)(
    'lets an admin open the details edit on %s',
    async (device) => {
      layout = device;
      const header = await renderBoxPage({
        box: makeDetail({ notes: 'Demo note.' }),
        profile: adminProfile(),
      });
      const dialog = await openDetailsDialog(header);
      const { note, date } = fields(dialog);
      expect(note.value).toBe('Demo note.');
      expect(date.value).toBe('2026-11-01');
      expect(document.activeElement).toBe(note);
    },
  );

  it('offers the edit on an inactive box', async () => {
    const header = await renderBoxPage({
      box: makeDetail({ status: 'inactive' }),
      profile: adminProfile(),
    });
    expect(await openDetailsDialog(header)).toBeDefined();
  });

  it('sends only the changed note with its expected value', async () => {
    const onUpdateBoxDetails = vi.fn(async () => {});
    const header = await renderBoxPage({
      box: makeDetail({ notes: 'Old demo note.' }),
      profile: adminProfile(),
      onUpdateBoxDetails,
    });
    const dialog = await openDetailsDialog(header);
    const { note, save } = fields(dialog);
    expect((save as HTMLButtonElement).disabled).toBe(true);
    const user = userEvent.setup();
    await user.clear(note);
    await user.type(note, 'New demo note.');
    await user.click(save);
    expect(onUpdateBoxDetails).toHaveBeenCalledWith(17, {
      notes: 'New demo note.',
      expected: { notes: 'Old demo note.' },
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('sends only the changed start date with its expected value', async () => {
    const onUpdateBoxDetails = vi.fn(async () => {});
    const header = await renderBoxPage({
      box: makeDetail(),
      profile: adminProfile(),
      onUpdateBoxDetails,
    });
    const dialog = await openDetailsDialog(header);
    const { date, save } = fields(dialog);
    fireEvent.change(date, { target: { value: '2026-10-28' } });
    await userEvent.setup().click(save);
    expect(onUpdateBoxDetails).toHaveBeenCalledWith(17, {
      entered_on: '2026-10-28',
      expected: { entered_on: '2026-11-01' },
    });
  });

  it('leaves an unknown start date empty with the first record as help', async () => {
    const onUpdateBoxDetails = vi.fn(async () => {});
    const header = await renderBoxPage({
      box: makeDetail({ entered_on: null }),
      profile: adminProfile(),
      onUpdateBoxDetails,
    });
    expect(headerValue(header, 'Début du suivi')).toBe('7 nov. 2026');
    const dialog = await openDetailsDialog(header);
    const { note, date, save } = fields(dialog);
    expect(date.value).toBe('');
    expect(descriptionOf(date)).toBe(
      'Date non renseignée. L’en-tête affiche le premier relevé, du 7 nov. 2026.',
    );
    // Editing only the note never writes the displayed first record date.
    await userEvent.setup().type(note, 'Demo');
    await userEvent.setup().click(save);
    expect(onUpdateBoxDetails).toHaveBeenCalledWith(17, {
      notes: 'Demo',
      expected: { notes: '' },
    });
  });

  it('sends a first start date with a null expected value', async () => {
    const onUpdateBoxDetails = vi.fn(async () => {});
    const header = await renderBoxPage({
      box: makeDetail({ entered_on: null, first_measurement_on: null }),
      profile: adminProfile(),
      onUpdateBoxDetails,
    });
    const dialog = await openDetailsDialog(header);
    const { date, save } = fields(dialog);
    expect(descriptionOf(date)).toBe(
      'Date non renseignée. Aucun relevé n’est enregistré pour cette boîte.',
    );
    fireEvent.change(date, { target: { value: '2026-10-28' } });
    await userEvent.setup().click(save);
    expect(onUpdateBoxDetails).toHaveBeenCalledWith(17, {
      entered_on: '2026-10-28',
      expected: { entered_on: null },
    });
  });

  it('refuses to clear a recorded start date without calling the API', async () => {
    const onUpdateBoxDetails = vi.fn(async () => {});
    const header = await renderBoxPage({
      box: makeDetail(),
      profile: adminProfile(),
      onUpdateBoxDetails,
    });
    const dialog = await openDetailsDialog(header);
    const { date, save } = fields(dialog);
    fireEvent.change(date, { target: { value: '' } });
    await userEvent.setup().click(save);
    expect(onUpdateBoxDetails).not.toHaveBeenCalled();
    expect(date.getAttribute('aria-invalid')).toBe('true');
    expect(descriptionOf(date)).toBe(
      'Une date enregistrée ne peut pas être effacée.',
    );
  });

  it('disables the start date of a transplanted box with the transplant date', async () => {
    const onUpdateBoxDetails = vi.fn(async () => {});
    const header = await renderBoxPage({
      box: makeDetail({ can_edit_entered_on: false, notes: 'Demo' }),
      profile: adminProfile(),
      onUpdateBoxDetails,
    });
    const dialog = await openDetailsDialog(header);
    const { note, date, save } = fields(dialog);
    expect(date.disabled).toBe(true);
    expect(descriptionOf(date)).toBe(
      'Fixé par le repiquage du 1 nov. 2026. Cette date n’est pas modifiable.',
    );
    await userEvent.setup().type(note, ' note');
    await userEvent.setup().click(save);
    expect(onUpdateBoxDetails).toHaveBeenCalledWith(17, {
      notes: 'Demo note',
      expected: { notes: 'Demo' },
    });
  });

  it.each([
    [
      'box_entered_on_in_future',
      {},
      'Le début du suivi ne peut pas être dans le futur.',
    ],
    [
      'box_entered_on_after_first_measurement',
      { first_measurement_on: '2026-11-07' },
      'Le début du suivi ne peut pas être après le premier relevé, du 7 nov. 2026.',
    ],
    [
      'box_entered_on_after_movement',
      { first_movement_on: '2026-11-05' },
      'Le début du suivi ne peut pas être après le premier déplacement, du 5 nov. 2026.',
    ],
    [
      'box_entered_on_after_historical_movement',
      { first_historical_movement_week_end: '2026-11-08' },
      'Le début du suivi ne peut pas être après la semaine d’un déplacement reconstitué, terminée le 8 nov. 2026.',
    ],
    [
      'box_entered_on_after_subculture',
      { first_subculture_on: '2026-11-04' },
      'Le début du suivi ne peut pas être après un repiquage depuis cette boîte, le 4 nov. 2026.',
    ],
    [
      'box_entered_on_set_by_transplant',
      { transplant_on: '2026-11-02' },
      'Fixé par le repiquage du 2 nov. 2026. Cette date n’est pas modifiable.',
    ],
  ] as const)(
    'shows the %s refusal next to the start date',
    async (code, blocking, message) => {
      const onUpdateBoxDetails = vi.fn(async () => {
        throw new ApiError(400, 'Bad Request', {
          code,
          entered_on: ['Refused.'],
          ...blocking,
        });
      });
      const header = await renderBoxPage({
        box: makeDetail(),
        profile: adminProfile(),
        onUpdateBoxDetails,
      });
      const dialog = await openDetailsDialog(header);
      const { date, save } = fields(dialog);
      fireEvent.change(date, { target: { value: '2026-11-20' } });
      await userEvent.setup().click(save);
      await waitFor(() => expect(descriptionOf(date)).toBe(message));
      expect(date.getAttribute('aria-invalid')).toBe('true');
      expect(date.value).toBe('2026-11-20');
      // Editing the field clears the refusal.
      fireEvent.change(date, { target: { value: '2026-10-20' } });
      expect(date.getAttribute('aria-invalid')).toBe('false');
    },
  );

  it.each([
    [
      new ApiError(403, 'Forbidden', {}),
      'Seul un administrateur peut modifier les informations de cette boîte. Merci de contacter un administrateur.',
    ],
    [
      new ApiError(409, 'Conflict', { code: 'box_transferred' }),
      'Cette boîte a été transférée : ses informations ne sont plus modifiables.',
    ],
    [new ApiError(404, 'Not Found', {}), 'Boîte introuvable'],
  ])('shows a box-level refusal in the dialog (%s)', async (error, message) => {
    const header = await renderBoxPage({
      box: makeDetail(),
      profile: adminProfile(),
      onUpdateBoxDetails: vi.fn(async () => {
        throw error;
      }),
    });
    const dialog = await openDetailsDialog(header);
    const { note, save } = fields(dialog);
    await userEvent.setup().type(note, 'Demo');
    await userEvent.setup().click(save);
    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      message,
    );
    expect(note.value).toBe('Demo');
  });

  it('keeps typed values on a conflict and shows the current ones', async () => {
    const onUpdateBoxDetails = vi
      .fn<ComponentProps<typeof BoxPage>['onUpdateBoxDetails']>()
      .mockRejectedValueOnce(
        new ApiError(409, 'Conflict', {
          code: 'box_details_changed',
          fields: ['notes'],
          current: {
            notes: 'Note saved by a colleague.',
            volume_liters: null,
            entered_on: '2026-10-30',
          },
        }),
      )
      .mockResolvedValueOnce(undefined);
    const onRefreshMeasurementState = vi.fn(async () => makeBoxDetail());
    const header = await renderBoxPage({
      box: makeDetail({ notes: 'Old demo note.' }),
      profile: adminProfile(),
      onUpdateBoxDetails,
      onRefreshMeasurementState,
    });
    const dialog = await openDetailsDialog(header);
    const { note, date, save } = fields(dialog);
    const user = userEvent.setup();
    await user.clear(note);
    await user.type(note, 'My demo note.');
    await user.click(save);
    expect(
      (await within(dialog).findByText(/modifiées entre-temps/)).textContent,
    ).toBe(
      'Ces informations ont été modifiées entre-temps. Vos saisies sont conservées : comparez-les aux valeurs actuelles avant d’enregistrer.',
    );
    expect(note.value).toBe('My demo note.');
    expect(descriptionOf(note)).toBe(
      'Valeur actuelle : Note saved by a colleague.',
    );
    // An untouched field follows the current value.
    expect(date.value).toBe('2026-10-30');
    expect(onRefreshMeasurementState).toHaveBeenCalledWith(17);
    await user.click(save);
    expect(onUpdateBoxDetails).toHaveBeenLastCalledWith(17, {
      notes: 'My demo note.',
      expected: { notes: 'Note saved by a colleague.' },
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('shows the saved note after the page receives the refreshed box', async () => {
    const view = await renderBoxPageView({
      box: makeDetail(),
      profile: adminProfile(),
    });
    expect(view.container.querySelector('.box-header-note')).toBeNull();
    view.refreshBox(makeDetail({ notes: 'Saved demo note.' }));
    expect(view.header.getByText('Saved demo note.')).toBeDefined();
  });
});

describe('BoxPage last comment', () => {
  const t = createTranslator('fr');
  const ja = createTranslator('ja');
  const camille = {
    first_name: 'Camille',
    last_name: 'Martin',
    email: 'camille.martin@example.test',
  };
  const corrector = {
    first_name: 'Dominique',
    last_name: 'Petit',
    email: 'dominique.petit@example.test',
  };
  const importer = {
    first_name: 'Import',
    last_name: 'Operator',
    email: 'importer@example.test',
  };

  function todayValue() {
    const today = new Date();
    today.setMinutes(today.getMinutes() - today.getTimezoneOffset());
    return today.toISOString().slice(0, 10);
  }

  function record(
    id: number,
    measuredOn: string,
    notes: string | null,
    overrides: Record<string, unknown> = {},
  ): BiologicalMeasurement {
    return {
      ...makeMeasurement(),
      id,
      measured_on: measuredOn,
      polyp_count: 7,
      ephyrae_count: 0,
      notes,
      origin: 'direct_entry',
      observer_status: 'known',
      user_identity: camille,
      original_observer_identity: camille,
      duplicate_of: null,
      ...overrides,
    } as BiologicalMeasurement;
  }

  // The history is ordered newest first, as the API and the optimistic
  // update in App deliver it; latest_measurement is its first record.
  function detailWith(history: BiologicalMeasurement[]): BoxDetail {
    return {
      ...makeBox(),
      latest_measurement: history[0] ?? null,
      biological_measurements: history,
      can_create_measurement: true,
    } as BoxDetail;
  }

  function commentRoot(container: HTMLElement) {
    const root = container.querySelector<HTMLElement>('.last-reading-comment');
    if (!root) throw new Error('the last comment block must render');
    expect(within(root).getByRole('heading', { level: 3 }).textContent).toBe(
      t('lastComment'),
    );
    return root;
  }

  function date(value: string) {
    return formatDisplayCalendarDate(value) as string;
  }

  // The visible prefix is hidden from assistive technology; the full comment
  // and its control remain in reading order.
  function spokenText(element: Element) {
    const copy = element.cloneNode(true) as Element;
    for (const hidden of copy.querySelectorAll('[aria-hidden="true"], button'))
      hidden.remove();
    return copy.textContent;
  }

  // The meta line names the author; the date follows only for a comment
  // from an older record than the one the card shows.
  function expectComment(
    container: HTMLElement,
    expected: { notes: string; meta: string },
  ) {
    const root = commentRoot(container);
    const paragraphs = root.querySelectorAll('p');
    expect(paragraphs).toHaveLength(2);
    const [text, meta] = paragraphs;
    expect(spokenText(text)).toBe(expected.notes);
    expect(meta.textContent).toBe(expected.meta);
    // Only the "Voir plus" control may be a button: no mark, no tooltip.
    for (const button of root.querySelectorAll('button'))
      expect(button.textContent).toContain(t('searchShowMore'));
    expect(root.querySelector('img')).toBeNull();
    expect(within(root).queryByText(t('noComment'))).toBeNull();
    expect(
      container
        .querySelector('.last-reading-layout')
        ?.classList.contains('is-without-comment'),
    ).toBe(false);
    return root;
  }

  function headingDate(container: HTMLElement) {
    return container.querySelector('.last-reading-heading > span')?.textContent;
  }

  function badgeOf(root: Element) {
    return root.querySelector('[aria-hidden="true"]:has(> img, > span)');
  }

  // No comment: the badge and the author's name, alone after the separator.
  function expectAuthorOnly(
    container: HTMLElement,
    name: string,
    initials: string,
  ) {
    const root = container.querySelector<HTMLElement>('.last-reading-comment');
    if (!root) throw new Error('the author block must render');
    expect(root.querySelector('h3')).toBeNull();
    const paragraphs = root.querySelectorAll('p');
    expect(paragraphs).toHaveLength(1);
    expect(paragraphs[0].textContent).toBe(name);
    expect(paragraphs[0].getAttribute('title')).toBe(name);
    expect(badgeOf(root)?.textContent).toBe(initials);
    expect(
      container
        .querySelector('.last-reading-layout')
        ?.classList.contains('is-without-comment'),
    ).toBe(false);
    return root;
  }

  function expectNothing(container: HTMLElement) {
    expect(container.querySelector('.last-reading-comment')).toBeNull();
    expect(
      container
        .querySelector('.last-reading-layout')
        ?.classList.contains('is-without-comment'),
    ).toBe(true);
    expect(within(container).queryByText(t('noComment'))).toBeNull();
  }

  // jsdom has no layout: the text reports these heights to the measurement.
  function mockTextHeights(scrollHeight: number, clientHeight: number) {
    const scroll = vi
      .spyOn(HTMLElement.prototype, 'scrollHeight', 'get')
      .mockImplementation(function (this: HTMLElement) {
        return this.textContent && this.textContent.length > clientHeight / 2
          ? scrollHeight
          : clientHeight;
      });
    const client = vi
      .spyOn(HTMLElement.prototype, 'clientHeight', 'get')
      .mockReturnValue(clientHeight);
    return () => {
      scroll.mockRestore();
      client.mockRestore();
    };
  }

  afterEach(() => {
    layout = 'tablet';
    cleanup();
  });

  it('names the author of the shown record comment, without its date', async () => {
    const { container } = await renderBoxPageView({
      box: detailWith([
        record(2, '2020-03-09', 'Latest demo comment.'),
        record(1, '2020-03-02', 'Older demo comment.'),
      ]),
    });
    expectComment(container, {
      notes: 'Latest demo comment.',
      meta: 'Camille MARTIN',
    });
  });

  it('adds its own date after the author of an older record comment', async () => {
    const { container } = await renderBoxPageView({
      box: detailWith([
        record(3, '2020-03-16', '  '),
        record(2, '2020-03-09', null),
        record(1, '2020-03-02', 'Older demo comment.'),
      ]),
    });
    expectComment(container, {
      notes: 'Older demo comment.',
      meta: `Camille MARTIN, ${date('2020-03-02')}`,
    });
  });

  it('tells two records of the same date apart by record, not by date', async () => {
    const { container } = await renderBoxPageView({
      box: detailWith([
        record(2, '2020-03-09', null),
        record(1, '2020-03-09', 'Same-day demo comment.'),
      ]),
    });
    expectComment(container, {
      notes: 'Same-day demo comment.',
      meta: `Camille MARTIN, ${date('2020-03-09')}`,
    });
  });

  it('keeps the original observer of a record corrected by someone else', async () => {
    const { container } = await renderBoxPageView({
      box: detailWith([
        record(1, '2020-03-02', 'Corrected demo comment.', {
          user_identity: corrector,
          original_observer_identity: camille,
        }),
      ]),
    });
    expectComment(container, {
      notes: 'Corrected demo comment.',
      meta: 'Camille MARTIN',
    });
    expect(container.textContent).not.toContain('Dominique PETIT');
  });

  it('names the known observer of an imported record, never the importer', async () => {
    const { container } = await renderBoxPageView({
      box: detailWith([
        record(1, '2020-03-02', 'Imported demo comment.', {
          origin: 'file_import',
          user_identity: importer,
          original_observer_identity: camille,
        }),
      ]),
    });
    expectComment(container, {
      notes: 'Imported demo comment.',
      meta: 'Camille MARTIN',
    });
    expect(container.textContent).not.toContain('Import OPERATOR');
  });

  it('shows no author without a known one, and the date alone for an older record', async () => {
    for (const overrides of [
      {
        origin: 'legacy_unclassified',
        observer_status: 'legacy_unestablished',
        user_identity: corrector,
        original_observer_identity: null,
      },
      {
        origin: 'file_import',
        observer_status: 'not_recorded',
        user_identity: importer,
        original_observer_identity: null,
      },
      { original_observer_identity: null },
      { original_observer_identity: undefined },
      {
        original_observer_identity: {
          first_name: '',
          last_name: '',
          email: '',
        },
      },
    ]) {
      const { container } = await renderBoxPageView({
        box: detailWith([record(1, '2020-03-02', 'Demo comment.', overrides)]),
      });
      expectComment(container, {
        notes: 'Demo comment.',
        meta: '',
      });
      expect(container.textContent).not.toMatch(/Dominique PETIT|Import/);
      cleanup();

      const older = await renderBoxPageView({
        box: detailWith([
          record(2, '2020-03-09', null),
          record(1, '2020-03-02', 'Demo comment.', overrides),
        ]),
      });
      expectComment(older.container, {
        notes: 'Demo comment.',
        meta: date('2020-03-02'),
      });
      cleanup();
    }
  });

  it('keeps a long author name whole for the ellipsis and its title', async () => {
    const longName = {
      first_name: 'Marie-Dominique-Alexandrine',
      last_name: 'De La Fontaine-Vasconcelos-Ribeiro',
      email: 'long.name@example.test',
    };
    const { container } = await renderBoxPageView({
      box: detailWith([
        record(1, '2020-03-02', 'Demo comment.', {
          original_observer_identity: longName,
        }),
      ]),
    });
    const fullName =
      'Marie-Dominique-Alexandrine DE LA FONTAINE-VASCONCELOS-RIBEIRO';
    const root = expectComment(container, {
      notes: 'Demo comment.',
      meta: fullName,
    });
    expect(within(root).getByTitle(fullName).textContent).toBe(fullName);
  });

  it('shows the record author alone when no record of the full history has a comment', async () => {
    const { container } = await renderBoxPageView({
      box: detailWith([
        record(2, '2020-03-09', ''),
        record(1, '2020-03-02', null),
      ]),
    });
    expectAuthorOnly(container, 'Camille MARTIN', 'CM');
  });

  it('shows nothing, not even the separator, without a comment or a known author', async () => {
    const { container } = await renderBoxPageView({
      box: detailWith([
        record(2, '2020-03-09', '', { observer_status: 'not_recorded' }),
        record(1, '2020-03-02', null),
      ]),
    });
    expectNothing(container);
    expect(headingDate(container)).toBe(date('2020-03-09'));
  });

  it('keeps the uncertain no-comment text when the history is not loaded', async () => {
    const { container } = await renderBoxPageView({
      box: {
        ...makeBox(),
        latest_measurement: record(1, '2020-03-02', null),
      },
    });
    const root = commentRoot(container);
    expect(root.querySelector('p')?.textContent).toBe(t('noComment'));
  });

  it('treats a comment equal to 0 as a real comment', async () => {
    const { container } = await renderBoxPageView({
      box: detailWith([record(1, '2020-03-02', '0')]),
    });
    expectComment(container, {
      notes: '0',
      meta: 'Camille MARTIN',
    });
  });

  it('keeps line breaks and shows markup as plain text', async () => {
    const notes = 'First demo line.\nSecond <b>demo</b> line.\nThird line.';
    const { container } = await renderBoxPageView({
      box: detailWith([record(1, '2020-03-02', notes)]),
    });
    const root = expectComment(container, {
      notes,
      meta: 'Camille MARTIN',
    });
    expect(root.querySelector('b')).toBeNull();
  });

  it('offers Voir plus only when the two lines cut the text', async () => {
    const view = await renderBoxPageView({
      box: detailWith([record(1, '2020-03-02', 'Short demo comment.')]),
    });
    const root = commentRoot(view.container);
    expect(
      within(root).queryByRole('button', { name: 'Voir plus' }),
    ).toBeNull();
    expect(root.querySelector('[data-clamped]')).toBeNull();
    expect(root.querySelector('p [aria-hidden="true"]')).toBeNull();
  });

  it('opens the full comment with its author and date, then returns focus', async () => {
    const restore = mockTextHeights(200, 40);
    try {
      const notes = `Long demo comment.\n${'Demo words keep going. '.repeat(30)}`;
      const { container } = await renderBoxPageView({
        box: detailWith([record(1, '2020-03-02', notes)]),
      });
      const root = expectComment(container, {
        notes: notes.trim(),
        meta: 'Camille MARTIN',
      });
      const text = root.querySelector('p') as HTMLElement;
      expect(text.hasAttribute('data-clamped')).toBe(true);
      const more = within(root).getByRole('button', { name: 'Voir plus' });
      expect(text.contains(more)).toBe(true);
      expect(text.querySelector('.sr-only')?.textContent).toBe(notes.trim());
      expect(more.getAttribute('aria-haspopup')).toBe('dialog');
      expect(more.getAttribute('aria-expanded')).toBe('false');

      fireEvent.click(more);
      const dialog = screen.getByRole('dialog', { name: t('lastComment') });
      expect(more.getAttribute('aria-expanded')).toBe('true');
      expectBubble(dialog, {
        name: 'Camille MARTIN',
        date: date('2020-03-02'),
        initials: 'CM',
        notes: notes.trim(),
      });
      // The long text scrolls inside the bubble and is a keyboard stop.
      expect(dialog.querySelectorAll('p')[0].getAttribute('tabindex')).toBe(
        '0',
      );

      fireEvent.keyDown(document, { key: 'Escape' });
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(document.activeElement).toBe(more);

      fireEvent.click(more);
      fireEvent.click(
        within(screen.getByRole('dialog')).getByRole('button', {
          name: t('close'),
        }),
      );
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(document.activeElement).toBe(more);
    } finally {
      restore();
    }
  });

  // The bubble header: badge, name, then the date under it; the label stays
  // the accessible name only. The text follows, whole, with its line breaks.
  function expectBubble(
    dialog: HTMLElement,
    expected: {
      name: string | null;
      date: string;
      initials: string | null;
      notes: string;
    },
  ) {
    expect(dialog.getAttribute('aria-label')).toBe(t('lastComment'));
    expect(within(dialog).queryByText(t('lastComment'))).toBeNull();
    const badge = dialog.querySelector(
      '[aria-hidden="true"]:has(> img, > span)',
    );
    expect(badge?.textContent ?? null).toBe(expected.initials);
    expect(dialog.querySelector('strong')?.textContent ?? null).toBe(
      expected.name,
    );
    expect(within(dialog).getByText(expected.date)).toBeDefined();
    const text = dialog.querySelector('p') as HTMLElement;
    expect(text.textContent).toBe(expected.notes);
    expect(dialog.querySelectorAll('p')).toHaveLength(1);
    expect(dialog.classList.contains('anchored-popover')).toBe(true);
  }

  async function openBubble(history: BiologicalMeasurement[]) {
    const view = await renderBoxPageView({ box: detailWith(history) });
    const more = within(
      view.container.querySelector('.last-reading-comment') as HTMLElement,
    ).getByRole('button', { name: 'Voir plus' });
    fireEvent.click(more);
    return screen.getByRole('dialog', { name: t('lastComment') });
  }

  it('shows the date alone, without a badge, for an unknown author', async () => {
    const restore = mockTextHeights(200, 40);
    try {
      const notes = `Unknown demo author.\n${'Demo words. '.repeat(30)}`;
      const dialog = await openBubble([
        record(1, '2020-03-02', notes, { observer_status: 'not_recorded' }),
      ]);
      expectBubble(dialog, {
        name: null,
        date: date('2020-03-02'),
        initials: null,
        notes: notes.trim(),
      });
    } finally {
      restore();
    }
  });

  it('names the older record author and date, with the allowed photo', async () => {
    const restore = mockTextHeights(200, 40);
    try {
      const notes = `Older demo comment.\n${'Demo words. '.repeat(30)}`;
      const dialog = await openBubble([
        record(2, '2020-03-09', null),
        record(1, '2020-03-02', notes, {
          original_observer_identity: {
            first_name: 'Alex',
            last_name: 'Durand',
            email: 'alex.durand@example.test',
          },
          original_observer_photo_url: '/api/profile/photo/demo/',
        }),
      ]);
      expect(dialog.querySelector('strong')?.textContent).toBe('Alex DURAND');
      expect(within(dialog).getByText(date('2020-03-02'))).toBeDefined();
      expect(dialog.querySelector('img')?.getAttribute('src')).toBe(
        '/api/profile/photo/demo/',
      );
      expect(dialog.querySelector('p')?.textContent).toBe(notes.trim());
    } finally {
      restore();
    }
  });

  it('reaches the scrolling text with the keyboard and keeps the header in place', async () => {
    const restore = mockTextHeights(400, 40);
    try {
      const user = userEvent.setup();
      const notes = `${'Very long demo comment. '.repeat(80)}`.trim();
      const dialog = await openBubble([record(1, '2020-03-02', notes)]);
      await waitFor(() => expect(document.activeElement).toBe(dialog));
      await user.tab();
      expect(document.activeElement).toBe(
        within(dialog).getByRole('button', { name: t('close') }),
      );
      await user.tab();
      expect(document.activeElement).toBe(dialog.querySelector('p'));
      // The close button sits in the header, outside the scrolling text.
      expect(
        dialog
          .querySelector('p')
          ?.contains(within(dialog).getByRole('button', { name: t('close') })),
      ).toBe(false);
    } finally {
      restore();
    }
  });

  it.each([
    ['a very long word', `Demo${'Polypbase'.repeat(40)}`],
    ['a URL', `https://example.test/${'culture-observation-'.repeat(20)}`],
    ['Japanese text', 'ポリプの観察記録です。'.repeat(30)],
    ['explicit line breaks', 'First line.\nSecond line.\nThird line.'],
  ])(
    'clamps %s while keeping the full comment available',
    async (_label, notes) => {
      const restore = mockTextHeights(120, 40);
      try {
        const { container } = await renderBoxPageView({
          box: detailWith([record(1, '2020-03-02', notes)]),
        });
        const root = expectComment(container, {
          notes,
          meta: 'Camille MARTIN',
        });
        const text = root.querySelector('p') as HTMLElement;
        expect(text.hasAttribute('data-clamped')).toBe(true);
        expect(
          within(root).getByRole('button', { name: 'Voir plus' }),
        ).toBeDefined();

        fireEvent.click(
          within(root).getByRole('button', { name: 'Voir plus' }),
        );
        expect(screen.getByRole('dialog').querySelector('p')?.textContent).toBe(
          notes,
        );
      } finally {
        restore();
      }
    },
  );

  // Two lines hold `budget` graphemes, control included: the measure fits any
  // content up to that many user-perceived characters.
  function mockGraphemeBudget(budget: number) {
    const segmenter = new Intl.Segmenter(undefined, {
      granularity: 'grapheme',
    });
    const count = (value: string) =>
      Array.from(segmenter.segment(value)).length;
    const scroll = vi
      .spyOn(HTMLElement.prototype, 'scrollHeight', 'get')
      .mockImplementation(function (this: HTMLElement) {
        return count(this.textContent ?? '') > budget ? 80 : 40;
      });
    const client = vi
      .spyOn(HTMLElement.prototype, 'clientHeight', 'get')
      .mockReturnValue(40);
    return () => {
      scroll.mockRestore();
      client.mockRestore();
    };
  }

  const control = '… Voir plus';
  const budget = 80;
  const room = budget - Array.from(control).length;
  const family = '👨‍👩‍👧';
  it.each([
    [
      'a short word then a long URL',
      `Voir https://example.test/${'culture-observation-'.repeat(10)}`,
      (notes: string) => Array.from(notes).slice(0, room).join(''),
    ],
    [
      'a sentence then a long word crossing line 2',
      `Counted under the lamp today. Demo${'Polypbase'.repeat(20)}`,
      (notes: string) => notes.slice(0, room),
    ],
    [
      'Japanese with one early space',
      `観察 ${'ポリプの観察記録です。'.repeat(10)}`,
      (notes: string) => Array.from(notes).slice(0, room).join(''),
    ],
    [
      'an emoji at the cut',
      `${'あ'.repeat(room - 1)}${family}${'い'.repeat(30)}`,
      () => `${'あ'.repeat(room - 1)}${family}`,
    ],
    [
      'a normal sentence',
      'Polyps counted under the lamp. '.repeat(8),
      // Graphemes 0-68 end inside "counted": the cut goes back to its space.
      (notes: string) => notes.slice(0, notes.lastIndexOf(' ', room)).trimEnd(),
    ],
  ])(
    'fills the second line when it clamps %s',
    async (_label, notes, expected) => {
      const restore = mockGraphemeBudget(budget);
      const consoleError = vi.spyOn(console, 'error');
      try {
        const { container } = await renderBoxPageView({
          box: detailWith([record(1, '2020-03-02', notes)]),
        });
        const root = expectComment(container, {
          notes: notes.trim(),
          meta: 'Camille MARTIN',
        });
        const text = root.querySelector('p') as HTMLElement;
        expect(text.hasAttribute('data-clamped')).toBe(true);
        const visible = text.querySelector(
          ':scope > [aria-hidden="true"]',
        ) as HTMLElement;
        expect(visible.textContent).toBe(expected(notes));
        // The visible prefix never ends on half an emoji or a lone surrogate.
        expect(visible.textContent).not.toMatch(/[\uD800-\uDBFF]$|‍$/u);

        // The paragraph holds phrasing content only; the dialog is portaled.
        expect(text.querySelector('div, p, section, dialog')).toBeNull();
        fireEvent.click(
          within(root).getByRole('button', { name: 'Voir plus' }),
        );
        const dialog = screen.getByRole('dialog', { name: t('lastComment') });
        expect(text.contains(dialog)).toBe(false);
        expect(dialog.parentElement).toBe(document.body);
        expect(consoleError).not.toHaveBeenCalled();
      } finally {
        consoleError.mockRestore();
        restore();
      }
    },
  );

  it('measures again when the card is resized', async () => {
    // Only the comment text's observer is replayed; the chart has its own.
    const callbacks: ResizeObserverCallback[] = [];
    const original = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe(target: Element) {
        if (target.closest('.last-reading-comment'))
          callbacks.push(this.callback);
      }
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    try {
      const { container } = await renderBoxPageView({
        box: detailWith([record(1, '2020-03-02', 'Demo comment that wraps.')]),
      });
      const root = commentRoot(container);
      expect(
        within(root).queryByRole('button', { name: 'Voir plus' }),
      ).toBeNull();

      const restore = mockTextHeights(80, 40);
      act(() => {
        for (const callback of callbacks) callback([], {} as ResizeObserver);
      });
      expect(
        within(root).getByRole('button', { name: 'Voir plus' }),
      ).toBeDefined();
      restore();

      act(() => {
        for (const callback of callbacks) callback([], {} as ResizeObserver);
      });
      expect(
        within(root).queryByRole('button', { name: 'Voir plus' }),
      ).toBeNull();
    } finally {
      globalThis.ResizeObserver = original;
    }
  });

  it('joins the author and the date of an older record in Japanese', () => {
    const notes =
      'ポリプは壁面全体にしっかり付着しています。\n来週も観察します。';
    const { container } = render(
      <ReadingComment
        className="last-reading-comment"
        comment={{
          notes,
          isCurrent: false,
          date: '2026年11月16日',
          author: { name: 'Camille MARTIN', initials: 'CM', photoUrl: null },
        }}
        t={ja}
      />,
    );
    const root = container.firstElementChild as HTMLElement;
    const [text, meta] = root.querySelectorAll('p');
    expect(spokenText(text)).toBe(notes);
    expect(meta.textContent).toBe('Camille MARTIN、2026年11月16日');
    expect(root.querySelector('button')).toBeNull();
  });

  it('applies the same rules in the weekly summary', async () => {
    const today = todayValue();
    const older = record(1, '2020-03-02', 'Older demo comment.');
    const view = await renderBoxPageView({
      box: detailWith([record(2, today, 'Weekly demo comment.'), older]),
    });
    expect(
      view.container.querySelector('.last-reading-card.measurement-summary'),
    ).not.toBeNull();
    expectComment(view.container, {
      notes: 'Weekly demo comment.',
      meta: 'Camille MARTIN',
    });

    view.refreshBox(detailWith([record(2, today, null), older]));
    expectComment(view.container, {
      notes: 'Older demo comment.',
      meta: `Camille MARTIN, ${date('2020-03-02')}`,
    });

    view.refreshBox(detailWith([record(2, today, null)]));
    expectAuthorOnly(view.container, 'Camille MARTIN', 'CM');
  });

  // Calendar days around the page's current week.
  function weekDay(weeksBack: number, isoWeekday: number) {
    const day = new Date(`${todayValue()}T00:00:00Z`);
    const weekday = day.getUTCDay() || 7;
    day.setUTCDate(day.getUTCDate() - weekday + isoWeekday - 7 * weeksBack);
    return day.toISOString().slice(0, 10);
  }

  function card(container: HTMLElement) {
    return container.querySelector('.last-reading-card') as HTMLElement;
  }

  function isHighlighted(container: HTMLElement) {
    const highlighted = card(container).classList.contains('is-recent-comment');
    const note = within(card(container)).queryByText(
      t('boxLastReadingPreviousComment'),
    );
    expect(Boolean(note)).toBe(highlighted);
    if (note) expect(note.classList.contains('sr-only')).toBe(true);
    return highlighted;
  }

  const alex = {
    first_name: 'Alex',
    last_name: 'Durand',
    email: 'alex.durand@example.test',
  };

  it.each([
    ['Monday', 1],
    ['Sunday', 7],
  ])(
    'highlights a comment of the week just before, on its %s, until the week is recorded',
    async (_day, isoWeekday) => {
      const previous = record(1, weekDay(1, isoWeekday), 'Previous demo note.');
      const view = await renderBoxPageView({ box: detailWith([previous]) });
      expect(isHighlighted(view.container)).toBe(true);
      expectComment(view.container, {
        notes: 'Previous demo note.',
        meta: 'Camille MARTIN',
      });

      // Right after saving the record of the week, the card is unchanged.
      view.refreshBox(detailWith([record(2, todayValue(), null), previous]));
      expect(isHighlighted(view.container)).toBe(false);
      expect(
        card(view.container).classList.contains('measurement-summary'),
      ).toBe(true);
    },
  );

  it.each([
    [
      'an older comment after a skipped week',
      () => [record(1, weekDay(2, 3), 'Older demo note.')],
    ],
    [
      'a previous record without comment above an older comment',
      () => [
        record(2, weekDay(1, 3), null),
        record(1, weekDay(3, 3), 'Older demo note.'),
      ],
    ],
    ['no comment at all', () => [record(1, weekDay(1, 3), null)]],
    [
      'the record of the week already saved',
      () => [
        record(2, todayValue(), 'Weekly demo note.'),
        record(1, weekDay(1, 3), 'Previous demo note.'),
      ],
    ],
  ])('keeps the card unchanged for %s', async (_case, history) => {
    const { container } = await renderBoxPageView({
      box: detailWith(history()),
    });
    expect(isHighlighted(container)).toBe(false);
  });

  it('keeps the card unchanged while the history is not loaded', async () => {
    const { container } = await renderBoxPageView({
      box: {
        ...makeBox(),
        latest_measurement: record(1, weekDay(1, 3), 'Previous demo note.'),
      },
    });
    expect(isHighlighted(container)).toBe(false);
  });

  it('follows the calendar date of the page, not UTC, outside Europe/Paris', async () => {
    vi.stubEnv('TZ', 'Pacific/Auckland');
    vi.useFakeTimers({ toFake: ['Date'] });
    // Sunday 27 December 2026 in UTC and Paris, already Monday 28 in
    // Auckland: the 27th is the week just before, the 20th two weeks back.
    vi.setSystemTime(new Date('2026-12-27T13:30:00Z'));
    try {
      const previousWeek = await renderBoxPageView({
        box: detailWith([record(1, '2026-12-27', 'Sunday demo note.')]),
      });
      expect(isHighlighted(previousWeek.container)).toBe(true);
      cleanup();
      const twoWeeksBack = await renderBoxPageView({
        box: detailWith([record(1, '2026-12-20', 'Older demo note.')]),
      });
      expect(isHighlighted(twoWeeksBack.container)).toBe(false);
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });

  it('puts the badge before the shown record comment and names its author once', async () => {
    const { container } = await renderBoxPageView({
      box: detailWith([record(1, '2020-03-02', 'Demo note.')]),
    });
    const root = expectComment(container, {
      notes: 'Demo note.',
      meta: 'Camille MARTIN',
    });
    expect(badgeOf(root)?.textContent).toBe('CM');
    expect(headingDate(container)).toBe(date('2020-03-02'));
    expect(within(card(container)).getAllByText('Camille MARTIN')).toHaveLength(
      1,
    );
  });

  it.each([
    ['the same person', camille, 'Camille MARTIN', 'CM'],
    ['two different people', alex, 'Alex DURAND', 'AD'],
  ])(
    'names the shown record author after its date for an older comment by %s',
    async (_case, commentAuthor, commentName, initials) => {
      const { container } = await renderBoxPageView({
        box: detailWith([
          record(2, '2020-03-09', null),
          record(1, '2020-03-02', 'Older demo note.', {
            original_observer_identity: commentAuthor,
          }),
        ]),
      });
      const root = expectComment(container, {
        notes: 'Older demo note.',
        meta: `${commentName}, ${date('2020-03-02')}`,
      });
      expect(badgeOf(root)?.textContent).toBe(initials);
      expect(headingDate(container)).toBe(
        `${date('2020-03-09')}, Camille MARTIN`,
      );
      expect(
        container.querySelector('.last-reading-author')?.getAttribute('title'),
      ).toBe('Camille MARTIN');
    },
  );

  it('shows the author alone without a comment, also when another person wrote nothing', async () => {
    const { container } = await renderBoxPageView({
      box: detailWith([
        record(2, '2020-03-09', null, { original_observer_identity: alex }),
        record(1, '2020-03-02', null),
      ]),
    });
    expectAuthorOnly(container, 'Alex DURAND', 'AD');
    expect(headingDate(container)).toBe(date('2020-03-09'));
  });

  it('shows no badge for a comment without a known author', async () => {
    const { container } = await renderBoxPageView({
      box: detailWith([
        record(1, '2020-03-02', 'Demo note.', {
          observer_status: 'not_recorded',
        }),
      ]),
    });
    const root = expectComment(container, { notes: 'Demo note.', meta: '' });
    expect(badgeOf(root)).toBeNull();
  });

  it('names the author after the date while the history is not loaded', async () => {
    const { container } = await renderBoxPageView({
      box: {
        ...makeBox(),
        latest_measurement: record(1, '2020-03-02', null),
      },
    });
    expect(headingDate(container)).toBe(
      `${date('2020-03-02')}, Camille MARTIN`,
    );
    expect(
      within(commentRoot(container)).getByText(t('noComment')),
    ).toBeDefined();
  });

  it('shows the allowed photo and falls back to the initials when it fails', async () => {
    const { container } = await renderBoxPageView({
      box: detailWith([
        record(1, '2020-03-02', null, {
          original_observer_photo_url: '/api/profile/photo/demo/',
        }),
      ]),
    });
    const root = container.querySelector(
      '.last-reading-comment',
    ) as HTMLElement;
    const image = root.querySelector('img') as HTMLImageElement;
    expect(image.getAttribute('src')).toBe('/api/profile/photo/demo/');
    expect(image.getAttribute('alt')).toBe('');
    expect(badgeOf(root)?.getAttribute('aria-hidden')).toBe('true');
    fireEvent.error(image);
    expect(root.querySelector('img')).toBeNull();
    expect(badgeOf(root)?.textContent).toBe('CM');
    expect(root.querySelector('p')?.textContent).toBe('Camille MARTIN');
  });

  it.each([
    ['edit_window_expired', 'weeklyMeasurementWindowExpired'],
    ['read_only', 'weeklyMeasurementReadOnly'],
  ] as const)(
    'shows the %s message instead of the edit action, with or without a comment',
    async (restriction, message) => {
      for (const notes of ['Weekly demo comment.', null]) {
        const { container } = await renderBoxPageView({
          box: detailWith([
            record(2, todayValue(), notes, {
              can_edit: false,
              edit_restriction: restriction,
            }),
          ]),
        });
        const card = container.querySelector(
          '.last-reading-card',
        ) as HTMLElement;
        expect(card.querySelector('.measurement-lock-note')?.textContent).toBe(
          t(message),
        );
        expect(
          within(card).queryByRole('button', {
            name: t('modifyWeeklyMeasurement'),
          }),
        ).toBeNull();
        cleanup();
      }
    },
  );

  it('colors recorded counts, zero included, and keeps a missing count neutral', async () => {
    const view = await renderBoxPageView({
      box: detailWith([record(1, '2020-03-02', null)]),
    });
    const polyps = view.container.querySelector(
      '.last-reading-count.is-polyps',
    );
    const ephyrae = view.container.querySelector(
      '.last-reading-count.is-ephyrae',
    );
    expect(polyps?.querySelector('strong')?.textContent).toBe('7');
    expect(ephyrae?.querySelector('strong')?.textContent).toBe('0');
    expect(polyps?.textContent).toBe('7 polypes');
    expect(ephyrae?.textContent).toBe('0 éphyrules');
    expect(polyps?.classList.contains('is-missing')).toBe(false);
    expect(ephyrae?.classList.contains('is-missing')).toBe(false);

    // One record with a zero and a missing count.
    view.refreshBox(
      detailWith([
        record(1, '2020-03-02', null, {
          polyp_count: 0,
          ephyrae_count: null,
        }),
      ]),
    );
    expect(polyps?.textContent).toBe('0 polypes');
    expect(polyps?.classList.contains('is-missing')).toBe(false);
    expect(ephyrae?.textContent).toBe('- éphyrules');
    expect(ephyrae?.classList.contains('is-missing')).toBe(true);

    view.refreshBox(detailWith([]));
    for (const count of view.container.querySelectorAll(
      '.last-reading-count',
    )) {
      expect(count.querySelector('strong')?.textContent).toBe('-');
      expect(count.classList.contains('is-missing')).toBe(true);
    }
    expectNothing(view.container);
  });

  it.each([
    ['fr', [1, 1], ['1 polype', '1 éphyrule']],
    ['en', [1, 2], ['1 polyp', '2 ephyrae']],
    ['ja', [1, 0], ['ポリプ1個', 'エフィラ0個']],
    ['fr', [12345, 99999], ['12345 polypes', '99999 éphyrules']],
  ] as const)(
    'reads %s counts %j as whole phrases',
    async (language, [polypCount, ephyraeCount], expected) => {
      const { container } = await renderBoxPageView({
        language,
        box: detailWith([
          record(1, '2020-03-02', null, {
            polyp_count: polypCount,
            ephyrae_count: ephyraeCount,
          }),
        ]),
      });
      const counts = [...container.querySelectorAll('.last-reading-count')].map(
        (count) => count.textContent,
      );
      expect(counts).toEqual(expected);
      // The number stays whole in its own element for its data color.
      expect(
        container.querySelector('.last-reading-count.is-polyps strong')
          ?.textContent,
      ).toBe(String(polypCount));
    },
  );

  it('updates the block at once when a comment is saved, corrected or cleared', async () => {
    const older = record(1, '2020-03-02', 'Older demo comment.');
    const olderMeta = `Camille MARTIN, ${date('2020-03-02')}`;
    const view = await renderBoxPageView({
      box: detailWith([record(2, '2020-03-09', null), older]),
    });
    expectComment(view.container, {
      notes: 'Older demo comment.',
      meta: olderMeta,
    });

    view.refreshBox(
      detailWith([record(2, '2020-03-09', 'Saved demo comment.'), older]),
    );
    expectComment(view.container, {
      notes: 'Saved demo comment.',
      meta: 'Camille MARTIN',
    });

    view.refreshBox(
      detailWith([record(2, '2020-03-09', 'Corrected demo comment.'), older]),
    );
    expectComment(view.container, {
      notes: 'Corrected demo comment.',
      meta: 'Camille MARTIN',
    });

    view.refreshBox(detailWith([record(2, '2020-03-09', ''), older]));
    expectComment(view.container, {
      notes: 'Older demo comment.',
      meta: olderMeta,
    });
  });

  it('renders the same comment block on every device', async () => {
    for (const device of ['desktop', 'tablet', 'phone'] as const) {
      layout = device;
      const { container } = await renderBoxPageView({
        box: detailWith([record(1, '2020-03-02', 'Demo comment.')]),
      });
      expect(
        container
          .querySelector('.last-reading-card')
          ?.getAttribute('data-layout'),
      ).toBe(device === 'tablet' ? null : device);
      expectComment(container, {
        notes: 'Demo comment.',
        meta: 'Camille MARTIN',
      });
      cleanup();
    }
  });

  it('labels the edit action briefly on desktop and keeps the pencil elsewhere', async () => {
    for (const device of ['desktop', 'tablet', 'phone'] as const) {
      layout = device;
      const { container } = await renderBoxPageView({
        box: detailWith([record(1, todayValue(), 'Weekly demo comment.')]),
      });
      const card = container.querySelector('.last-reading-card') as HTMLElement;
      const edit = within(card).getByRole('button', {
        name: t('modifyWeeklyMeasurement'),
      });
      // The full name stays the accessible name; desktop shows a short
      // label contained in it, the other devices the pencil alone.
      expect(edit.getAttribute('aria-label')).toBe(
        t('modifyWeeklyMeasurement'),
      );
      if (device === 'desktop') {
        expect(edit.classList.contains('secondary-button')).toBe(true);
        expect(edit.textContent).toBe('Modifier');
        expect(t('modifyWeeklyMeasurement')).toContain(edit.textContent);
      } else {
        expect(edit.classList.contains('icon-button')).toBe(true);
        expect(edit.textContent).toBe('');
      }
      cleanup();
    }
  });
});

describe('BoxPage inactive status repairs', () => {
  const t = createTranslator('fr');
  const admin = makeProfile({
    memberships: [
      {
        organization,
        role: 'admin',
        role_label: 'Administrateur',
        is_responsable: false,
      },
    ],
  });
  const repairEvent = {
    audit_id: 51,
    transition: 'active->inactive',
    date: '2026-04-10',
    operations: ['cancel_deactivation' as const],
  };
  const deactivation: HistoryEvent = {
    id: 'lifecycle:51',
    kind: 'deactivation',
    temporal_precision: 'exact',
    occurred_at: '2026-04-10T08:00:00Z',
    iso_year: null,
    iso_week: null,
    from_thermal_zone: { id: 2, name: 'Armoire 4' },
    to_thermal_zone: null,
    actor: null,
    provenance: 'lifecycle_audit',
    evidence: { audit_id: 51 },
    reconciliation_status: 'recorded',
    recorded_movement_id: null,
    can_correct: false,
    notes: '',
  };
  const inactiveBox = () =>
    ({
      ...makeBoxDetail(),
      status: 'inactive',
      thermal_zone: null,
      movements: [],
      locations: [],
    }) as unknown as BoxItem;

  function spyHooks() {
    const history = vi.spyOn(boxHistory, 'useBoxHistory').mockReturnValue({
      events: [deactivation],
      loading: false,
      failed: false,
      retry: vi.fn(),
    });
    const repairs = vi
      .spyOn(inactiveStatusRepairs, 'useInactiveStatusRepairs')
      .mockImplementation((_boxId, enabled) => ({
        events: enabled ? [repairEvent] : [],
        loading: false,
        failed: false,
      }));
    // Keep the dialog's preview read pending: these tests cover gating only.
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(() => new Promise(() => {}));
    return () => {
      history.mockRestore();
      repairs.mockRestore();
      fetchSpy.mockRestore();
    };
  }

  const enabledCalls = (spy: unknown) =>
    (spy as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[1]);

  it('loads repairs only for an Admin on desktop with Details open', async () => {
    layout = 'desktop';
    const restore = spyHooks();
    try {
      const view = await renderBoxPageView({
        box: inactiveBox(),
        profile: admin,
        onRepairInactiveStatus: vi.fn(),
      });
      const hook = inactiveStatusRepairs.useInactiveStatusRepairs;
      expect(enabledCalls(hook)).not.toContain(true);
      await userEvent.click(
        await screen.findByRole('tab', { name: t('analysisTabDetails') }),
      );
      expect(enabledCalls(hook).slice(-1)[0]).toBe(true);
      const row = screen.getByRole('row', { name: /Désactivation/ });
      await userEvent.click(
        within(row).getByRole('button', { name: t('boxHeaderMoreActions') }),
      );
      await userEvent.click(
        screen.getByRole('menuitem', { name: t('boxLifecycleRepairAction') }),
      );
      expect(
        screen.getByRole('dialog', {
          name: t('boxLifecycleRepairInactiveTitle'),
        }),
      ).toBeTruthy();

      // A role change closes the dialog and stops the reads.
      view.changeProfile(makeProfile());
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(enabledCalls(hook).slice(-1)[0]).toBe(false);
      expect(
        screen.queryByRole('button', { name: t('boxHeaderMoreActions') }),
      ).toBeNull();
    } finally {
      restore();
      layout = 'tablet';
    }
  });

  it('closes the dialog when another box opens', async () => {
    layout = 'desktop';
    const restore = spyHooks();
    try {
      const view = await renderBoxPageView({
        box: inactiveBox(),
        profile: admin,
        onRepairInactiveStatus: vi.fn(),
      });
      await userEvent.click(
        await screen.findByRole('tab', { name: t('analysisTabDetails') }),
      );
      await userEvent.click(
        within(screen.getByRole('row', { name: /Désactivation/ })).getByRole(
          'button',
          { name: t('boxHeaderMoreActions') },
        ),
      );
      await userEvent.click(
        screen.getByRole('menuitem', { name: t('boxLifecycleRepairAction') }),
      );
      expect(screen.getByRole('dialog')).toBeTruthy();
      view.refreshBox({
        ...inactiveBox(),
        id: 18,
        global_code: 'ATL-AAU-1.002',
      } as BoxItem);
      expect(screen.queryByRole('dialog')).toBeNull();
    } finally {
      restore();
      layout = 'tablet';
    }
  });

  it.each([
    ['a technician on desktop', 'desktop' as const, makeProfile()],
    ['an Admin on tablet', 'tablet' as const, admin],
  ])('never loads repairs for %s', async (_label, device, profile) => {
    layout = device;
    const restore = spyHooks();
    try {
      await renderBoxPageView({
        box: inactiveBox(),
        profile,
        onRepairInactiveStatus: vi.fn(),
      });
      await userEvent.click(
        await screen.findByRole('tab', { name: t('analysisTabDetails') }),
      );
      expect(
        enabledCalls(inactiveStatusRepairs.useInactiveStatusRepairs),
      ).not.toContain(true);
      expect(
        screen.queryByRole('menuitem', {
          name: t('boxLifecycleRepairAction'),
        }),
      ).toBeNull();
    } finally {
      restore();
      layout = 'tablet';
    }
  });
});

describe('BoxPage movement removal', () => {
  const t = createTranslator('fr');
  const admin = makeProfile({
    memberships: [
      {
        organization,
        role: 'admin',
        role_label: 'Administrateur',
        is_responsable: false,
      },
    ],
  });
  const event = (
    id: number,
    kind: HistoryEvent['kind'],
    occurred_at: string,
  ): HistoryEvent => ({
    id: `movement:${id}`,
    kind,
    temporal_precision: 'exact',
    occurred_at,
    iso_year: 2026,
    iso_week: 10,
    from_thermal_zone:
      kind === 'initial_location' ? null : { id: 3, name: 'Étuve B' },
    to_thermal_zone: { id: 2, name: 'Armoire 4' },
    actor: null,
    provenance: 'box_movement',
    evidence: {},
    reconciliation_status: 'recorded',
    recorded_movement_id: id,
    can_correct: true,
    notes: '',
  });
  const movedBox = () =>
    ({
      ...makeBoxDetail(),
      movements: [
        {
          id: 30,
          kind: 'ordinary',
          revision: 0,
          has_origin_link: true,
          has_destination_link: true,
          from_thermal_zone: { id: 3, name: 'Étuve B' },
          to_thermal_zone: { id: 2, name: 'Armoire 4' },
          moved_at: '2026-03-02T23:30:00Z',
          notes: '',
          user: null,
          user_identity: null,
        },
      ],
      locations: [],
    }) as unknown as BoxItem;

  function spyHistory() {
    const history = vi.spyOn(boxHistory, 'useBoxHistory').mockReturnValue({
      events: [
        event(30, 'ordinary', '2026-03-02T23:30:00Z'),
        event(29, 'initial_location', '2026-01-05T09:00:00Z'),
      ],
      loading: false,
      failed: false,
      retry: vi.fn(),
    });
    // Keep the dialog's preview read pending: these tests cover gating only.
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(() => new Promise(() => {}));
    return () => {
      history.mockRestore();
      fetchSpy.mockRestore();
    };
  }

  async function openMenu(row: RegExp) {
    await userEvent.click(
      await screen.findByRole('tab', { name: t('analysisTabDetails') }),
    );
    const trigger = within(screen.getByRole('row', { name: row })).queryByRole(
      'button',
      { name: t('boxHeaderMoreActions') },
    );
    if (trigger) await userEvent.click(trigger);
    return trigger;
  }

  it('offers an Admin on desktop to remove an ordinary movement', async () => {
    layout = 'desktop';
    const restore = spyHistory();
    try {
      await renderBoxPageView({
        box: movedBox(),
        profile: admin,
        onRemoveMovement: vi.fn(),
      });
      await openMenu(/Étuve B → Armoire 4/);
      await userEvent.click(
        screen.getByRole('menuitem', { name: t('movementRemovalAction') }),
      );
      expect(
        screen.getByRole('dialog', { name: t('movementRemovalTitle') }),
      ).toBeTruthy();
    } finally {
      restore();
      layout = 'tablet';
    }
  });

  it('never offers to remove an initial location', async () => {
    layout = 'desktop';
    const restore = spyHistory();
    try {
      await renderBoxPageView({
        box: movedBox(),
        profile: admin,
        onRemoveMovement: vi.fn(),
      });
      await openMenu(/Placé|Placée|Armoire 4$/);
      expect(
        screen.queryByRole('menuitem', { name: t('movementRemovalAction') }),
      ).toBeNull();
    } finally {
      restore();
      layout = 'tablet';
    }
  });

  it('retries the same request after an unknown result, for that box only', async () => {
    layout = 'desktop';
    window.localStorage.setItem('polypbase.activeOrganizationId', '1');
    const history = vi.spyOn(boxHistory, 'useBoxHistory').mockReturnValue({
      events: [
        event(30, 'ordinary', '2026-03-02T23:30:00Z'),
        event(29, 'initial_location', '2026-01-05T09:00:00Z'),
      ],
      loading: false,
      failed: false,
      retry: vi.fn(),
    });
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input) => {
        const boxId = Number(/boxes\/(\d+)\//.exec(String(input))?.[1]);
        const zone = (id: number, name: string) => ({ id, name });
        return new Response(
          JSON.stringify({
            box_id: boxId,
            movement_id: 30,
            fingerprint: 'a'.repeat(64),
            removed_movements: [
              {
                id: 30,
                role: 'selected',
                kind: 'ordinary',
                moved_at: '2026-03-02T23:30:00Z',
                date: '2026-03-03',
                from_location: zone(3, 'Étuve B'),
                to_location: zone(2, 'Armoire 4'),
                note: '',
              },
            ],
            removed_together: false,
            next_movement: null,
            current_location: {
              before: zone(2, 'Armoire 4'),
              after: zone(3, 'Étuve B'),
              changed: true,
            },
            periods: [],
            deactivation_kept: null,
          }),
          { status: 200 },
        );
      });
    const onRemoveMovement = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValue({
        box_id: 17,
        movement_ids: [30],
        audit_ids: [1],
        fingerprint: 'a'.repeat(64),
        current_location_changed: true,
        replayed: true,
      });
    // The box read after the unknown result still holds the movement.
    const onReadRemovalBox = vi.fn(
      async () => movedBox() as unknown as BoxDetail,
    );
    const openRemoval = async () => {
      await openMenu(/Étuve B → Armoire 4/);
      await userEvent.click(
        screen.getByRole('menuitem', { name: t('movementRemovalAction') }),
      );
      return screen.findByRole('dialog');
    };
    try {
      const { refreshBox } = await renderBoxPageView({
        box: movedBox(),
        profile: admin,
        onRemoveMovement,
        onReadRemovalBox,
      });
      let dialog = await openRemoval();
      await waitFor(() =>
        expect(
          within(dialog).getByRole('button', {
            name: t('adminLabDeleteLocation'),
          }),
        ).toHaveProperty('disabled', false),
      );
      await userEvent.type(
        within(dialog).getByRole('textbox'),
        'Saisie double',
      );
      await userEvent.click(
        within(dialog).getByRole('button', {
          name: t('adminLabDeleteLocation'),
        }),
      );
      expect(
        (await within(dialog).findByText(t('movementRemovalUnknownNote')))
          .textContent,
      ).toBe(t('movementRemovalUnknownNote'));
      expect(onReadRemovalBox).toHaveBeenCalledWith(17);
      await userEvent.click(
        within(dialog).getByRole('button', { name: t('cancel') }),
      );
      expect(screen.queryByRole('dialog')).toBeNull();

      // Reopened: the same request, with its reason, is all a retry can send.
      dialog = await openRemoval();
      const reason = within(dialog).getByRole('textbox') as HTMLTextAreaElement;
      expect(reason.value).toBe('Saisie double');
      expect(reason.disabled).toBe(true);
      const retry = within(dialog).getByRole('button', {
        name: t('commonRetry'),
      });
      await waitFor(() => expect(retry).toHaveProperty('disabled', false));
      await userEvent.click(
        within(dialog).getByRole('button', { name: t('cancel') }),
      );

      // Another box, with a movement of the same ID, starts afresh.
      refreshBox({ ...movedBox(), id: 18 } as unknown as BoxItem);
      dialog = await openRemoval();
      const fresh = within(dialog).getByRole('textbox') as HTMLTextAreaElement;
      expect(fresh.value).toBe('');
      expect(fresh.disabled).toBe(false);
      await userEvent.click(
        within(dialog).getByRole('button', { name: t('cancel') }),
      );

      refreshBox(movedBox());
      dialog = await openRemoval();
      const again = within(dialog).getByRole('button', {
        name: t('commonRetry'),
      });
      await waitFor(() => expect(again).toHaveProperty('disabled', false));
      await userEvent.click(again);
      expect(onRemoveMovement).toHaveBeenCalledTimes(2);
      expect(onRemoveMovement).toHaveBeenLastCalledWith(17, 30, {
        expected_fingerprint: 'a'.repeat(64),
        reason: 'Saisie double',
      });
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    } finally {
      history.mockRestore();
      fetchSpy.mockRestore();
      window.localStorage.removeItem('polypbase.activeOrganizationId');
      layout = 'tablet';
    }
  });

  /** A removal whose answer the test releases once the dialog is gone. */
  function heldRemoval() {
    const history = vi.spyOn(boxHistory, 'useBoxHistory').mockReturnValue({
      events: [
        event(30, 'ordinary', '2026-03-02T23:30:00Z'),
        event(29, 'initial_location', '2026-01-05T09:00:00Z'),
      ],
      loading: false,
      failed: false,
      retry: vi.fn(),
    });
    const previews: string[] = [];
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async (input) => {
        if (String(input).includes('/removal/preview/'))
          previews.push(String(input));
        const boxId = Number(/boxes\/(\d+)\//.exec(String(input))?.[1]);
        const zone = (id: number, name: string) => ({ id, name });
        return new Response(
          JSON.stringify({
            box_id: boxId,
            movement_id: 30,
            fingerprint: 'a'.repeat(64),
            removed_movements: [
              {
                id: 30,
                role: 'selected',
                kind: 'ordinary',
                moved_at: '2026-03-02T23:30:00Z',
                date: '2026-03-03',
                from_location: zone(3, 'Étuve B'),
                to_location: zone(2, 'Armoire 4'),
                note: '',
              },
            ],
            removed_together: false,
            next_movement: null,
            current_location: {
              before: zone(2, 'Armoire 4'),
              after: zone(3, 'Étuve B'),
              changed: true,
            },
            periods: [],
            deactivation_kept: null,
          }),
          { status: 200 },
        );
      });
    const answers: {
      resolve: (receipt: MovementRemovalReceipt) => void;
      reject: (error: unknown) => void;
    }[] = [];
    const onRemoveMovement = vi.fn(
      () =>
        new Promise<MovementRemovalReceipt>((resolve, reject) => {
          answers.push({ resolve, reject });
        }),
    );
    const receipt = (boxId: number): MovementRemovalReceipt => ({
      box_id: boxId,
      movement_ids: [30],
      audit_ids: [1],
      fingerprint: 'a'.repeat(64),
      current_location_changed: true,
      replayed: false,
    });
    const send = async () => {
      await openMenu(/Étuve B → Armoire 4/);
      await userEvent.click(
        screen.getByRole('menuitem', { name: t('movementRemovalAction') }),
      );
      const dialog = await screen.findByRole('dialog');
      const submit = within(dialog).getByRole('button', {
        name: t('adminLabDeleteLocation'),
      });
      await waitFor(() => expect(submit).toHaveProperty('disabled', false));
      await userEvent.click(submit);
      return dialog;
    };
    const restore = () => {
      history.mockRestore();
      fetchSpy.mockRestore();
      window.localStorage.removeItem('polypbase.activeOrganizationId');
      layout = 'tablet';
    };
    window.localStorage.setItem('polypbase.activeOrganizationId', '1');
    layout = 'desktop';
    return { previews, answers, onRemoveMovement, receipt, send, restore };
  }

  const removalDone = () =>
    screen.queryByText(t('movementRemovalDone'), { selector: '[role=status]' });

  it('completes a removal answered while its dialog was closed, once', async () => {
    const held = heldRemoval();
    try {
      await renderBoxPageView({
        box: movedBox(),
        profile: admin,
        onRemoveMovement: held.onRemoveMovement,
      });
      await held.send();
      // Narrowed during the POST: the dialog unmounts, Django answers 200.
      switchLayout('tablet');
      expect(screen.queryByRole('dialog')).toBeNull();
      await act(async () => held.answers[0].resolve(held.receipt(17)));
      switchLayout('desktop');
      await waitFor(() => expect(removalDone()).toBeTruthy());
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(held.onRemoveMovement).toHaveBeenCalledTimes(1);
      expect(held.previews).toHaveLength(1);
    } finally {
      held.restore();
    }
  });

  it('completes a removal answered after another box is opened, with no message there', async () => {
    const held = heldRemoval();
    try {
      const { refreshBox } = await renderBoxPageView({
        box: movedBox(),
        profile: admin,
        onRemoveMovement: held.onRemoveMovement,
      });
      await held.send();
      refreshBox({ ...movedBox(), id: 18 } as unknown as BoxItem);
      expect(screen.queryByRole('dialog')).toBeNull();
      await act(async () => held.answers[0].resolve(held.receipt(17)));
      expect(removalDone()).toBeNull();
      // Back on the first box, the removal is done: no dialog reopens.
      refreshBox(movedBox());
      await waitFor(() => expect(removalDone()).toBeTruthy());
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(held.previews).toHaveLength(1);
    } finally {
      held.restore();
    }
  });

  it('never closes the request of another box with a late answer', async () => {
    const held = heldRemoval();
    try {
      const { refreshBox } = await renderBoxPageView({
        box: movedBox(),
        profile: admin,
        onRemoveMovement: held.onRemoveMovement,
      });
      await held.send();
      refreshBox({ ...movedBox(), id: 18 } as unknown as BoxItem);
      await openMenu(/Étuve B → Armoire 4/);
      await userEvent.click(
        screen.getByRole('menuitem', { name: t('movementRemovalAction') }),
      );
      const other = await screen.findByRole('dialog');
      await act(async () => held.answers[0].resolve(held.receipt(17)));
      expect(screen.getByRole('dialog')).toBe(other);
      expect(removalDone()).toBeNull();
    } finally {
      held.restore();
    }
  });

  it('reopens on a fresh preview after a refusal received while closed', async () => {
    const held = heldRemoval();
    try {
      await renderBoxPageView({
        box: movedBox(),
        profile: admin,
        onRemoveMovement: held.onRemoveMovement,
      });
      await held.send();
      switchLayout('tablet');
      await act(async () =>
        held.answers[0].reject(
          new ApiError(409, 'unproven', { code: 'movement_period_unproven' }),
        ),
      );
      switchLayout('desktop');
      const dialog = await screen.findByRole('dialog');
      const submit = within(dialog).getByRole('button', {
        name: t('adminLabDeleteLocation'),
      });
      await waitFor(() => expect(submit).toHaveProperty('disabled', false));
      expect(
        within(dialog).queryByText(t('movementRemovalUnknownNote')),
      ).toBeNull();
      expect(within(dialog).queryByText(t('commonRequestFailed'))).toBeNull();
      expect(within(dialog).getByRole('textbox')).toHaveProperty(
        'disabled',
        false,
      );
      expect(removalDone()).toBeNull();
    } finally {
      held.restore();
    }
  });

  const twoMoves = () => {
    const box = movedBox() as unknown as BoxDetail;
    return {
      ...box,
      movements: [
        ...box.movements,
        {
          ...box.movements[0],
          id: 28,
          from_thermal_zone: { id: 2, name: 'Armoire 4' },
          to_thermal_zone: { id: 3, name: 'Étuve B' },
          moved_at: '2026-02-02T10:00:00Z',
        },
      ],
    } as unknown as BoxItem;
  };

  it.each([
    ['an Admin on desktop', 'desktop' as const, admin, true],
    ['a technician on desktop', 'desktop' as const, makeProfile(), false],
    ['an Admin on tablet', 'tablet' as const, admin, false],
  ])(
    'offers to correct an older movement to %s: %s',
    async (_label, device, profile, offered) => {
      layout = device;
      const history = vi.spyOn(boxHistory, 'useBoxHistory').mockReturnValue({
        events: [
          event(30, 'ordinary', '2026-03-02T23:30:00Z'),
          {
            ...event(28, 'ordinary', '2026-02-02T10:00:00Z'),
            from_thermal_zone: { id: 2, name: 'Armoire 4' },
            to_thermal_zone: { id: 3, name: 'Étuve B' },
          },
        ],
        loading: false,
        failed: false,
        retry: vi.fn(),
      });
      try {
        await renderBoxPageView({ box: twoMoves(), profile });
        await openMenu(/Armoire 4 → Étuve B/);
        expect(
          screen.queryAllByRole('menuitem', {
            name: t('boxDetailsCorrectMove'),
          }),
        ).toHaveLength(offered ? 1 : 0);
      } finally {
        history.mockRestore();
        layout = 'tablet';
      }
    },
  );

  it.each([
    ['a technician on desktop', 'desktop' as const, makeProfile()],
    ['an Admin on tablet', 'tablet' as const, admin],
    ['an Admin on phone', 'phone' as const, admin],
  ])('never offers removal to %s', async (_label, device, profile) => {
    layout = device;
    const restore = spyHistory();
    try {
      await renderBoxPageView({
        box: movedBox(),
        profile,
        onRemoveMovement: vi.fn(),
      });
      await openMenu(/Étuve B → Armoire 4/);
      expect(
        screen.queryByRole('menuitem', { name: t('movementRemovalAction') }),
      ).toBeNull();
      // Correction of the latest movement stays as it is today.
      expect(
        screen.getByRole('menuitem', { name: t('boxDetailsCorrectMove') }),
      ).toBeTruthy();
    } finally {
      restore();
      layout = 'tablet';
    }
  });
});

describe('BoxPage missed entries', () => {
  const t = createTranslator('fr');
  const withRole = (role: string) =>
    makeProfile({
      memberships: [
        { organization, role, role_label: role, is_responsable: false },
      ],
    } as Partial<UserProfile>);
  const detail = (canInsertMovement: boolean) =>
    ({
      ...makeBox(),
      biological_measurements: [],
      biological_timeline: [],
      movements: [],
      locations: [],
      movement_history_revision: 3,
      can_insert_movement: canInsertMovement,
    }) as unknown as BoxItem;
  // The server answer: Admin-only weeks are older than the technician window.
  const answer = {
    box_id: 17,
    reference_date: '2026-12-31',
    missing_weeks: [
      {
        week_start: '2026-12-21',
        iso_week: '2026-W52',
        can_fill: true,
        cannot_fill_reason: null,
        admin_only: false,
      },
      {
        week_start: '2026-11-30',
        iso_week: '2026-W49',
        can_fill: true,
        cannot_fill_reason: null,
        admin_only: true,
      },
    ],
  };

  function spyHooks(data: typeof answer | null) {
    const history = vi.spyOn(boxHistory, 'useBoxHistory').mockReturnValue({
      events: [],
      loading: false,
      failed: false,
      retry: vi.fn(),
    });
    const weeks = vi
      .spyOn(missingWeeksHook, 'useMissingMeasurementWeeks')
      .mockImplementation((_boxId, enabled) => (enabled ? data : null));
    return () => {
      history.mockRestore();
      weeks.mockRestore();
    };
  }
  const addNames = [
    t('missedEntryAdd'),
    t('missedRecordTitle'),
    t('missedMovementTitle'),
  ];
  const gapRows = () =>
    screen
      .getAllByRole('row')
      .filter((row) =>
        /Pas de relevé|semaines sans relevé/.test(row.textContent ?? ''),
      );

  it('an Admin on desktop gets every past week and both missed entries', async () => {
    layout = 'desktop';
    const restore = spyHooks(answer);
    try {
      await renderBoxPageView({
        box: detail(true),
        profile: withRole('admin'),
        onInsertMovement: vi.fn(),
      });
      await userEvent.click(
        await screen.findByRole('tab', { name: t('analysisTabDetails') }),
      );
      expect(gapRows()).toHaveLength(2);
      // On the tab line, outside the tablist, with a menu of both kinds.
      const add = screen.getByRole('button', { name: t('missedEntryAdd') });
      expect(add.textContent).toBe(t('missedWeekAdd'));
      expect(add.closest('[role="tablist"]')).toBeNull();
      expect(add.closest('[role="tabpanel"]')).toBeNull();
      await userEvent.click(add);
      expect(
        screen.getAllByRole('menuitem').map((item) => item.textContent),
      ).toEqual([t('missedEntryRecord'), t('missedEntryMove')]);
      await userEvent.click(
        screen.getByRole('menuitem', { name: t('missedEntryMove') }),
      );
      expect(
        screen.getByRole('dialog', { name: t('missedMovementTitle') }),
      ).toBeTruthy();
    } finally {
      restore();
      layout = 'tablet';
    }
  });

  it('on a tablet, keeps only the catch-up weeks and no past movement', async () => {
    const restore = spyHooks(answer);
    try {
      await renderBoxPageView({
        box: detail(true),
        profile: withRole('admin'),
        onInsertMovement: vi.fn(),
      });
      await userEvent.click(
        await screen.findByRole('tab', { name: t('analysisTabDetails') }),
      );
      expect(gapRows()).toHaveLength(1);
      // One possible choice: the button opens it directly and names it.
      expect(
        screen.queryByRole('button', { name: t('missedEntryAdd') }),
      ).toBeNull();
      await userEvent.click(
        screen.getByRole('button', { name: t('missedRecordTitle') }),
      );
      expect(screen.queryByRole('menu')).toBeNull();
      const dialog = screen.getByRole('dialog', {
        name: t('missedRecordTitle'),
      });
      const date = within(dialog).getByLabelText(t('commonDate'));
      expect(date.getAttribute('min')).toBe('2026-12-21');
    } finally {
      restore();
    }
  });

  it('keeps the open record dialog while the missed weeks are read again', async () => {
    let current: typeof answer | null = answer;
    const history = vi.spyOn(boxHistory, 'useBoxHistory').mockReturnValue({
      events: [],
      loading: false,
      failed: false,
      retry: vi.fn(),
    });
    const weeks = vi
      .spyOn(missingWeeksHook, 'useMissingMeasurementWeeks')
      .mockImplementation((_boxId, enabled) => (enabled ? current : null));
    try {
      const box = detail(true);
      const view = await renderBoxPageView({
        box,
        profile: withRole('admin'),
        onInsertMovement: vi.fn(),
      });
      await userEvent.click(
        await screen.findByRole('tab', { name: t('analysisTabDetails') }),
      );
      await userEvent.click(
        screen.getByRole('button', { name: t('missedRecordTitle') }),
      );
      const polyps = within(
        screen.getByRole('dialog', { name: t('missedRecordTitle') }),
      ).getByRole('spinbutton', { name: t('polypCountLabel') });
      await userEvent.type(polyps, '0');
      // A save or another change reads the weeks again: null until it answers.
      current = null;
      view.refreshBox({ ...box } as BoxItem);
      const dialog = screen.getByRole('dialog', {
        name: t('missedRecordTitle'),
      });
      expect(
        (
          within(dialog).getByRole('spinbutton', {
            name: t('polypCountLabel'),
          }) as HTMLInputElement
        ).value,
      ).toBe('0');
    } finally {
      history.mockRestore();
      weeks.mockRestore();
    }
  });

  it('shows the add button only while the Details tab is shown', async () => {
    layout = 'desktop';
    const restore = spyHooks(answer);
    try {
      await renderBoxPageView({
        box: detail(true),
        profile: withRole('admin'),
        onInsertMovement: vi.fn(),
      });
      const tab = (
        name: 'analysisTabChart' | 'analysisTabDetails' | 'analysisTabLineage',
      ) => screen.findByRole('tab', { name: t(name) });
      expect(
        screen.queryByRole('button', { name: t('missedEntryAdd') }),
      ).toBeNull();
      await userEvent.click(await tab('analysisTabDetails'));
      expect(
        screen.getByRole('button', { name: t('missedEntryAdd') }),
      ).toBeTruthy();
      await userEvent.click(await tab('analysisTabLineage'));
      expect(
        screen.queryByRole('button', { name: t('missedEntryAdd') }),
      ).toBeNull();
      await userEvent.click(await tab('analysisTabChart'));
      expect(
        screen.queryByRole('button', { name: t('missedEntryAdd') }),
      ).toBeNull();
    } finally {
      restore();
      layout = 'tablet';
    }
  });

  it('a technician on desktop gets the record directly, never a movement', async () => {
    layout = 'desktop';
    const restore = spyHooks({
      ...answer,
      missing_weeks: answer.missing_weeks.filter((week) => !week.admin_only),
    });
    try {
      await renderBoxPageView({
        box: detail(false),
        profile: withRole('lab_technician'),
        onInsertMovement: vi.fn(),
      });
      await userEvent.click(
        await screen.findByRole('tab', { name: t('analysisTabDetails') }),
      );
      expect(
        screen.queryByRole('button', { name: t('missedEntryAdd') }),
      ).toBeNull();
      expect(
        screen.queryByRole('button', { name: t('missedMovementTitle') }),
      ).toBeNull();
      await userEvent.click(
        screen.getByRole('button', { name: t('missedRecordTitle') }),
      );
      expect(
        screen.getByRole('dialog', { name: t('missedRecordTitle') }),
      ).toBeTruthy();
    } finally {
      restore();
      layout = 'tablet';
    }
  });

  it('an Admin on desktop with every week filled gets the movement directly', async () => {
    layout = 'desktop';
    const restore = spyHooks({ ...answer, missing_weeks: [] });
    try {
      await renderBoxPageView({
        box: detail(true),
        profile: withRole('admin'),
        onInsertMovement: vi.fn(),
      });
      await userEvent.click(
        await screen.findByRole('tab', { name: t('analysisTabDetails') }),
      );
      await userEvent.click(
        screen.getByRole('button', { name: t('missedMovementTitle') }),
      );
      expect(screen.queryByRole('menu')).toBeNull();
      expect(
        screen.getByRole('dialog', { name: t('missedMovementTitle') }),
      ).toBeTruthy();
    } finally {
      restore();
      layout = 'tablet';
    }
  });

  it('a reader never loads or sees missed entries', async () => {
    const restore = spyHooks(answer);
    try {
      await renderBoxPageView({
        box: detail(false),
        profile: withRole('viewer'),
        onInsertMovement: vi.fn(),
      });
      await userEvent.click(
        await screen.findByRole('tab', { name: t('analysisTabDetails') }),
      );
      const calls = vi.mocked(missingWeeksHook.useMissingMeasurementWeeks).mock
        .calls;
      expect(calls.every((call) => call[1] === false)).toBe(true);
      for (const name of addNames)
        expect(screen.queryByRole('button', { name })).toBeNull();
      expect(gapRows()).toHaveLength(0);
    } finally {
      restore();
    }
  });
});
