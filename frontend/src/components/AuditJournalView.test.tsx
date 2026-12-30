import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { apiGet } from '../api/client';
import { createTranslator } from '../i18n';
import type { JournalEntry, JournalResponse } from '../utils/auditJournal';
import AuditJournalView from './AuditJournalView';
import PersonalJournalModal from './PersonalJournalModal';

vi.mock('../api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api/client')>();
  return { ...actual, apiGet: vi.fn() };
});

class MockResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
globalThis.ResizeObserver =
  globalThis.ResizeObserver ??
  (MockResizeObserver as unknown as typeof ResizeObserver);

const tFr = createTranslator('fr');

function PersonalJournalModalHarness() {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button type="button" onClick={() => setOpen(true)}>
        {tFr('auditJournalTitle')}
      </button>
      <PersonalJournalModal
        activeOrganizationId={4}
        organizationName="Aquarium de Paris"
        isOpen={open}
        onClose={() => setOpen(false)}
        onOpenBoxByCode={vi.fn()}
        t={tFr}
      />
    </div>
  );
}

function makeEntry(overrides: Partial<JournalEntry> = {}): JournalEntry {
  return {
    created_at: '2026-12-14T10:15:00+00:00',
    person: { name: 'Mina Member' },
    action_code: 'biological_measurement_recorded',
    group: 'measurements',
    sentence_key: 'auditActionBiologicalMeasurementRecordedText',
    facts: { boxCode: 'JRN-AAA-1.001' },
    details: { polypes: 0, note: 'Zéro polype observé' },
    box: {
      code: 'JRN-AAA-1.001',
      href: '/boxes/JRN-AAA-1.001',
      formerly: 'JRN-OLD-1.001',
      species: 'Aurelia aurita',
    },
    location: 'Armoire Nord',
    comparison: null,
    proof_link: null,
    ...overrides,
  };
}

function makeResponse(
  overrides: Partial<JournalResponse> = {},
): JournalResponse {
  return {
    results: [makeEntry()],
    limit: 40,
    total_count: 1,
    has_more: false,
    next_cursor: null,
    period: '7d',
    timezone: 'Europe/Paris',
    types: [
      {
        code: 'biological_measurement_recorded',
        group: 'measurements',
        sentence_key: 'auditActionBiologicalMeasurementRecordedText',
        count: 3,
      },
      {
        code: 'biological_measurement_corrected',
        group: 'measurements',
        sentence_key: 'auditActionBiologicalMeasurementCorrectedText',
        count: 1,
      },
      {
        code: 'box_created',
        group: 'boxes',
        sentence_key: 'auditActionBoxCreatedText',
        count: 0,
      },
    ],
    shortcuts: ['all', 'all_except_recorded_measurements', 'corrections_only'],
    people: [{ name: 'Mina Member' }, { name: 'Alex Admin' }],
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('AuditJournalView', () => {
  it.each(['admin', 'personal'] as const)(
    'uses the shared search placeholder in %s mode',
    async (mode) => {
      vi.mocked(apiGet).mockResolvedValueOnce(makeResponse());
      render(
        <AuditJournalView
          activeOrganizationId={4}
          mode={mode}
          onOpenBoxByCode={vi.fn()}
          t={tFr}
          timeZone="Europe/Paris"
        />,
      );
      const searchInput = await screen.findByLabelText(
        tFr('auditJournalSearchLabel'),
      );
      expect(searchInput.getAttribute('placeholder')).toBe(
        tFr('auditJournalSearchPlaceholder'),
      );
      expect(searchInput.getAttribute('placeholder')).toBe(
        'Boîte, espèce, note…',
      );
    },
  );

  it('labels measurement text as an observation and box text as a note', async () => {
    vi.mocked(apiGet).mockResolvedValueOnce(
      makeResponse({
        results: [
          makeEntry({ details: { note: 'Measurement observation' } }),
          makeEntry({
            action_code: 'box_created',
            group: 'boxes',
            sentence_key: 'auditActionBoxCreatedText',
            details: { note: 'Box note' },
          }),
        ],
      }),
    );
    render(
      <AuditJournalView
        activeOrganizationId={4}
        mode="admin"
        onOpenBoxByCode={vi.fn()}
        t={tFr}
        timeZone="Europe/Paris"
      />,
    );
    await screen.findByText('Measurement observation');
    expect(screen.getByText('Observation', { exact: true })).toBeTruthy();
    expect(screen.getByText('Note', { exact: true })).toBeTruthy();
  });

  it('renders admin rows with day count, author labels, box link with formerly, italic species, zero value, and DNA proof link', async () => {
    const onOpenBoxByCode = vi.fn();
    vi.mocked(apiGet).mockResolvedValueOnce(
      makeResponse({
        results: [
          makeEntry({
            created_at: '2026-12-14T10:15:00+00:00',
            person: { label_key: 'auditPersonUnknownAuthor' },
            action_code: 'box_dna_validation_added',
            group: 'boxes',
            sentence_key: 'auditActionBoxDnaValidationAddedText',
            facts: { boxCode: 'JRN-AAA-1.001' },
            details: { polypes: 0 },
            proof_link: {
              href: 'https://example.org/dna-proof-1',
              label_key: 'dnaEvidenceLabel',
            },
          }),
          makeEntry({
            created_at: '2026-12-14T08:00:00+00:00',
            person: { label_key: 'auditPersonLegacyImport' },
          }),
        ],
      }),
    );

    render(
      <AuditJournalView
        activeOrganizationId={4}
        mode="admin"
        onOpenBoxByCode={onOpenBoxByCode}
        t={tFr}
        timeZone="Europe/Paris"
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('2 actions')).toBeTruthy();
    });

    expect(screen.getByText('Auteur inconnu')).toBeTruthy();
    expect(screen.getByText("Reprise de l'ancien suivi")).toBeTruthy();
    expect(screen.getAllByText('(anciennement JRN-OLD-1.001)')).toHaveLength(2);

    const speciesTags = document.querySelectorAll('em');
    expect(speciesTags.length).toBeGreaterThanOrEqual(2);
    expect(speciesTags[0].textContent).toBe('Aurelia aurita');

    // 0 must be displayed as 0
    expect(screen.getAllByText('0').length).toBeGreaterThanOrEqual(1);

    // DNA proof link uses translated label and keeps URL only in href
    const proofLink = screen.getByRole('link', {
      name: tFr('dnaEvidenceLabel'),
    });
    expect(proofLink.getAttribute('href')).toBe(
      'https://example.org/dna-proof-1',
    );
    expect(proofLink.textContent).not.toContain('https://example.org');

    // Clicking box link opens by code
    const boxLinks = screen.getAllByRole('link', { name: 'JRN-AAA-1.001' });
    fireEvent.click(boxLinks[0]);
    expect(onOpenBoxByCode).toHaveBeenCalledWith('JRN-AAA-1.001');
  });

  it('renders the removed movement detail from typed facts', async () => {
    vi.mocked(apiGet).mockResolvedValueOnce(
      makeResponse({
        results: [
          makeEntry({
            action_code: 'box_movement_removed',
            group: 'boxes',
            sentence_key: 'auditActionBoxMovementRemovedText',
            details: {},
            movement_removed: {
              origin: 'Origin cabinet',
              destination: 'Destination shelf',
              moved_date: '2026-12-20',
              reason: 'Moved in error',
            },
          }),
        ],
      }),
    );

    render(
      <AuditJournalView
        activeOrganizationId={4}
        mode="admin"
        onOpenBoxByCode={vi.fn()}
        t={tFr}
        timeZone="Europe/Paris"
      />,
    );

    expect(
      await screen.findByText(
        'Origin cabinet → Destination shelf, le 2026-12-20 / Motif : Moved in error',
      ),
    ).toBeTruthy();
  });

  it('labels the box entry date with the box header tracking start', async () => {
    vi.mocked(apiGet).mockResolvedValueOnce(
      makeResponse({
        results: [
          makeEntry({
            action_code: 'box_details_updated',
            group: 'boxes',
            sentence_key: 'auditActionBoxDetailsUpdatedText',
            details: {
              date_entree: { before: '2026-10-01', after: '2026-10-15' },
            },
            comparison: null,
          }),
        ],
      }),
    );

    render(
      <AuditJournalView
        activeOrganizationId={4}
        mode="admin"
        onOpenBoxByCode={vi.fn()}
        t={tFr}
        timeZone="Europe/Paris"
      />,
    );

    const row = (await screen.findByText('Informations modifiées')).closest(
      'li',
    ) as HTMLElement;
    expect(row.textContent).toContain('Début du suivi');
    expect(row.textContent).not.toContain('Date d’entrée');
  });

  it.each<{
    variant: string;
    title: string;
    facts?: JournalEntry['facts'];
    details: JournalEntry['details'];
    detailText?: RegExp;
  }>([
    {
      variant: 'WormsLinked',
      title: 'Référence WoRMS liée à Aurelia fixture',
      details: { worms_aphia_id: 1001 },
      detailText: /AphiaID 1001/u,
    },
    {
      variant: 'WormsChanged',
      title: 'Référence WoRMS changée pour Aurelia fixture',
      details: { worms_aphia_id: { before: 1001, after: 1002 } },
      detailText: /AphiaID.*1001.*→.*1002/u,
    },
    {
      variant: 'WormsRemoved',
      title: 'Référence WoRMS retirée de Aurelia fixture',
      details: { worms_aphia_id: 1002 },
      detailText: /AphiaID 1002/u,
    },
    {
      variant: 'NameChanged',
      title: "Nom de l'espèce changé : Fixture alpha → Fixture beta",
      facts: { before: 'Fixture alpha', after: 'Fixture beta' },
      details: {},
    },
    {
      variant: 'Updated',
      title: 'Fiche de l’espèce Aurelia fixture modifiée dans la structure',
      details: {
        scientific_name: { before: 'Fixture alpha', after: 'Aurelia fixture' },
        worms_aphia_id: { before: 1003, after: null },
      },
      detailText:
        /Nom scientifique.*Fixture alpha.*→.*Aurelia fixture.*AphiaID.*1003.*→.*aucun/u,
    },
  ])(
    'renders the species edit $variant title and plain-text details',
    async ({ variant, title, facts, details, detailText }) => {
      vi.mocked(apiGet).mockResolvedValueOnce(
        makeResponse({
          results: [
            makeEntry({
              box: null,
              location: null,
              action_code: 'institution_species_updated',
              group: 'references',
              sentence_key: `auditActionInstitutionSpecies${variant}Text`,
              facts: facts ?? { species: 'Aurelia fixture' },
              details,
            }),
          ],
        }),
      );
      render(
        <AuditJournalView
          activeOrganizationId={4}
          mode="admin"
          onOpenBoxByCode={vi.fn()}
          t={tFr}
          timeZone="Europe/Paris"
        />,
      );

      const row = await screen.findByRole('article');
      expect(row.textContent).toContain(title);
      if (detailText) expect(row.textContent).toMatch(detailText);
      expect(within(row).queryByRole('link')).toBeNull();
    },
  );

  it('offers correction only for rows carrying the scoped measurement handle', async () => {
    const editableMeasurement = {
      id: 12,
      box_id: 9,
      box_code: 'JRN-AAA-1.001',
    };
    const onEditMeasurement = vi.fn();
    vi.mocked(apiGet).mockResolvedValueOnce(
      makeResponse({
        results: [
          makeEntry({ editable_measurement: editableMeasurement }),
          makeEntry({
            created_at: '2026-12-14T09:00:00+00:00',
            action_code: 'biological_measurement_recorded',
          }),
        ],
      }),
    );

    render(
      <AuditJournalView
        activeOrganizationId={4}
        mode="admin"
        onEditMeasurement={onEditMeasurement}
        onOpenBoxByCode={vi.fn()}
        t={tFr}
        timeZone="Europe/Paris"
      />,
    );

    const actionTrigger = await screen.findByRole('button', {
      name: 'Actions pour JRN-AAA-1.001',
    });
    expect(
      screen.getAllByRole('button', { name: /Actions pour/ }),
    ).toHaveLength(1);
    fireEvent.click(actionTrigger);
    fireEvent.click(
      screen.getByRole('menuitem', {
        name: tFr('auditCorrectMeasurement'),
      }),
    );

    expect(onEditMeasurement).toHaveBeenCalledExactlyOnceWith(
      editableMeasurement,
    );
  });

  it('does not render correction without an edit callback', async () => {
    vi.mocked(apiGet).mockResolvedValueOnce(
      makeResponse({
        results: [
          makeEntry({
            editable_measurement: {
              id: 12,
              box_id: 9,
              box_code: 'JRN-AAA-1.001',
            },
          }),
        ],
      }),
    );

    render(
      <AuditJournalView
        activeOrganizationId={4}
        mode="admin"
        onOpenBoxByCode={vi.fn()}
        t={tFr}
        timeZone="Europe/Paris"
      />,
    );

    await screen.findByText('Zéro polype observé');
    expect(
      screen.queryByRole('button', { name: 'Actions pour JRN-AAA-1.001' }),
    ).toBeNull();
  });

  it('loads the updated journal when returning after a correction', async () => {
    const editableMeasurement = {
      id: 12,
      box_id: 9,
      box_code: 'JRN-AAA-1.001',
    };
    const onEditMeasurement = vi.fn();
    vi.mocked(apiGet)
      .mockResolvedValueOnce(
        makeResponse({
          results: [makeEntry({ editable_measurement: editableMeasurement })],
        }),
      )
      .mockResolvedValueOnce(
        makeResponse({
          results: [
            makeEntry({
              action_code: 'biological_measurement_corrected',
              sentence_key: 'auditActionBiologicalMeasurementCorrectedText',
              comparison: {
                available: true,
                before: { polypes: 3 },
                after: { polypes: 0 },
              },
            }),
          ],
        }),
      );
    const viewProps = {
      activeOrganizationId: 4,
      mode: 'admin' as const,
      onEditMeasurement,
      onOpenBoxByCode: vi.fn(),
      t: tFr,
      timeZone: 'Europe/Paris',
    };
    const history = render(<AuditJournalView {...viewProps} />);

    fireEvent.click(
      await screen.findByRole('button', {
        name: 'Actions pour JRN-AAA-1.001',
      }),
    );
    fireEvent.click(
      screen.getByRole('menuitem', {
        name: tFr('auditCorrectMeasurement'),
      }),
    );
    expect(onEditMeasurement).toHaveBeenCalledWith(editableMeasurement);

    history.unmount();
    render(<AuditJournalView {...viewProps} />);
    expect(
      await screen.findByRole('link', { name: 'JRN-AAA-1.001' }),
    ).toBeTruthy();
    expect(vi.mocked(apiGet)).toHaveBeenCalledTimes(2);
  });

  it('groups rows by day in the display time zone', async () => {
    vi.mocked(apiGet).mockResolvedValueOnce(
      makeResponse({
        timezone: 'Europe/Paris',
        results: [
          makeEntry({ created_at: '2026-12-14T23:30:00Z' }), // Dec 15 in Europe/Paris
          makeEntry({ created_at: '2026-12-14T12:00:00Z' }), // Dec 14 in Europe/Paris
        ],
      }),
    );

    render(
      <AuditJournalView
        activeOrganizationId={4}
        mode="admin"
        onOpenBoxByCode={vi.fn()}
        t={tFr}
        timeZone="Europe/Paris"
      />,
    );

    const dayHeadings = await screen.findAllByRole('heading', { level: 3 });
    expect(dayHeadings).toHaveLength(2);
    expect(dayHeadings[0].textContent).toContain('15');
    expect(dayHeadings[0].textContent).toContain('1 action');
    expect(dayHeadings[1].textContent).toContain('14');
    expect(dayHeadings[1].textContent).toContain('1 action');
  });

  it('renders corrected records without an expand control or comparison panel', async () => {
    vi.mocked(apiGet).mockResolvedValueOnce(
      makeResponse({
        results: [
          makeEntry({
            action_code: 'biological_measurement_recorded',
            comparison: null,
          }),
          makeEntry({
            created_at: '2026-12-14T09:00:00+00:00',
            action_code: 'biological_measurement_corrected',
            sentence_key: 'auditActionBiologicalMeasurementCorrectedText',
            details: { polypes: { before: 3, after: 0 } },
            comparison: {
              available: true,
              before: { polypes: 3 },
              after: { polypes: 0 },
            },
          }),
          makeEntry({
            created_at: '2026-12-14T08:30:00+00:00',
            action_code: 'box_movement_corrected',
            sentence_key: 'auditActionBoxMovementCorrectedText',
            comparison: {
              available: false,
              label_key: 'auditComparisonUnavailable',
            },
          }),
        ],
      }),
    );

    const { container } = render(
      <AuditJournalView
        activeOrganizationId={4}
        mode="admin"
        onOpenBoxByCode={vi.fn()}
        t={tFr}
        timeZone="Europe/Paris"
      />,
    );

    await screen.findAllByRole('listitem');
    const list = container.querySelector('.admin-audit-list') as HTMLElement;
    // Corrected rows keep their inline facts but no longer expose an expand
    // control or a before/after comparison panel.
    expect(within(list).queryAllByRole('button')).toHaveLength(0);
    expect(list.querySelector('.is-expanded')).toBeNull();
    expect(list.querySelector('[aria-controls]')).toBeNull();
  });

  it('distinguishes legacy species associations from registrations in the Type filter', async () => {
    vi.mocked(apiGet).mockResolvedValueOnce(
      makeResponse({
        types: [
          {
            code: 'institution_species_registered',
            group: 'references',
            sentence_key: 'auditActionInstitutionSpeciesRegisteredText',
            count: 1,
          },
          {
            code: 'institution_species_enabled_legacy',
            group: 'references',
            sentence_key: 'auditActionInstitutionSpeciesEnabledLegacyText',
            count: 1,
          },
        ],
      }),
    );
    render(
      <AuditJournalView
        activeOrganizationId={4}
        mode="admin"
        onOpenBoxByCode={vi.fn()}
        t={tFr}
      />,
    );
    await screen.findByRole('article');
    fireEvent.click(screen.getByRole('button', { name: /Type/i }));
    const options = within(screen.getByRole('dialog', { name: 'Type' }));
    expect(
      options.getByRole('checkbox', {
        name: /Espèce enregistrée dans la structure/u,
      }),
    ).toBeTruthy();
    expect(
      options.getByRole('checkbox', {
        name: /Informations d’espèce activées dans la structure/u,
      }),
    ).toBeTruthy();
  });

  it('supports Type dropdown shortcuts, greyed 0-count types, Personne filter, Period presets, and custom date validation', async () => {
    vi.mocked(apiGet).mockResolvedValue(makeResponse());

    render(
      <AuditJournalView
        activeOrganizationId={4}
        mode="admin"
        onOpenBoxByCode={vi.fn()}
        t={tFr}
        timeZone="Europe/Paris"
      />,
    );

    await screen.findByText('1 action');
    expect(vi.mocked(apiGet)).toHaveBeenCalledWith(
      expect.stringContaining(
        '/api/accounts/audit-journal/?period=7d&timezone=Europe%2FParis&limit=40',
      ),
      expect.any(Object),
    );

    // Open Type dropdown
    const typeTrigger = screen.getByRole('button', { name: /Type/i });
    fireEvent.click(typeTrigger);
    const popover = screen.getByRole('dialog', { name: 'Type' });

    // Zero-count type is disabled
    const checkboxes = within(popover).getAllByRole('checkbox');
    const zeroTypeCheckbox = checkboxes.find((cb) =>
      cb.closest('label')?.textContent?.includes('0'),
    );
    expect(zeroTypeCheckbox).toBeTruthy();
    expect((zeroTypeCheckbox as HTMLInputElement).disabled).toBe(true);

    // Select "Corrections uniquement" shortcut
    fireEvent.click(
      within(popover).getByRole('button', {
        name: tFr('auditShortcutCorrections'),
      }),
    );
    await waitFor(() => {
      expect(vi.mocked(apiGet)).toHaveBeenLastCalledWith(
        expect.stringContaining('shortcut=corrections_only'),
        expect.any(Object),
      );
    });

    // Personne filter
    const personSelect = screen.getByLabelText('Personne');
    fireEvent.change(personSelect, { target: { value: 'Alex Admin' } });
    await waitFor(() => {
      expect(vi.mocked(apiGet)).toHaveBeenLastCalledWith(
        expect.stringContaining('person=Alex+Admin'),
        expect.any(Object),
      );
    });

    // Period custom validation inside the shared FilterBar region
    const filterRegion = screen.getByRole('region', {
      name: tFr('overviewFilters'),
    });
    expect(
      within(filterRegion).getByText(tFr('overviewRefineList')),
    ).toBeTruthy();
    expect(filterRegion.textContent).toContain('1/1 affichées');
    expect(
      within(filterRegion).getByRole('button', {
        name: tFr('overviewResetFilters'),
      }),
    ).toBeTruthy();

    const periodSelect = within(filterRegion).getByLabelText('Période');
    fireEvent.change(periodSelect, { target: { value: 'custom' } });
    const fromInput = within(filterRegion).getByLabelText('Date de début');
    const toInput = within(filterRegion).getByLabelText('Date de fin');
    fireEvent.change(fromInput, { target: { value: '2026-12-10' } });
    fireEvent.change(toInput, { target: { value: '2026-12-05' } });
    expect(
      within(filterRegion).getByText(
        tFr('auditJournalCustomRangeInvalidMessage'),
      ),
    ).toBeTruthy();

    fireEvent.change(toInput, { target: { value: '2026-12-14' } });
    await waitFor(() => {
      expect(vi.mocked(apiGet)).toHaveBeenLastCalledWith(
        expect.stringContaining('period=custom'),
        expect.any(Object),
      );
      expect(vi.mocked(apiGet)).toHaveBeenLastCalledWith(
        expect.stringContaining('from=2026-12-10&to=2026-12-14'),
        expect.any(Object),
      );
    });
  });

  it('loads older actions using cursor pagination and never sends offset', async () => {
    vi.mocked(apiGet)
      .mockResolvedValueOnce(
        makeResponse({
          results: [makeEntry({ created_at: '2026-12-14T11:00:00Z' })],
          has_more: true,
          next_cursor: 'opaque-cursor-token',
        }),
      )
      .mockResolvedValueOnce(
        makeResponse({
          results: [makeEntry({ created_at: '2026-12-14T09:00:00Z' })],
          has_more: false,
          next_cursor: null,
        }),
      );

    render(
      <AuditJournalView
        activeOrganizationId={4}
        mode="admin"
        onOpenBoxByCode={vi.fn()}
        t={tFr}
        timeZone="Europe/Paris"
      />,
    );

    const loadOlderBtn = await screen.findByRole('button', {
      name: 'Afficher les actions plus anciennes',
    });
    fireEvent.click(loadOlderBtn);

    await waitFor(() => {
      expect(screen.getByText('2 actions')).toBeTruthy();
    });
    const secondCallUrl = vi.mocked(apiGet).mock.calls[1][0];
    expect(secondCallUrl).toContain('cursor=opaque-cursor-token');
    expect(secondCallUrl).not.toContain('offset=');
  });

  it('shows StaleDataBanner when a refresh fails while keeping previous rows visible', async () => {
    vi.mocked(apiGet)
      .mockResolvedValueOnce(makeResponse())
      .mockRejectedValueOnce(new Error('Network offline'));

    render(
      <AuditJournalView
        activeOrganizationId={4}
        mode="admin"
        onOpenBoxByCode={vi.fn()}
        t={tFr}
        timeZone="Europe/Paris"
      />,
    );

    await screen.findByText('1 action');
    const periodSelect = screen.getByLabelText('Période');
    fireEvent.change(periodSelect, { target: { value: '30d' } });

    await waitFor(() => {
      expect(screen.getByRole('alert')).toBeTruthy();
    });
    // Previous row remains visible
    expect(screen.getByText('JRN-AAA-1.001')).toBeTruthy();
  });

  it('renders personal journal modal without Personne filter and closes on button or box click', async () => {
    const onClose = vi.fn();
    const onOpenBoxByCode = vi.fn();
    vi.mocked(apiGet).mockResolvedValueOnce(
      makeResponse({ people: undefined }),
    );

    render(
      <PersonalJournalModal
        activeOrganizationId={4}
        organizationName="Aquarium de Paris"
        isOpen
        onClose={onClose}
        onOpenBoxByCode={onOpenBoxByCode}
        t={tFr}
      />,
    );

    await waitFor(() => {
      expect(vi.mocked(apiGet)).toHaveBeenCalledWith(
        expect.stringContaining('/api/profile/journal/?'),
        expect.any(Object),
      );
    });
    expect(screen.queryByLabelText('Personne')).toBeNull();
    expect(
      screen.getByRole('heading', {
        name: 'Mon journal d’activité à Aquarium de Paris',
      }),
    ).toBeTruthy();

    const boxLink = await screen.findByRole('link', { name: 'JRN-AAA-1.001' });
    fireEvent.click(boxLink);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onOpenBoxByCode).toHaveBeenCalledWith('JRN-AAA-1.001');

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Fermer' }));
    });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('debounces search input so a burst of keystrokes triggers one request with the final value', async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(apiGet).mockResolvedValue(makeResponse());

      render(
        <AuditJournalView
          activeOrganizationId={4}
          mode="admin"
          onOpenBoxByCode={vi.fn()}
          t={tFr}
          timeZone="Europe/Paris"
        />,
      );

      // Flush initial mount request
      await act(async () => {
        await Promise.resolve();
      });
      expect(vi.mocked(apiGet)).toHaveBeenCalledTimes(1);

      const searchInput = screen.getByLabelText(tFr('auditJournalSearchLabel'));

      // Rapid burst of keystrokes within the 250 ms debounce window
      fireEvent.change(searchInput, { target: { value: 'A' } });
      await act(async () => {
        vi.advanceTimersByTime(80);
      });
      fireEvent.change(searchInput, { target: { value: 'Au' } });
      await act(async () => {
        vi.advanceTimersByTime(80);
      });
      fireEvent.change(searchInput, { target: { value: 'Aur' } });
      await act(async () => {
        vi.advanceTimersByTime(80);
      });
      fireEvent.change(searchInput, { target: { value: 'Aurelia' } });

      // Nothing fired yet before debounce settles
      expect(vi.mocked(apiGet)).toHaveBeenCalledTimes(1);

      // Advance past debounce delay: exactly one request with the final value
      await act(async () => {
        vi.advanceTimersByTime(250);
        await Promise.resolve();
      });
      expect(vi.mocked(apiGet)).toHaveBeenCalledTimes(2);
      expect(vi.mocked(apiGet).mock.calls[1][0]).toContain('search=Aurelia');
    } finally {
      vi.useRealTimers();
    }
  });

  it('traps Tab and Shift+Tab inside PersonalJournalModal and restores focus to the Journal trigger on Escape', async () => {
    vi.mocked(apiGet).mockResolvedValue(makeResponse({ people: undefined }));

    render(<PersonalJournalModalHarness />);
    const trigger = screen.getByRole('button', { name: 'Journal' });
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    fireEvent.click(trigger);

    const dialog = screen.getByRole('dialog', {
      name: 'Mon journal d’activité à Aquarium de Paris',
    });
    const closeButton = within(dialog).getByRole('button', { name: 'Fermer' });
    expect(document.activeElement).toBe(closeButton);

    // Wait for journal row box link to render inside the dialog
    const lastFocusable = await within(dialog).findByRole('link', {
      name: 'JRN-AAA-1.001',
    });

    // Reverse Tab from first focusable element wraps to last focusable element
    fireEvent.keyDown(closeButton, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(lastFocusable);

    // Forward Tab from last focusable element wraps back to first focusable element
    fireEvent.keyDown(lastFocusable, { key: 'Tab', shiftKey: false });
    expect(document.activeElement).toBe(closeButton);

    // Escape closes the modal and restores focus to the Journal trigger
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(
      screen.queryByRole('dialog', {
        name: 'Mon journal d’activité à Aquarium de Paris',
      }),
    ).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('renders estimate state inline for entries, corrections, and legacy rows', async () => {
    vi.mocked(apiGet).mockResolvedValueOnce(
      makeResponse({
        results: [
          makeEntry({ details: { polypes: 8, polypes_estime: true } }),
          makeEntry({
            action_code: 'biological_measurement_corrected',
            details: {
              polypes: { before: 8, after: 8 },
              polypes_estime: { before: true, after: false },
            },
          }),
          makeEntry({
            action_code: 'biological_measurement_corrected',
            details: {
              polypes: { before: 8, after: 8 },
              polypes_estime: { before: false, after: true },
            },
          }),
          makeEntry({
            action_code: 'biological_measurement_corrected',
            details: {
              polypes: { before: 8, after: 8 },
              polypes_estime: { before: null, after: true },
            },
          }),
          makeEntry({ details: { polypes: 8 } }),
        ],
      }),
    );

    render(
      <AuditJournalView
        activeOrganizationId={4}
        mode="admin"
        onOpenBoxByCode={vi.fn()}
        t={tFr}
        timeZone="Europe/Paris"
      />,
    );

    const rows = await screen.findAllByRole('listitem');
    const estimated = tFr('auditEstimateSuffix');
    expect(rows[0].textContent).toContain(`Polypes 8 ${estimated}`);
    expect(rows[1].textContent).toContain(`Avant: 8 ${estimated}→Après: 8`);
    expect(rows[2].textContent).toContain(`Avant: 8→Après: 8 ${estimated}`);
    expect(rows[3].textContent).toContain(`Avant: 8→Après: 8 ${estimated}`);
    expect(rows[4].textContent).toContain('Polypes 8');
    expect(rows[4].textContent).not.toContain(estimated);
    expect(screen.queryByRole('button', { name: /comparison/i })).toBeNull();
  });

  it('distinguishes 0 from missing in both directions for change pairs', async () => {
    vi.mocked(apiGet).mockResolvedValueOnce(
      makeResponse({
        results: [
          makeEntry({
            created_at: '2026-12-14T11:00:00+00:00',
            action_code: 'biological_measurement_corrected',
            sentence_key: 'auditActionBiologicalMeasurementCorrectedText',
            details: {
              polypes: { before: 0, after: null },
              ephyrules: { before: null, after: 0 },
            },
            comparison: {
              available: true,
              before: { polypes: 0, ephyrules: null },
              after: { polypes: null, ephyrules: 0 },
            },
          }),
        ],
      }),
    );

    render(
      <AuditJournalView
        activeOrganizationId={4}
        mode="admin"
        onOpenBoxByCode={vi.fn()}
        t={tFr}
        timeZone="Europe/Paris"
      />,
    );

    const row = await screen.findByRole('listitem');
    const missingLabel = tFr('auditValueNotSpecified');

    // Inline facts line: 0 -> missing and missing -> 0
    expect(row.textContent).toContain(`Avant: 0→Après: ${missingLabel}`);
    expect(row.textContent).toContain(`Avant: ${missingLabel}→Après: 0`);
  });

  it('renders relative day headings, omits the summary sentence, uses the pre-PR177 row layout and slash-separated facts, and omits repeated field label for planned weekday changes', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-14T15:00:00+01:00'));
      vi.mocked(apiGet).mockResolvedValueOnce(
        makeResponse({
          total_count: 462,
          results: [
            makeEntry({
              created_at: '2026-12-14T13:15:00+01:00',
              action_code: 'box_planned_weekday_updated',
              group: 'boxes',
              sentence_key: 'auditActionBoxPlannedWeekdayUpdatedText',
              details: { planned_weekday: { before: null, after: 4 } },
              location: null,
            }),
            makeEntry({
              created_at: '2026-12-13T10:00:00+01:00',
              details: { polypes: 12, ephyrules: 3, salinite_psu: 15 },
              location: null,
            }),
            makeEntry({
              created_at: '2026-12-11T09:00:00+01:00',
            }),
          ],
        }),
      );

      render(
        <AuditJournalView
          activeOrganizationId={4}
          mode="admin"
          onOpenBoxByCode={vi.fn()}
          t={tFr}
          timeZone="Europe/Paris"
        />,
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      // Summary sentence is removed; FilterBar keeps the N/M count
      expect(
        screen.queryByText(/actions sur les 7 derniers jours/i),
      ).toBeNull();
      expect(
        screen.getByRole('region', { name: tFr('overviewFilters') })
          .textContent,
      ).toContain('3/462');

      // Reset button is always rendered and disabled when no filter is active
      const resetButton = screen.getByRole('button', {
        name: tFr('overviewResetFilters'),
      }) as HTMLButtonElement;
      expect(resetButton.disabled).toBe(true);

      const headings = screen.getAllByRole('heading', { level: 3 });
      expect(headings).toHaveLength(3);
      expect(headings[0].textContent).toContain(
        'Aujourd’hui, lundi 14 décembre',
      );
      expect(headings[1].textContent).toContain('Hier, dimanche 13 décembre');
      expect(headings[2].textContent).toContain('Vendredi 11 décembre');

      const rows = screen.getAllByRole('listitem');
      expect(rows[0].classList.contains('admin-audit-entry')).toBe(true);
      expect(
        rows[0].querySelector('strong.admin-audit-author')?.textContent,
      ).toBe('Mina Member');
      const detailsLine = rows[0].querySelector('p:not(.admin-audit-summary)');
      expect(detailsLine?.textContent).toContain('aucun jour');
      expect(detailsLine?.textContent).toContain('jeudi');
      expect(detailsLine?.textContent).not.toContain('Jour de relevé');

      // Slash-separated detail facts matching pre-PR177 AdminAuditSection
      expect(rows[1].textContent).toContain('Polypes 12');
      expect(rows[1].textContent).toContain('/Éphyrules 3');
      expect(rows[1].textContent).toContain('/Salinité (PSU) 15 PSU');
    } finally {
      vi.useRealTimers();
    }
  });

  it('moves focus into the Type popover on open, cycles Tab inside it, and returns focus to trigger on Escape', async () => {
    vi.mocked(apiGet).mockResolvedValueOnce(makeResponse());

    render(
      <AuditJournalView
        activeOrganizationId={4}
        mode="admin"
        onOpenBoxByCode={vi.fn()}
        t={tFr}
        timeZone="Europe/Paris"
      />,
    );

    await screen.findByRole('listitem');

    const trigger = screen.getByRole('button', { name: tFr('auditMetaType') });
    trigger.focus();
    fireEvent.click(trigger);

    const popover = screen.getByRole('dialog', { name: tFr('auditMetaType') });
    const focusables = Array.from(
      popover.querySelectorAll<HTMLElement>(
        'button:not(:disabled), input:not(:disabled)',
      ),
    );
    expect(focusables.length).toBeGreaterThan(1);
    expect(document.activeElement).toBe(focusables[0]);

    // Shift+Tab from first wraps to last
    fireEvent.keyDown(popover, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(focusables[focusables.length - 1]);

    // Tab from last wraps to first
    fireEvent.keyDown(popover, { key: 'Tab' });
    expect(document.activeElement).toBe(focusables[0]);

    // Escape closes popover and restores focus to trigger
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(
      screen.queryByRole('dialog', { name: tFr('auditMetaType') }),
    ).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it('resets loading/refreshing state when switching to an incomplete custom period while a request is pending', async () => {
    vi.mocked(apiGet)
      .mockResolvedValueOnce(makeResponse())
      .mockImplementationOnce(() => new Promise<JournalResponse>(() => {}));

    render(
      <AuditJournalView
        activeOrganizationId={4}
        mode="admin"
        onOpenBoxByCode={vi.fn()}
        t={tFr}
        timeZone="Europe/Paris"
      />,
    );

    await screen.findByRole('listitem');

    // Trigger a pending request (switch to 30d)
    const periodSelect = screen.getByLabelText(
      tFr('auditJournalFilterPeriod'),
    ) as HTMLSelectElement;
    fireEvent.change(periodSelect, { target: { value: '30d' } });
    await waitFor(() => {
      expect(document.querySelector('[aria-busy="true"]')).toBeTruthy();
    });

    // Switch to custom with empty dates before the 30d request resolves
    fireEvent.change(periodSelect, { target: { value: 'custom' } });
    await waitFor(() => {
      expect(document.querySelector('[aria-busy="true"]')).toBeNull();
    });
  });

  it('uses the 3-column personal row layout without author or white card wrapper, and formats French decimals with commas', async () => {
    vi.mocked(apiGet).mockResolvedValueOnce(
      makeResponse({
        results: [
          makeEntry({
            action_code: 'institution_temperature_thresholds_updated',
            group: 'environment',
            sentence_key:
              'auditActionInstitutionTemperatureThresholdsUpdatedText',
            facts: {},
            box: null,
            location: null,
            details: {
              temperature_watch_threshold_c: { before: '1.5', after: '1.9' },
              temperature_out_threshold_c: 0.5,
            },
          }),
        ],
      }),
    );

    const { container } = render(
      <AuditJournalView
        activeOrganizationId={4}
        mode="personal"
        onOpenBoxByCode={vi.fn()}
        t={tFr}
        timeZone="Europe/Paris"
      />,
    );

    const row = await screen.findByRole('listitem');
    expect(container.querySelector('.admin-audit-page-body')).toBeNull();
    expect(
      row.querySelector('article.admin-audit-row.is-personal'),
    ).toBeTruthy();
    expect(row.querySelector('.admin-audit-author')).toBeNull();
    expect(row.textContent).toContain('1,5');
    expect(row.textContent).toContain('1,9');
    expect(row.textContent).toContain('0,5 °C');
  });

  it.each(['admin', 'personal'] as const)(
    'shows older rows as recorded in the %s journal: action label with kept facts, or the recorded text',
    async (mode) => {
      vi.mocked(apiGet).mockResolvedValueOnce(
        makeResponse({
          results: [
            makeEntry({
              created_at: '2026-12-14T10:15:00+00:00',
              action_code: 'probe_location_assignment_created',
              group: 'environment',
              sentence_key: 'auditActionProbeLocationAssignmentCreatedText',
              sentence_facts_missing: true,
              facts: { probe: 'PRB-7' },
              details: { probe: 'PRB-7' },
              box: null,
              location: null,
              recorded_text: null,
            }),
            makeEntry({
              created_at: '2026-12-14T09:00:00+00:00',
              action_code: 'legacy_generic',
              group: 'references',
              sentence_key: 'auditActionLegacyGenericText',
              sentence_facts_missing: false,
              facts: {},
              details: {},
              box: null,
              location: null,
              recorded_text: 'Legacy widget archived for ***',
            }),
          ],
        }),
      );

      render(
        <AuditJournalView
          activeOrganizationId={4}
          mode={mode}
          onOpenBoxByCode={vi.fn()}
          t={tFr}
          timeZone="Europe/Paris"
        />,
      );

      const rows = await screen.findAllByRole('listitem');
      const [incomplete, unknown] = rows;
      const incompleteSummary = incomplete.querySelector(
        '.admin-audit-summary',
      );
      expect(incompleteSummary?.textContent).toBe('Sonde affectée');
      expect(incomplete.textContent).not.toContain('{');
      expect(incomplete.textContent).toContain('Sonde PRB-7');
      expect(incomplete.textContent).not.toContain('Texte enregistré');

      expect(unknown.querySelector('.admin-audit-summary')?.textContent).toBe(
        'Action enregistrée',
      );
      expect(within(unknown).getByText('Texte enregistré :')).toBeTruthy();
      expect(
        within(unknown).getByText('Legacy widget archived for ***'),
      ).toBeTruthy();
    },
  );

  it('wraps Administration > History rows inside the white .admin-audit-page-body card', async () => {
    vi.mocked(apiGet).mockResolvedValueOnce(makeResponse());

    const { container } = render(
      <AuditJournalView
        activeOrganizationId={4}
        mode="admin"
        onOpenBoxByCode={vi.fn()}
        t={tFr}
        timeZone="Europe/Paris"
      />,
    );

    await screen.findByRole('listitem');
    const card = container.querySelector('.admin-audit-page-body');
    expect(card).toBeTruthy();
    expect(card?.querySelector('.admin-audit-stream')).toBeTruthy();
  });

  it('shows badges and person cards for active members in admin journal and keeps plain text for former or unknown authors', async () => {
    vi.mocked(apiGet).mockResolvedValueOnce(
      makeResponse({
        results: [
          makeEntry({
            created_at: '2026-12-14T11:00:00+00:00',
            person: {
              name: 'Mina Member',
              photo_url: '/api/profile/photo/synthetic-mina/',
              member: {
                role: 'lab_technician',
                role_label: 'Technicien laboratoire',
                is_responsable: false,
                organization_name: 'Aquarium Démo',
              },
            },
          }),
          makeEntry({
            created_at: '2026-12-14T10:30:00+00:00',
            person: {
              name: 'Alex Admin',
              photo_url: null,
              member: {
                role: 'admin',
                role_label: 'Administrateur',
                is_responsable: true,
                organization_name: 'Aquarium Démo',
              },
            },
          }),
          makeEntry({
            created_at: '2026-12-14T09:30:00+00:00',
            person: { name: 'Finn Former', photo_url: null },
          }),
          makeEntry({
            created_at: '2026-12-14T09:00:00+00:00',
            person: { label_key: 'auditPersonUnknownAuthor', photo_url: null },
          }),
        ],
      }),
    );

    render(
      <AuditJournalView
        activeOrganizationId={4}
        mode="admin"
        onOpenBoxByCode={vi.fn()}
        t={tFr}
        timeZone="Europe/Paris"
      />,
    );

    const minaTrigger = await screen.findByRole('button', {
      name: 'Mina Member',
    });
    expect(minaTrigger.querySelector('img')?.getAttribute('src')).toBe(
      '/api/profile/photo/synthetic-mina/',
    );
    fireEvent.click(minaTrigger);
    const minaDialog = screen.getByRole('dialog', { name: 'Mina Member' });
    expect(minaDialog.querySelector('img')?.getAttribute('src')).toBe(
      '/api/profile/photo/synthetic-mina/',
    );
    expect(within(minaDialog).getByText('Technicien laboratoire')).toBeTruthy();
    expect(within(minaDialog).getByText('Aquarium Démo')).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(minaTrigger);

    const alexTrigger = screen.getByRole('button', { name: 'Alex Admin' });
    expect(alexTrigger.querySelector('img')).toBeNull();
    expect(alexTrigger.textContent).toContain('AA');
    fireEvent.click(alexTrigger);
    const alexDialog = screen.getByRole('dialog', { name: 'Alex Admin' });
    expect(within(alexDialog).getByText('Responsable')).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });

    // Former member and unknown author stay plain text with no button or photo.
    expect(screen.getByText('Finn Former')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Finn Former' })).toBeNull();
    expect(screen.getByText('Auteur inconnu')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Auteur inconnu' })).toBeNull();
  });
});
