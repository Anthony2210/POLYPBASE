import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState, type ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTranslator } from '../i18n';
import type { BiologicalMeasurement, IncomingSubculture } from '../types';
import type { BiologicalTimelineEntry } from '../utils/biologicalTimeline';
import type { HistoryEvent } from '../utils/boxHistory';
import { getBoxInsightsLabels } from '../utils/presentationLabels';
import styles from './BoxDetailsHistory.module.css';
import BoxDetailsHistory from './BoxDetailsHistory';
import BoxInsights, { type BoxInsightTab } from './BoxInsights';

const phoneLayout = vi.hoisted(() => ({ active: false }));
vi.mock('../hooks/useIsPhoneLayout', () => ({
  useIsPhoneLayout: () => phoneLayout.active,
}));
vi.mock('./BoxTrackingChart', () => ({
  default: () => <p>Chart fixture</p>,
  buildLifecycleEvents: () => [],
}));

const operator = {
  first_name: 'Nina',
  last_name: 'Example',
  email: 'nina@example.test',
};
const reader = {
  first_name: 'Sam',
  last_name: 'Fixture',
  email: 'sam@example.test',
};

function record(
  id: number,
  overrides: Partial<BiologicalMeasurement> = {},
): BiologicalMeasurement {
  return {
    id,
    measured_on: '2026-10-30',
    polyp_count: 8,
    polyp_count_estimated: true,
    ephyrae_count: 0,
    ephyrae_count_estimated: false,
    strobila_count: null,
    salinity_psu: '0.00',
    culture_status: null,
    needs_attention: null,
    notes: 'Contrôle sans anomalie',
    user: null,
    user_identity: operator,
    created_at: '2026-10-30T12:00:00Z',
    can_edit: false,
    edit_deadline: null,
    edit_restriction: null,
    ...overrides,
  };
}

function move(overrides: Partial<HistoryEvent> = {}): HistoryEvent {
  return {
    id: 'movement:17',
    kind: 'ordinary',
    temporal_precision: 'exact',
    occurred_at: '2026-10-29T11:00:00Z',
    iso_year: 2026,
    iso_week: 44,
    from_thermal_zone: { id: 1, name: 'Étagère Nord' },
    to_thermal_zone: { id: 2, name: 'Caméra Sud' },
    actor: operator,
    provenance: 'box_movement',
    evidence: {},
    reconciliation_status: 'recorded',
    recorded_movement_id: 17,
    can_correct: true,
    notes: 'Déplacée pour le contrôle',
    ...overrides,
  };
}

const transplant: BiologicalTimelineEntry = {
  id: 42,
  kind: 'subculture',
  effective_date: '2025-11-15',
  user_identity: reader,
  notes: 'Suivi séparé',
  allocations: [
    {
      child_box_id: 53,
      child_global_code: 'QA-CORAL-053',
      allocated_polyps: null,
      position: 2,
    },
    {
      child_box_id: 52,
      child_global_code: 'QA-CORAL-052',
      allocated_polyps: 0,
      position: 1,
    },
  ],
};

const incoming: IncomingSubculture = {
  id: 42,
  effective_date: transplant.effective_date,
  timestamp: '2025-11-15T10:00:00Z',
  parent: { id: 51, global_code: 'QA-CORAL-051' },
  allocated_polyps: 0,
  notes: 'Origine documentée',
  user_identity: reader,
};

function renderHistory(
  overrides: Partial<ComponentProps<typeof BoxDetailsHistory>> = {},
) {
  const props: ComponentProps<typeof BoxDetailsHistory> = {
    history: {
      events: [move()],
      loading: false,
      failed: false,
      retry: vi.fn(),
    },
    language: 'fr',
    locations: [],
    measurements: [record(1)],
    timeline: [transplant],
    onSelectBox: vi.fn(),
    ...overrides,
  };
  return { ...render(<BoxDetailsHistory {...props} />), props };
}

const displayedRows = () =>
  within(screen.getByRole('table')).getAllByRole('row').slice(1);
const filter = (name: string) => screen.getByRole('combobox', { name });

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  phoneLayout.active = false;
  cleanup();
  vi.unstubAllGlobals();
});

function Tabs({
  language,
  showJournal = false,
}: {
  language: 'fr' | 'en' | 'ja';
  showJournal?: boolean;
}) {
  const [tab, select] = useState<BoxInsightTab>('chart');
  const [showModificationsTab, setShowModificationsTab] = useState(showJournal);
  return (
    <>
      <button type="button" onClick={() => setShowModificationsTab(false)}>
        Hide Journal tab
      </button>
      <button type="button">Outside control</button>
      <BoxInsights
        activeTab={tab}
        labels={getBoxInsightsLabels(createTranslator(language))}
        graph={null}
        graphError={null}
        isGraphLoading={false}
        language={language}
        lineage={{ parents: [], children: [] }}
        locations={[]}
        movements={[]}
        measurements={[]}
        onSelectTab={select}
        onLoadLineageGraph={vi.fn()}
        onSelectBox={vi.fn()}
        showModificationsTab={showModificationsTab}
      />
    </>
  );
}

describe('box insights tabs', () => {
  it('moves focus to Chart when the focused Journal tab disappears', async () => {
    render(<Tabs language="fr" showJournal />);
    const journal = screen.getByRole('tab', { name: 'Journal' });
    journal.focus();

    fireEvent.click(screen.getByRole('button', { name: 'Hide Journal tab' }));

    expect(document.activeElement).toBe(
      screen.getByRole('tab', { name: 'Graphique' }),
    );
  });

  it('does not move focus when it is outside the tab being removed', async () => {
    render(<Tabs language="fr" showJournal />);
    const outsideControl = screen.getByRole('button', {
      name: 'Outside control',
    });
    outsideControl.focus();

    fireEvent.click(screen.getByRole('button', { name: 'Hide Journal tab' }));

    expect(document.activeElement).toBe(outsideControl);
  });

  it.each([
    ['fr', ['Graphique', 'Détails', 'Parenté']],
    ['en', ['Chart', 'Details', 'Lineage']],
    ['ja', ['グラフ', '詳細', '系譜']],
  ] as const)(
    'uses the localized order and supports arrow navigation (%s)',
    async (language, names) => {
      const user = userEvent.setup();
      render(<Tabs language={language} />);
      expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual(
        names,
      );
      const chart = screen.getByRole('tab', { name: names[0] });
      expect(chart.getAttribute('aria-selected')).toBe('true');
      expect(
        within(screen.getByRole('tabpanel')).queryByRole('button'),
      ).toBeNull();
      chart.focus();
      await user.keyboard('{ArrowRight}');
      const details = screen.getByRole('tab', { name: names[1] });
      expect(document.activeElement).toBe(details);
      expect(details.getAttribute('aria-selected')).toBe('true');
      expect(screen.getByRole('table')).toBeDefined();
    },
  );
});

describe('box details history', () => {
  it('filters by event, author, year, and their intersection', async () => {
    const user = userEvent.setup();
    renderHistory({
      measurements: [
        record(1),
        record(2, {
          measured_on: '2025-01-15',
          user_identity: reader,
          notes: 'Test ancien',
        }),
      ],
    });
    expect(displayedRows()).toHaveLength(4);
    await user.selectOptions(filter('Événement'), 'move');
    expect(displayedRows().map((row) => row.textContent)).toEqual([
      expect.stringContaining('Étagère Nord → Caméra Sud'),
    ]);
    await user.selectOptions(filter('Événement'), 'record');
    expect(displayedRows()).toHaveLength(2);
    await user.selectOptions(filter('Événement'), 'subculture');
    expect(displayedRows().map((row) => row.textContent)).toEqual([
      expect.stringContaining('QA-CORAL-052'),
    ]);
    await user.selectOptions(filter('Événement'), '');
    await user.selectOptions(filter('Saisi par'), 'Sam FIXTURE');
    expect(displayedRows()).toHaveLength(2);
    await user.selectOptions(filter('Saisi par'), '');
    await user.selectOptions(filter('Année'), '2025');
    expect(displayedRows()).toHaveLength(2);
    await user.selectOptions(filter('Événement'), 'record');
    await user.selectOptions(filter('Saisi par'), 'Sam FIXTURE');
    expect(displayedRows().map((row) => row.textContent)).toEqual([
      expect.stringContaining('Sam FIXTURE'),
    ]);
    await user.type(screen.getByRole('searchbox'), 'introuvable');
    expect(displayedRows()).toHaveLength(0);
    expect(
      screen.getByText('Aucun événement ne correspond à ces filtres.'),
    ).toBeDefined();
  });

  it.each([
    ['controle sans anomalie', 'Relevé'],
    ['etagere sud', 'Étagère Nord → Caméra Sud'],
    ['qa-coral-052', 'QA-CORAL-052'],
  ])(
    'searches notes, locations and related codes (%s)',
    async (term, result) => {
      renderHistory();
      await userEvent.type(
        screen.getByRole('searchbox', { name: 'Rechercher' }),
        term,
      );
      expect(displayedRows().map((row) => row.textContent)).toEqual([
        expect.stringContaining(result),
      ]);
    },
  );

  it('does not match every row on the box own code', async () => {
    renderHistory();
    await userEvent.type(
      screen.getByRole('searchbox', { name: 'Rechercher' }),
      'QA-CORAL-051',
    );
    expect(displayedRows()).toHaveLength(0);
  });

  it('shows only flagged estimates, preserves zeroes, and does not infer a missing author', () => {
    renderHistory({
      measurements: [
        record(1),
        record(2, {
          polyp_count: 0,
          ephyrae_count: 3,
          polyp_count_estimated: null,
          ephyrae_count_estimated: true,
          salinity_psu: null,
          notes: null,
          user_identity: null,
          user: 'legacy-login',
        }),
      ],
    });
    const countsAndAuthor = (element: HTMLElement) =>
      within(element)
        .getAllByRole('cell')
        .slice(2, 6)
        .map(
          (cell) =>
            cell.querySelector('strong')?.textContent ?? cell.textContent,
        );
    expect(countsAndAuthor(displayedRows()[0])).toEqual([
      '8*',
      '0',
      '0,0',
      'Nina EXAMPLE',
    ]);
    expect(countsAndAuthor(displayedRows()[1])).toEqual(['0', '3*', '—', '—']);
    const counts = within(displayedRows()[0]).getAllByRole('cell');
    expect(counts[2].classList.contains(styles.polyps)).toBe(true);
    expect(counts[3].classList.contains(styles.ephyrae)).toBe(true);
    expect(screen.queryByText('legacy-login')).toBeNull();
    expect(screen.getByText('* Estimation')).toBeDefined();
  });

  it.each([
    ['fr', '33,0'],
    ['en', '33.0'],
    ['ja', '33.0'],
  ] as const)(
    'formats salinity to one decimal in the active locale (%s)',
    (language, value) => {
      renderHistory({
        language,
        measurements: [record(1, { salinity_psu: '33' })],
      });
      expect(screen.getByText(value)).toBeDefined();
    },
  );

  it('shows a first placement without an invented origin and bolds destinations', () => {
    renderHistory({
      history: {
        events: [
          move(),
          move({
            id: 'movement:first',
            kind: 'initial_location',
            from_thermal_zone: null,
            to_thermal_zone: { id: 8, name: 'Étagère Ouest' },
          }),
        ],
        loading: false,
        failed: false,
        retry: vi.fn(),
      },
    });
    const first = screen.getByRole('cell', {
      name: /Placée dans Étagère Ouest/,
    });
    expect(within(first).getByText('Déplacement').tagName).toBe('STRONG');
    expect(first.textContent).toContain('Premier emplacement');
    expect(within(first).getByText('Étagère Ouest').tagName).toBe('STRONG');
    expect(
      within(first.parentElement as HTMLElement).getAllByRole('cell'),
    ).toHaveLength(4);
    const ordinary = screen.getByRole('cell', {
      name: 'Déplacement Étagère Nord → Caméra Sud',
    });
    expect(ordinary.getAttribute('aria-colspan')).toBe('4');
    expect(
      within(ordinary.parentElement as HTMLElement).getAllByRole('cell'),
    ).toHaveLength(4);
    expect(
      ordinary.parentElement?.querySelector('[aria-colindex="6"]'),
    ).not.toBeNull();
    expect(within(ordinary).getByText('Déplacement').tagName).toBe('STRONG');
    expect(within(ordinary).getByText('Caméra Sud').tagName).toBe('STRONG');
    expect(
      within(ordinary).getByText('Déplacement').querySelector('svg'),
    ).toBeNull();
    const subcultureSummary = screen.getByRole('cell', {
      name: /QA-CORAL-052/,
    });
    expect(subcultureSummary.getAttribute('aria-colspan')).toBe('4');
    expect(
      within(subcultureSummary.parentElement as HTMLElement).getAllByRole(
        'cell',
      ),
    ).toHaveLength(4);
    expect(within(subcultureSummary).getByText('Repiquage').tagName).toBe(
      'STRONG',
    );
    expect(
      within(subcultureSummary).getByText('Repiquage').querySelector('svg'),
    ).toBeNull();
  });

  it('reads a move with a hidden origin as moved to the destination', () => {
    renderHistory({
      history: {
        events: [
          move({
            id: 'movement:redacted',
            kind: 'ordinary',
            from_thermal_zone: null,
            to_thermal_zone: { id: 8, name: 'Étagère Ouest' },
          }),
        ],
        loading: false,
        failed: false,
        retry: vi.fn(),
      },
    });
    const redacted = screen.getByRole('cell', {
      name: 'Déplacement Déplacée vers Étagère Ouest',
    });
    expect(redacted.textContent).toContain('Déplacée vers');
    expect(within(redacted).getByText('Étagère Ouest').tagName).toBe('STRONG');
  });

  it('shows the last tracked day rather than the following stop instant', () => {
    const { container } = renderHistory({
      history: {
        events: [
          move({
            kind: 'deactivation',
            occurred_at: '2026-09-12T00:00:00+02:00',
            evidence: { last_tracked_on: '2026-09-11' },
          }),
        ],
        loading: false,
        failed: false,
        retry: vi.fn(),
      },
    });
    expect(
      container.querySelector('time[datetime="2026-09-11"]'),
    ).not.toBeNull();
  });

  it('uses lifecycle labels as titles and keeps movement labels unchanged', () => {
    renderHistory({
      history: {
        events: [
          move({
            id: 'movement:deactivation',
            kind: 'deactivation',
            from_thermal_zone: { id: 1, name: 'Étagère Nord' },
            to_thermal_zone: null,
          }),
          move({
            id: 'movement:reactivation',
            kind: 'reactivation',
            from_thermal_zone: null,
            to_thermal_zone: { id: 2, name: 'Caméra Sud' },
          }),
          move({
            id: 'movement:deactivation-unknown',
            kind: 'deactivation',
            from_thermal_zone: null,
            to_thermal_zone: null,
          }),
          move({
            id: 'movement:ordinary',
            kind: 'ordinary',
            from_thermal_zone: { id: 3, name: 'Étagère Est' },
            to_thermal_zone: { id: 4, name: 'Caméra Ouest' },
          }),
        ],
        loading: false,
        failed: false,
        retry: vi.fn(),
      },
    });
    const deactivation = screen.getByRole('cell', {
      name: 'Désactivation Sortie de Étagère Nord',
    });
    expect(within(deactivation).getByText('Désactivation').tagName).toBe(
      'STRONG',
    );
    expect(deactivation.textContent).not.toContain('Déplacement');
    expect(deactivation.textContent).toContain('Sortie de Étagère Nord');
    const reactivation = screen.getByRole('cell', {
      name: 'Réactivation Entrée en Caméra Sud',
    });
    expect(within(reactivation).getByText('Réactivation').tagName).toBe(
      'STRONG',
    );
    expect(reactivation.textContent).not.toContain('Déplacement');
    expect(reactivation.textContent).toContain('Entrée en Caméra Sud');

    const missingOrigin = screen.getByRole('cell', { name: 'Désactivation —' });
    expect(within(missingOrigin).getByText('Désactivation').tagName).toBe(
      'STRONG',
    );
    expect(missingOrigin.textContent).toContain('—');

    const ordinary = screen.getByRole('cell', {
      name: 'Déplacement Étagère Est → Caméra Ouest',
    });
    expect(within(ordinary).getByText('Déplacement').tagName).toBe('STRONG');
  });

  it('shows move and subculture event labels on the phone card summary line', () => {
    phoneLayout.active = true;
    renderHistory();

    const movement = within(screen.getByRole('row', { name: /Caméra Sud/ }));
    const movementLabel = movement
      .getAllByText('Déplacement')
      .find((element) => element.closest('[aria-hidden="true"]'));
    expect(movementLabel).toBeDefined();
    expect(movement.getByRole('cell', { name: 'Nina EXAMPLE' })).toBeDefined();
    expect(
      movement.getByRole('cell', {
        name: 'Déplacement Étagère Nord → Caméra Sud',
      }),
    ).toBeDefined();

    const subculture = within(
      screen.getByRole('row', { name: /QA-CORAL-052/ }),
    );
    const subcultureLabel = subculture
      .getAllByText('Repiquage')
      .find((element) => element.closest('[aria-hidden="true"]'));
    expect(subcultureLabel).toBeDefined();
    expect(subculture.getByRole('cell', { name: 'Sam FIXTURE' })).toBeDefined();
  });

  it('uses lifecycle titles on the phone event line', () => {
    phoneLayout.active = true;
    renderHistory({
      history: {
        events: [
          move({
            id: 'movement:deactivation-phone',
            kind: 'deactivation',
            from_thermal_zone: { id: 1, name: 'Étagère Nord' },
            to_thermal_zone: null,
          }),
        ],
        loading: false,
        failed: false,
        retry: vi.fn(),
      },
    });

    const row = screen.getByRole('row', { name: /Désactivation/ });
    const phoneEvent = within(row)
      .getAllByText('Désactivation')
      .find((element) => element.closest('[aria-hidden="true"]'));
    expect(phoneEvent).toBeDefined();
    expect(
      within(row).getByRole('cell', {
        name: 'Désactivation Sortie de Étagère Nord',
      }),
    ).toBeDefined();
  });

  it('does not present a starting-location observation as a recorded placement', () => {
    renderHistory({
      history: {
        events: [],
        startingLocation: {
          observed_on: '2025-01-08',
          thermal_zone: { id: 8, name: 'Étagère Ouest' },
        },
        loading: false,
        failed: false,
        retry: vi.fn(),
      },
    });
    expect(
      screen.getByRole('cell', {
        name: /Emplacement de départ Étagère Ouest/,
      }),
    ).toBeDefined();
    expect(screen.queryByRole('cell', { name: /Placée dans/ })).toBeNull();
  });

  it('opens the existing move callback only from an eligible row, with its stable trigger', async () => {
    const user = userEvent.setup();
    const onCorrectMovement = vi.fn();
    renderHistory({
      onCorrectMovement,
      correctableMovementIds: [17, 18],
      history: {
        events: [
          move(),
          move({
            id: 'movement:18',
            recorded_movement_id: 18,
            to_thermal_zone: { id: 8, name: 'Reserve East' },
            can_correct: false,
          }),
          move({
            id: 'movement:19',
            recorded_movement_id: 19,
            to_thermal_zone: { id: 9, name: 'Reserve West' },
          }),
        ],
        loading: false,
        failed: false,
        retry: vi.fn(),
      },
    });
    for (const destination of ['Reserve East', 'Reserve West']) {
      expect(
        within(
          screen.getByRole('row', { name: new RegExp(destination) }),
        ).queryByRole('button', { name: 'Plus d’actions' }),
      ).toBeNull();
    }
    const eligibleRow = within(screen.getByRole('row', { name: /Caméra Sud/ }));
    const rowButtons = eligibleRow.getAllByRole('button');
    expect(
      rowButtons.map((button) => button.getAttribute('aria-label')),
    ).toEqual(['Observation', 'Plus d’actions']);
    expect(rowButtons[0].getAttribute('title')).toBe('Observation');
    const trigger = screen.getByRole<HTMLButtonElement>('button', {
      name: 'Plus d’actions',
    });
    await user.click(trigger);
    await user.click(
      screen.getByRole('menuitem', { name: 'Corriger le déplacement' }),
    );
    expect(onCorrectMovement).toHaveBeenCalledExactlyOnceWith(17, trigger);
  });

  it('shows each parent allocation with a link, keeping unknown and zero distinct', async () => {
    const onSelectBox = vi.fn();
    renderHistory({ onSelectBox });
    const row = within(screen.getByRole('row', { name: /QA-CORAL-052/ }));
    const summary = row.getByRole('cell', { name: /QA-CORAL-052/ });
    expect(summary.getAttribute('aria-colspan')).toBe('4');
    expect(within(summary).getByText('Repiquage').tagName).toBe('STRONG');
    const children = row.getAllByRole('link');
    expect(children.map((link) => link.parentElement?.textContent)).toEqual([
      '0 polypes vers QA-CORAL-052',
      '— polypes vers QA-CORAL-053',
    ]);
    expect(children[0].getAttribute('href')).toBe('/boxes/QA-CORAL-052');
    await userEvent.click(children[0]);
    expect(onSelectBox).toHaveBeenCalledExactlyOnceWith(52, 'QA-CORAL-052');
  });

  it('shows an incoming event separately from the child bonus record, without doubling an initialization', () => {
    const initialization: BiologicalTimelineEntry = {
      ...incoming,
      id: 2,
      event_id: incoming.id,
      kind: 'subculture_initialization',
    };
    renderHistory({
      incoming: [incoming],
      timeline: [initialization],
      measurements: [record(3, { origin: 'box_creation' })],
    });
    expect(screen.getAllByRole('row', { name: /QA-CORAL-051/ })).toHaveLength(
      1,
    );
    const parent = screen.getByRole('link', { name: 'QA-CORAL-051' });
    const summary = parent.closest('[role="cell"]');
    expect(summary?.getAttribute('aria-colspan')).toBe('4');
    expect(summary).not.toBeNull();
    expect(within(summary as HTMLElement).getByText('Repiquage').tagName).toBe(
      'STRONG',
    );
    expect(summary?.textContent).toContain('0 polypes depuis QA-CORAL-051');
    expect(screen.getByText('Relevé')).toBeDefined();
  });

  it('shows the estimate legend only for estimated values on the visible page', async () => {
    const user = userEvent.setup();
    const measurements = Array.from({ length: 25 }, (_, index) =>
      record(index, {
        measured_on: index === 24 ? '2025-01-01' : '2026-01-01',
        polyp_count_estimated: false,
        ephyrae_count_estimated: false,
        notes: index === 24 ? 'estimated note' : 'regular note',
      }),
    );
    measurements[24] = record(24, {
      measured_on: '2025-01-01',
      polyp_count: 4,
      polyp_count_estimated: true,
      ephyrae_count: undefined,
      ephyrae_count_estimated: true,
      notes: 'estimated note',
    });
    renderHistory({
      measurements,
      history: { events: [], loading: false, failed: false, retry: vi.fn() },
      timeline: [],
    });

    expect(displayedRows()).toHaveLength(24);
    expect(screen.queryByText('* Estimation')).toBeNull();
    await user.click(
      screen.getByRole('button', { name: 'Afficher 1 événement de plus' }),
    );
    expect(screen.getByText('* Estimation')).toBeDefined();

    await user.type(screen.getByRole('searchbox'), 'regular note');
    expect(displayedRows()).toHaveLength(24);
    expect(screen.queryByText('* Estimation')).toBeNull();
  });

  it('shows the estimate legend for an estimated zero', () => {
    renderHistory({
      measurements: [
        record(1, {
          polyp_count: 0,
          polyp_count_estimated: true,
          ephyrae_count: 0,
          ephyrae_count_estimated: false,
          notes: null,
        }),
      ],
    });
    expect(screen.getByText('0*')).toBeDefined();
    expect(screen.getByText('* Estimation')).toBeDefined();
  });

  it('orders same-day rows by state sequence before timestamp', () => {
    renderHistory({
      measurements: [
        record(1, {
          measured_on: '2026-03-01',
          created_at: '2026-03-01T10:00:00Z',
          user_identity: operator,
        }),
        record(2, {
          measured_on: '2026-03-01',
          created_at: '2026-03-01T09:00:00Z',
          user_identity: reader,
        }),
      ],
      timeline: [
        {
          kind: 'measurement',
          id: 1,
          effective_date: '2026-03-01',
          state_sequence: 1,
          timestamp: '2026-03-01T10:00:00Z',
        },
        {
          kind: 'measurement',
          id: 2,
          effective_date: '2026-03-01',
          state_sequence: 2,
          timestamp: '2026-03-01T09:00:00Z',
        },
      ],
      history: { events: [], loading: false, failed: false, retry: vi.fn() },
    });
    const rows = displayedRows();
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain('Sam FIXTURE');
    expect(rows[1].textContent).toContain('Nina EXAMPLE');
  });

  it('keeps the timeline state sequence when an incoming entry collapses onto it', () => {
    const initialization: BiologicalTimelineEntry = {
      ...incoming,
      id: 2,
      event_id: incoming.id,
      kind: 'subculture_initialization',
      state_sequence: 9,
    };
    renderHistory({
      incoming: [incoming],
      timeline: [
        initialization,
        {
          kind: 'measurement',
          id: 1,
          effective_date: '2025-11-15',
          state_sequence: 1,
          timestamp: '2025-11-15T09:00:00Z',
        },
      ],
      measurements: [record(1, { measured_on: '2025-11-15' })],
      history: { events: [], loading: false, failed: false, retry: vi.fn() },
    });
    const rows = displayedRows();
    expect(rows).toHaveLength(2);
    expect(rows[0].getAttribute('data-kind')).toBe('subculture');
    expect(rows[1].getAttribute('data-kind')).toBe('record');
  });

  it('pages in batches of 24 and resets paging when a filter changes', async () => {
    const user = userEvent.setup();
    renderHistory({
      measurements: Array.from({ length: 50 }, (_, index) => record(index)),
    });
    expect(displayedRows()).toHaveLength(24);
    const filters = screen.getByRole('region', {
      name: 'Rechercher et filtrer',
    });
    const legend = screen.getByText('* Estimation');
    expect(filters.textContent).toContain('24/52 affichés');
    expect(within(filters).queryByText('* Estimation')).toBeNull();
    expect(screen.getByRole('table').nextElementSibling).toBe(legend);
    expect(legend.nextElementSibling).toBe(
      screen.getByRole('button', { name: 'Afficher 24 événements de plus' }),
    );
    await user.click(
      screen.getByRole('button', { name: 'Afficher 24 événements de plus' }),
    );
    expect(displayedRows()).toHaveLength(48);
    await user.click(
      screen.getByRole('button', { name: 'Afficher 4 événements de plus' }),
    );
    expect(displayedRows()).toHaveLength(52);
    expect(
      screen.queryByRole('button', { name: /Afficher .* de plus/ }),
    ).toBeNull();
    await user.selectOptions(filter('Événement'), 'record');
    expect(displayedRows()).toHaveLength(24);
  });

  it('searches full observation text while the popover is closed, then opens and restores keyboard focus', async () => {
    const user = userEvent.setup();
    const note = `${'Observation longue. '.repeat(11)}Mot de fin`;
    renderHistory({
      measurements: [record(1, { notes: note }), record(2, { notes: '   ' })],
    });
    expect(
      screen.queryByRole('columnheader', { name: 'Observation' }),
    ).toBeNull();
    expect(
      within(displayedRows()[1]).queryByRole('button', { name: 'Observation' }),
    ).toBeNull();
    await user.type(screen.getByRole('searchbox'), 'Mot de fin');
    expect(displayedRows()).toHaveLength(1);
    expect(screen.queryByText(note)).toBeNull();
    const trigger = within(displayedRows()[0]).getByRole('button', {
      name: 'Observation',
    });
    expect(trigger.getAttribute('title')).toBe('Observation');
    trigger.focus();
    await user.keyboard('{Enter}');
    const dialog = screen.getByRole('dialog', { name: 'Observation' });
    expect(within(dialog).getByText(note)).toBeDefined();
    expect(document.activeElement).toBe(dialog);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    await user.click(trigger);
    await user.click(
      within(screen.getByRole('dialog')).getByRole('button', {
        name: 'Fermer',
      }),
    );
    expect(screen.queryByText(note)).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('keeps visible records on movement failure and exposes a retry', async () => {
    const retry = vi.fn();
    renderHistory({
      history: { events: [], loading: false, failed: true, retry },
    });
    expect(screen.getByText('Relevé')).toBeDefined();
    expect(screen.getByText('Déplacements indisponibles')).toBeDefined();
    expect(
      screen.getByText('Impossible de charger l’historique des déplacements.'),
    ).toBeDefined();
    await userEvent.click(
      screen.getByRole('button', {
        name: createTranslator('fr')('reloadAction'),
      }),
    );
    expect(retry).toHaveBeenCalledOnce();
  });

  it('keeps historical week precision and only one row for a represented starting location', () => {
    renderHistory({
      history: {
        events: [
          move({ kind: 'initial_location' }),
          move({
            id: 'history:old',
            kind: 'historical_reconstruction',
            occurred_at: null,
            iso_year: 2024,
            iso_week: 12,
            temporal_precision: 'iso_week',
            reconciliation_status: 'accepted',
            recorded_movement_id: null,
            can_correct: false,
          }),
          move({
            id: 'period:technical',
            kind: 'location_evidence',
            recorded_movement_id: null,
            can_correct: false,
            notes: 'Technical period boundary',
          }),
        ],
        startingLocation: {
          observed_on: '2024-01-01',
          represented_movement_id: 17,
          thermal_zone: { id: 2, name: 'Caméra Sud' },
        },
        loading: false,
        failed: false,
        retry: vi.fn(),
      },
    });
    expect(displayedRows()).toHaveLength(4);
    const reconstruction = screen.getByRole('row', {
      name: /2024.*12|12.*2024/,
    });
    expect(reconstruction.querySelector('time')).toBeNull();
    expect(screen.queryByText('Technical period boundary')).toBeNull();
  });
});

describe('reconstructed movements in Details', () => {
  const observation = (year: number, week: number, start: string) => ({
    reading_id: week,
    biological_measurement_id: week,
    iso_year: year,
    iso_week: week,
    week_start: start,
    environment_temperature_c: '15',
    association_status: 'confirmed',
    sources: [],
  });
  const transition = (
    from: [number, number, string],
    to: [number, number, string],
  ) => ({
    id: `historical-transition:${from[1]}`,
    box_id: 7,
    status: 'established' as const,
    from_environment_c: '15',
    to_environment_c: '10',
    from_thermal_zone: { id: 1, name: 'Étuve 15 °C' },
    to_thermal_zone: { id: 2, name: 'Étuve 10 °C' },
    origin_observation: observation(...from),
    destination_observation: observation(...to),
    representation: { kind: 'location_periods' },
    blockers: [],
    planner_candidate_ids: [],
    adds_location_history: true,
  });
  const renderTransitions = (transitions: ReturnType<typeof transition>[]) =>
    renderHistory({
      history: {
        events: [],
        historicalTransitions: transitions,
        loading: false,
        failed: false,
        retry: vi.fn(),
      },
      measurements: [],
      timeline: [],
    });
  const moveRow = () =>
    displayedRows().find(
      (row) => row.getAttribute('data-kind') === 'move',
    ) as HTMLElement;

  it('shows the two weeks as a day range with a small "date estimée"', async () => {
    renderTransitions([
      transition([2026, 33, '2026-08-10'], [2026, 34, '2026-08-17']),
    ]);
    const row = moveRow();
    const [date] = within(row).getAllByRole('cell');
    // Monday of the first week to Sunday of the last.
    expect(date.firstChild?.textContent).toBe('10 au 23 août 2026');
    // The full sentence stays for screen readers only.
    const sentence = within(date).getByText(
      'Réalisé entre les relevés des semaines 33 et 34 de 2026.',
    );
    expect(sentence.className).toBe('sr-only');
    expect(within(row).getAllByText('date estimée').length).toBeGreaterThan(0);
    expect(row.textContent).not.toContain('historique reconstruit');
    expect(row.textContent).toContain('Étuve 15 °C → Étuve 10 °C');
    expect(
      within(row)
        .getAllByRole('cell')
        .some((cell) =>
          cell
            .getAttribute('aria-label')
            ?.startsWith('Déplacement date estimée'),
        ),
    ).toBe(true);
    // Search and the year filter answer as before.
    await userEvent.type(screen.getByRole('searchbox'), 'Étuve 10');
    expect(displayedRows()).toHaveLength(1);
    await userEvent.clear(screen.getByRole('searchbox'));
    await userEvent.type(screen.getByRole('searchbox'), 'reconstruit');
    expect(displayedRows().filter((r) => r.dataset.kind === 'move')).toEqual(
      [],
    );
  });

  it('writes the range across months and across years', () => {
    renderTransitions([
      transition([2026, 44, '2026-10-26'], [2026, 45, '2026-11-02']),
      transition([2026, 53, '2026-12-28'], [2027, 1, '2027-01-04']),
    ]);
    const dates = displayedRows()
      .filter((row) => row.dataset.kind === 'move')
      .map(
        (row) => within(row).getAllByRole('cell')[0].firstChild?.textContent,
      );
    expect(dates).toEqual([
      '28 déc. 2026 au 10 janv. 2027',
      '26 oct. au 8 nov. 2026',
    ]);
  });
});
