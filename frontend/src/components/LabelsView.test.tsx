import { render, screen, within } from '@testing-library/react';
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
    apiPost: vi.fn(),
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
    ...overrides,
  };
}

function renderLabelsView({
  boxes = [makeBox(1), makeBox(2), makeBox(3)],
  qrLabelSelection = [] as QrLabelItem[],
} = {}) {
  const t = createTranslator('fr');
  const onAddQrLabel = vi.fn<(label: QrLabelItem) => void>();
  const view = render(
    <LabelsView
      boxes={boxes}
      isLoading={false}
      labels={getLabelsViewLabels(t)}
      language="fr"
      onAddQrLabel={onAddQrLabel}
      onClearQrLabelSelection={() => {}}
      onRemoveQrLabel={() => {}}
      onOpenBox={() => {}}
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
    toolbar: view.container.querySelector('.profile-label-toolbar'),
  };
}

function addButton() {
  return screen.getByRole('button', { name: /^(Ajouter|Aucun résultat)/ });
}

describe('LabelsView toolbar', () => {
  it('gathers search, zone filter, add and expand controls in one toolbar', () => {
    const { toolbar } = renderLabelsView();

    expect(toolbar).toBeInstanceOf(HTMLElement);
    const withinToolbar = within(toolbar as HTMLElement);
    expect(
      withinToolbar.getByRole('searchbox', { name: 'Rechercher une boîte' }),
    ).toBeInstanceOf(HTMLInputElement);
    expect(
      withinToolbar.getByRole('combobox', { name: 'Emplacement' }),
    ).toBeInstanceOf(HTMLSelectElement);
    expect(
      withinToolbar.getByRole('button', { name: 'Ajouter 3 résultats' }),
    ).toBeInstanceOf(HTMLButtonElement);
    const speciesGroup = withinToolbar.getByRole('group', {
      name: 'Groupes d’espèces',
    });
    expect(
      (
        within(speciesGroup).getByRole('button', {
          name: 'Tout déplier',
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(false);
    expect(
      (
        within(speciesGroup).getByRole('button', {
          name: 'Tout replier',
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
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
    await userEvent.click(screen.getByRole('button', { name: /imprimer/i }));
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
});
