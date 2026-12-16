import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../api/client', () => {
  // BoxTrackingPreview fetches only when opened; the static render stays offline.
  const contextSignal = new AbortController().signal;
  return {
    ApiError: class ApiError extends Error {},
    ApiResourceCancelledError: class ApiResourceCancelledError extends Error {},
    apiGet: vi.fn(async () => {
      throw new Error('not fetched in this test');
    }),
    apiGetResource: vi.fn(async () => {
      throw new Error('not fetched in this test');
    }),
    apiPost: vi.fn(async () => ({ count: 0, idempotent: false })),
    getOrganizationResourceSignal: () => contextSignal,
  };
});

vi.mock('../utils/qrLabels', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/qrLabels')>();
  return {
    ...actual,
    printQrLabels: vi.fn<typeof actual.printQrLabels>(async () => ({
      status: 'prepared',
    })),
  };
});

import { apiPost } from '../api/client';
import { createTranslator } from '../i18n';
import type { LabelBoxItem } from '../types';
import {
  buildQrLabelItem,
  printQrLabels,
  type QrLabelItem,
} from '../utils/qrLabels';
import { getLabelsViewLabels } from '../utils/presentationLabels';
import LabelsView from './LabelsView';

function makeBox(
  index: number,
  overrides: Partial<LabelBoxItem> = {},
): LabelBoxItem {
  const organization = { id: 1 };
  const species = { id: 1, scientific_name: 'Aurelia aurita' };
  const boxNumber = String(index).padStart(3, '0');
  return {
    id: index,
    global_code: `ATL-AAU-1.${boxNumber}`,
    local_code: `AAU-1.${boxNumber}`,
    status: 'active',
    organization,
    species,
    strain: {
      code: `AAU-ATL-${index}`,
      name: `Demo strain ${index}`,
    },
    thermal_zone: null,
    to_print: false,
    to_print_reason: null,
    ...overrides,
  };
}

function renderLabelsView({
  boxes = [makeBox(1), makeBox(2), makeBox(3)],
  qrLabelSelection = [] as QrLabelItem[],
  onRefreshLabels = vi.fn(),
} = {}) {
  const t = createTranslator('fr');
  const onAddQrLabel = vi.fn<(label: QrLabelItem) => void>();
  const onRemoveQrLabel = vi.fn<(labelId: number) => void>();
  const view = render(
    <LabelsView
      boxes={boxes}
      isLoading={false}
      labels={getLabelsViewLabels(t)}
      language="fr"
      onAddQrLabel={onAddQrLabel}
      onClearQrLabelSelection={() => {}}
      onRemoveQrLabel={onRemoveQrLabel}
      onOpenBox={() => {}}
      onRefreshLabels={onRefreshLabels}
      profile={{
        id: 1,
        email: 'labels@example.test',
        first_name: '',
        last_name: '',
        is_superuser: true,
        interface_language: 'fr',
        organizations: [],
        active_organization: null,
        memberships: [],
        available_languages: [],
      }}
      qrLabelSelection={qrLabelSelection}
      t={t}
    />,
  );
  return {
    view,
    onAddQrLabel,
    onRemoveQrLabel,
    onRefreshLabels,
    filterBar: view.container.querySelector('.label-filter-bar'),
    listHeader: view.container.querySelector('.label-list-header'),
    selectionBar: view.container.querySelector('.label-selection-bar'),
  };
}

function addButton() {
  return screen.getByRole('button', { name: /^(Ajouter|Aucun résultat)/ });
}

describe('LabelsView toolbar', () => {
  it('uses FilterBar with search, location, segmented to-print filter, and a list header with icon expand/collapse and ghost actions', () => {
    const { filterBar, listHeader, selectionBar } = renderLabelsView();

    expect(filterBar).toBeInstanceOf(HTMLElement);
    const withinFilters = within(filterBar as HTMLElement);
    expect(withinFilters.getByText('Rechercher et filtrer')).toBeInstanceOf(
      HTMLElement,
    );
    expect(withinFilters.getByText(/affichées/)).toBeInstanceOf(HTMLElement);
    const resetButton = withinFilters.getByRole('button', {
      name: 'Réinitialiser',
    }) as HTMLButtonElement;
    expect(resetButton.disabled).toBe(true);
    expect(
      withinFilters.getByRole('searchbox', { name: 'Rechercher une boîte' }),
    ).toBeInstanceOf(HTMLInputElement);
    expect(
      withinFilters.getByRole('combobox', { name: 'Emplacement' }),
    ).toBeInstanceOf(HTMLSelectElement);
    const toPrintGroup = withinFilters.getByRole('group', { name: 'Statut' });
    expect(
      within(toPrintGroup)
        .getByRole('button', { name: 'Toutes' })
        .getAttribute('aria-pressed'),
    ).toBe('true');
    expect(
      within(toPrintGroup)
        .getByRole('button', { name: 'À imprimer (0)' })
        .getAttribute('aria-pressed'),
    ).toBe('false');

    expect(listHeader).toBeInstanceOf(HTMLElement);
    const withinHeader = within(listHeader as HTMLElement);
    const speciesGroup = withinHeader.getByRole('group', {
      name: 'Groupes d’espèces',
    });
    const expandButton = within(speciesGroup).getByRole('button', {
      name: 'Tout déplier',
    }) as HTMLButtonElement;
    const collapseButton = within(speciesGroup).getByRole('button', {
      name: 'Tout replier',
    }) as HTMLButtonElement;
    expect(expandButton.disabled).toBe(false);
    expect(expandButton.getAttribute('title')).toBe('Tout déplier');
    expect(collapseButton.disabled).toBe(true);
    expect(collapseButton.getAttribute('title')).toBe('Tout replier');
    expect(
      withinHeader.getByRole('button', { name: 'Ajouter 3 résultats' }),
    ).toBeInstanceOf(HTMLButtonElement);
    const clearButton = withinHeader.getByRole('button', {
      name: 'Vider la liste',
    }) as HTMLButtonElement;
    expect(clearButton.disabled).toBe(true);

    expect(selectionBar).toBeInstanceOf(HTMLElement);
    const withinDock = within(selectionBar as HTMLElement);
    expect(
      withinDock.queryByRole('button', { name: 'Vider la liste' }),
    ).toBeNull();
    expect(
      (
        withinDock.getByRole('button', {
          name: 'Imprimer 0',
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
  });

  it('enables Reset when any filter is active and resets all filters without hiding controls', async () => {
    const { filterBar, listHeader } = renderLabelsView({
      boxes: [
        makeBox(1, { to_print: true, to_print_reason: 'new_box' }),
        makeBox(2),
      ],
    });
    const withinFilters = within(filterBar as HTMLElement);
    const resetButton = withinFilters.getByRole('button', {
      name: 'Réinitialiser',
    }) as HTMLButtonElement;
    expect(resetButton.disabled).toBe(true);

    await userEvent.type(
      withinFilters.getByRole('searchbox', { name: 'Rechercher une boîte' }),
      'zzz',
    );
    expect(resetButton.disabled).toBe(false);
    // Expand/collapse stays mounted and disabled when list is empty.
    const withinHeader = within(listHeader as HTMLElement);
    expect(
      (
        withinHeader.getByRole('button', {
          name: 'Tout déplier',
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(
      (
        withinHeader.getByRole('button', {
          name: 'Tout replier',
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);

    await userEvent.click(resetButton);
    expect(resetButton.disabled).toBe(true);
    expect(
      (
        withinFilters.getByRole('searchbox', {
          name: 'Rechercher une boîte',
        }) as HTMLInputElement
      ).value,
    ).toBe('');
  });

  it('counts only boxes that are not selected yet, with article-free copy', async () => {
    const { onAddQrLabel } = renderLabelsView({
      qrLabelSelection: [buildQrLabelItem(makeBox(1))],
    });

    const button = addButton();
    expect((button as HTMLButtonElement).disabled).toBe(false);
    expect(button.textContent).toContain('Ajouter 2 résultats');
    expect(button.textContent).not.toContain('Ajouter 1 résultat');
    const compact = button.querySelector('.label-add-results-compact');
    expect(compact?.textContent).toBe('Ajouter 2');

    await userEvent.click(button);
    expect(onAddQrLabel).toHaveBeenCalledTimes(2);
    const addedCodes = onAddQrLabel.mock.calls.map(
      (call) => (call[0] as QrLabelItem).globalCode,
    );
    expect(addedCodes).toEqual(['ATL-AAU-1.002', 'ATL-AAU-1.003']);
  });

  it('prints selected inactive boxes with current display names in the existing order', async () => {
    const active = makeBox(2);
    const previous = buildQrLabelItem(makeBox(1), '/existing-label.svg');
    const inactive = makeBox(1, {
      status: 'inactive',
      strain: { code: 'AAU-ATL-1', name: 'Renamed strain' },
    });
    renderLabelsView({
      boxes: [active, inactive, makeBox(4, { status: 'inactive' })],
      qrLabelSelection: [
        buildQrLabelItem(active),
        buildQrLabelItem(makeBox(3)),
        previous,
      ],
    });

    expect((addButton() as HTMLButtonElement).disabled).toBe(true);
    await userEvent.click(
      screen.getByRole('button', { name: /^Imprimer \d+$/ }),
    );
    expect(printQrLabels).toHaveBeenCalledWith(
      [{ ...previous, strainName: 'Renamed strain' }, buildQrLabelItem(active)],
      expect.any(Object),
    );
  });

  it('uses the singular copy for exactly one result', () => {
    renderLabelsView({ boxes: [makeBox(1)] });

    expect(addButton().textContent).toContain('Ajouter 1 résultat');
  });

  it('disables the add button and explains itself when everything is selected', () => {
    const boxes = [makeBox(1), makeBox(2)];
    renderLabelsView({
      boxes,
      qrLabelSelection: boxes.map((box) => buildQrLabelItem(box)),
    });

    const button = addButton();
    expect((button as HTMLButtonElement).disabled).toBe(true);
    expect(button.getAttribute('aria-label')).toBe('Aucun résultat à ajouter');
    expect(button.textContent).not.toContain('Ajouter 0');
    expect(button.textContent).toContain('Aucun résultat à ajouter');
  });

  it('disables the add button when the search matches nothing', async () => {
    renderLabelsView();

    await userEvent.type(
      screen.getByRole('searchbox', { name: 'Rechercher une boîte' }),
      'zzz',
    );

    const button = addButton();
    expect((button as HTMLButtonElement).disabled).toBe(true);
    expect(button.getAttribute('aria-label')).toBe('Aucun résultat à ajouter');
    expect(button.textContent).not.toContain('Ajouter 0');
    expect(
      screen.getByText(
        'Aucune boîte ne correspond à la recherche et à la zone choisies.',
      ),
    ).toBeInstanceOf(HTMLElement);
  });

  it('shows a positive empty state when all labels are up to date', async () => {
    renderLabelsView({ boxes: [makeBox(1)] });
    await userEvent.click(
      screen.getByRole('button', { name: 'À imprimer (0)' }),
    );
    expect(screen.getByText('Toutes les étiquettes sont à jour.')).toBeTruthy();
  });

  it('filters boxes awaiting print with a count and localized reasons', async () => {
    renderLabelsView({
      boxes: [
        makeBox(1, { to_print: true, to_print_reason: 'new_box' }),
        makeBox(2, { to_print: true, to_print_reason: 'code_changed' }),
        makeBox(3),
      ],
    });

    await userEvent.click(
      screen.getByRole('button', { name: 'À imprimer (2)' }),
    );
    await userEvent.click(
      screen.getByRole('button', { name: /Aurelia aurita/ }),
    );

    expect(screen.getByText('Jamais imprimée')).toBeInstanceOf(HTMLElement);
    expect(screen.getByText('Code changé')).toBeInstanceOf(HTMLElement);
    expect(screen.queryByText('Demo strain 3')).toBeNull();
  });
});

describe('LabelsView print confirmation', () => {
  it('asks after preparation and confirms every label with a UUID request', async () => {
    vi.mocked(apiPost).mockClear();
    const boxes = [
      makeBox(1, { to_print: true, to_print_reason: 'new_box' }),
      makeBox(2, { to_print: true, to_print_reason: 'code_changed' }),
    ];
    const { onRefreshLabels, onRemoveQrLabel } = renderLabelsView({
      boxes,
      qrLabelSelection: boxes.map((box) => buildQrLabelItem(box)),
    });

    await userEvent.click(
      screen.getByRole('button', { name: /^Imprimer \d+$/ }),
    );
    const dialog = await screen.findByRole('dialog', {
      name: /Les étiquettes sont-elles bien imprimées/,
    });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Oui' }));

    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith('/api/boxes/labels/printed/', {
        request_id: expect.stringMatching(
          /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
        ),
        box_ids: [1, 2],
      }),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(onRefreshLabels).toHaveBeenCalledTimes(1);
    expect(onRemoveQrLabel.mock.calls.map(([id]) => id)).toEqual([1, 2]);
    expect(
      screen.getByRole('button', { name: 'À imprimer (0)' }),
    ).toBeInstanceOf(HTMLButtonElement);
  });

  it('searches the exception list and confirms only the checked labels', async () => {
    vi.mocked(apiPost).mockClear();
    renderLabelsView({
      qrLabelSelection: [
        buildQrLabelItem(makeBox(1)),
        buildQrLabelItem(makeBox(2)),
        buildQrLabelItem(makeBox(3)),
      ],
    });

    await userEvent.click(
      screen.getByRole('button', { name: /^Imprimer \d+$/ }),
    );
    const question = await screen.findByRole('dialog', {
      name: /Les étiquettes sont-elles bien imprimées/,
    });
    expect(
      within(question).getByRole('button', { name: 'Oui, sauf…' }),
    ).toBeTruthy();
    await userEvent.click(
      within(question).getByRole('button', { name: 'Oui, sauf…' }),
    );
    const dialog = screen.getByRole('dialog', {
      name: 'Sélectionnez les étiquettes imprimées',
    });
    const checkboxes = within(dialog).getAllByRole('checkbox');
    expect(checkboxes).toHaveLength(3);
    expect(
      checkboxes.every((checkbox) => (checkbox as HTMLInputElement).checked),
    ).toBe(true);

    await userEvent.type(
      within(dialog).getByRole('searchbox', {
        name: 'Rechercher une étiquette',
      }),
      'Demo strain 2',
    );
    expect(within(dialog).getByText('ATL-AAU-1.002')).toBeInstanceOf(
      HTMLElement,
    );
    expect(within(dialog).queryByText('ATL-AAU-1.001')).toBeNull();
    await userEvent.click(
      within(dialog).getByRole('checkbox', { name: /ATL-AAU-1\.002/ }),
    );
    await userEvent.click(
      within(dialog).getByRole('button', { name: 'Confirmer la sélection' }),
    );

    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith('/api/boxes/labels/printed/', {
        request_id: expect.any(String),
        box_ids: [1, 3],
      }),
    );
  });

  it('does not send a request when every exception label is unchecked', async () => {
    vi.mocked(apiPost).mockClear();
    renderLabelsView({
      qrLabelSelection: [
        buildQrLabelItem(makeBox(1)),
        buildQrLabelItem(makeBox(2)),
      ],
    });

    await userEvent.click(
      screen.getByRole('button', { name: /^Imprimer \d+$/ }),
    );
    const question = await screen.findByRole('dialog', {
      name: /Les étiquettes sont-elles bien imprimées/,
    });
    await userEvent.click(
      within(question).getByRole('button', { name: 'Oui, sauf…' }),
    );
    const exceptions = screen.getByRole('dialog', {
      name: 'Sélectionnez les étiquettes imprimées',
    });
    await userEvent.click(
      within(exceptions).getByRole('checkbox', { name: /ATL-AAU-1\.001/ }),
    );
    await userEvent.click(
      within(exceptions).getByRole('checkbox', { name: /ATL-AAU-1\.002/ }),
    );
    await userEvent.click(
      within(exceptions).getByRole('button', {
        name: 'Confirmer la sélection',
      }),
    );

    expect(apiPost).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('offers only yes and no for exactly one label', async () => {
    renderLabelsView({ qrLabelSelection: [buildQrLabelItem(makeBox(1))] });
    await userEvent.click(
      screen.getByRole('button', { name: /^Imprimer \d+$/ }),
    );
    const dialog = await screen.findByRole('dialog', {
      name: /Les étiquettes sont-elles bien imprimées/,
    });
    expect(within(dialog).getByRole('button', { name: 'Oui' })).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Non' })).toBeTruthy();
    expect(
      within(dialog).queryByRole('button', { name: 'Oui, sauf…' }),
    ).toBeNull();
  });

  it('does not send a request when the user answers no', async () => {
    vi.mocked(apiPost).mockClear();
    renderLabelsView({ qrLabelSelection: [buildQrLabelItem(makeBox(1))] });

    await userEvent.click(
      screen.getByRole('button', { name: /^Imprimer \d+$/ }),
    );
    const dialog = await screen.findByRole('dialog', {
      name: /Les étiquettes sont-elles bien imprimées/,
    });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Non' }));

    expect(apiPost).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it.each([
    ['a preparation error', { status: 'failed', reason: 'preparation' }],
    ['a cancelled preparation', { status: 'cancelled' }],
  ] as const)('does not ask after %s', async (_description, result) => {
    vi.mocked(apiPost).mockClear();
    vi.mocked(printQrLabels).mockResolvedValueOnce(result);
    renderLabelsView({ qrLabelSelection: [buildQrLabelItem(makeBox(1))] });

    await userEvent.click(
      screen.getByRole('button', { name: /^Imprimer \d+$/ }),
    );

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(apiPost).not.toHaveBeenCalled();
  });

  it('shows an API error and reuses its request ID when retrying', async () => {
    vi.mocked(apiPost)
      .mockRejectedValueOnce(new Error('request failed'))
      .mockResolvedValueOnce({ count: 1, idempotent: false });
    renderLabelsView({ qrLabelSelection: [buildQrLabelItem(makeBox(1))] });

    await userEvent.click(
      screen.getByRole('button', { name: /^Imprimer \d+$/ }),
    );
    const dialog = await screen.findByRole('dialog', {
      name: /Les étiquettes sont-elles bien imprimées/,
    });
    const yes = within(dialog).getByRole('button', { name: 'Oui' });
    await userEvent.click(yes);
    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      'L’impression n’a pas pu être enregistrée. Réessayez.',
    );
    await userEvent.click(yes);

    await waitFor(() => expect(apiPost).toHaveBeenCalledTimes(2));
    const firstPayload = vi.mocked(apiPost).mock.calls[0][1] as {
      request_id: string;
    };
    const retryPayload = vi.mocked(apiPost).mock.calls[1][1] as {
      request_id: string;
    };
    expect(retryPayload.request_id).toBe(firstPayload.request_id);
  });
});
