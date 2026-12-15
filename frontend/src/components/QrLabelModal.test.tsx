import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../api/client', () => {
  // A pending fetch keeps the render static: the label images stay without a
  // source and the hidden print sheet keeps its fallback branch.
  const pending = () => new Promise<string>(() => {});
  const contextSignal = new AbortController().signal;
  return {
    ApiError: class ApiError extends Error {},
    ApiResourceCancelledError: class ApiResourceCancelledError extends Error {},
    apiGetResource: vi.fn(pending),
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

import userEvent from '@testing-library/user-event';
import { createTranslator, type Translator } from '../i18n';
import { getLabelPrintConfirmationCopy } from '../utils/presentationLabels';
import { printQrLabels } from '../utils/qrLabels';
import type { BoxItem } from '../types';
import QrLabelModal from './QrLabelModal';

function modalLabels(t: Translator) {
  return {
    addToSelection: t('qrLabelAddToSelection'),
    alreadySelected: t('qrLabelAlreadySelected'),
    close: t('close'),
    physicalPreview: t('qrLabelPhysicalPreview'),
    print: t('print'),
    printConfirmation: getLabelPrintConfirmationCopy(t),
    qrCode: t('qrCode'),
    qrLabelImagePreparationFailed: t('qrLabelImagePreparationFailed'),
    qrLabelPopupBlocked: t('qrLabelPopupBlocked'),
    qrLabelPreparing: t('qrLabelPreparing'),
    qrLabelPreparationFailed: t('qrLabelPreparationFailed'),
    qrLabelQrUnavailable: t('qrLabelQrUnavailable'),
    qrLabelResourceUnavailable: t('qrLabelResourceUnavailable'),
    retryLabels: t('commonTryAgain'),
    qrLabelStrainNameTooLong: t('qrLabelStrainNameTooLong'),
    qrLabelStrainNameTooLongBatch: t('qrLabelStrainNameTooLongBatch'),
    selectionCount: (count: number) =>
      count === 1 ? t('qrLabelSelectedSingular') : t('qrLabelSelectedPlural'),
    title: t('qrLabelTitle'),
    viewSelection: t('qrLabelViewSelection'),
  };
}

function makeBox(overrides: Partial<BoxItem> = {}): BoxItem {
  const organization = { id: 1, name: 'Demo Lab', slug: 'demo-lab' };
  const species = {
    id: 1,
    scientific_name: 'Aurelia aurita',
    common_name: '',
    genus_species_code: 'AAU',
  };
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
    thermal_zone: { id: 2, name: 'Zone 15' },
    entered_on: '2026-11-27',
    current_location_started_at: null,
    latest_measurement: null,
    current_polyp_state: {
      polyp_count: 12,
      revision: 'demo',
      source: null,
    },
    latest_salinity_psu: null,
    ...overrides,
  } as BoxItem;
}

function renderModal(
  language: 'fr' | 'en',
  box: BoxItem,
  onConfirmPrintedLabels = vi.fn(
    async (_boxIds: number[], _requestId: string) => true,
  ),
) {
  const t = createTranslator(language);
  return render(
    <QrLabelModal
      box={box}
      labels={modalLabels(t)}
      onAddToSelection={() => {}}
      onClose={() => {}}
      onViewSelection={() => {}}
      onConfirmPrintedLabels={onConfirmPrintedLabels}
      qrImageUrl="/boites/17/qr.svg"
      selectedLabels={[]}
    />,
  );
}

describe('QrLabelModal', () => {
  it('shows the on-screen preview in the rotation wrapper, without a scan QR', () => {
    renderModal('fr', makeBox());

    const dialog = screen.getByRole('dialog', { name: 'Étiquette QR code' });
    const preview = dialog.querySelector('.qr-label-modal-preview');
    expect(preview).toBeInstanceOf(HTMLElement);
    const frame = preview?.querySelector('.qr-label-print-frame');
    expect(frame).toBeInstanceOf(HTMLElement);
    expect(frame?.getAttribute('role')).toBe('img');
    expect(frame?.getAttribute('aria-label')).toBe(
      'Étiquette physique 41 × 28 mm',
    );
    expect(
      (frame as HTMLElement)?.style.getPropertyValue('--label-preview-ratio'),
    ).toBe('41 / 28');
    expect(frame?.querySelector('.qr-label--label')).toBeInstanceOf(
      HTMLElement,
    );
    expect(
      dialog.querySelector('.utility-qr-scan, .qr-label--preview'),
    ).toBeNull();
  });

  it('asks for confirmation after a prepared individual label print', async () => {
    vi.mocked(printQrLabels).mockResolvedValueOnce({ status: 'prepared' });
    const onConfirmPrintedLabels = vi.fn(async () => true);
    renderModal('fr', makeBox(), onConfirmPrintedLabels);

    await userEvent.click(screen.getByRole('button', { name: 'Imprimer' }));
    const confirmation = await screen.findByRole('dialog', {
      name: /Les étiquettes sont-elles bien imprimées/,
    });
    expect(
      within(confirmation).queryByRole('button', { name: 'Oui, sauf…' }),
    ).toBeNull();
    await userEvent.click(
      within(confirmation).getByRole('button', { name: 'Oui' }),
    );

    expect(onConfirmPrintedLabels).toHaveBeenCalledWith(
      [17],
      expect.stringMatching(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      ),
    );
  });

  it('keeps Escape and Tab ownership in the nested print confirmation', async () => {
    const user = userEvent.setup();
    vi.mocked(printQrLabels).mockResolvedValueOnce({ status: 'prepared' });
    const onClose = vi.fn();
    const t = createTranslator('fr');
    render(
      <QrLabelModal
        box={makeBox()}
        labels={modalLabels(t)}
        onAddToSelection={() => {}}
        onClose={onClose}
        onViewSelection={() => {}}
        onConfirmPrintedLabels={vi.fn(async () => true)}
        qrImageUrl="/boites/17/qr.svg"
        selectedLabels={[]}
      />,
    );
    await user.click(screen.getByRole('button', { name: 'Imprimer' }));
    const confirmation = await screen.findByRole('dialog', {
      name: /Les étiquettes sont-elles bien imprimées/,
    });
    const buttons = within(confirmation).getAllByRole('button');
    buttons[buttons.length - 1].focus();
    await user.tab();
    expect(document.activeElement).toBe(buttons[0]);

    await user.keyboard('{Escape}');
    expect(
      screen.queryByRole('dialog', {
        name: /Les étiquettes sont-elles bien imprimées/,
      }),
    ).toBeNull();
    expect(
      screen.getByRole('dialog', { name: 'Étiquette QR code' }),
    ).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
  });

  it.each([
    ['cancelled', { status: 'cancelled' }],
    ['failed', { status: 'failed', reason: 'preparation' }],
  ] as const)(
    'does not ask after a %s individual print',
    async (_case, result) => {
      vi.mocked(printQrLabels).mockResolvedValueOnce(result);
      renderModal('fr', makeBox());

      await userEvent.click(screen.getByRole('button', { name: 'Imprimer' }));

      expect(
        screen.queryByRole('dialog', {
          name: /Les étiquettes sont-elles bien imprimées/,
        }),
      ).toBeNull();
    },
  );

  it('keeps the hidden print sheet separate from the rotated preview', () => {
    renderModal('en', makeBox());

    const physical = document.querySelector('.utility-qr-physical');
    expect(physical?.getAttribute('aria-hidden')).toBe('true');
    const sheet = physical?.querySelector('.qr-label-print-sheet');
    expect(sheet).toBeInstanceOf(HTMLElement);
    expect(sheet?.textContent).toContain('ATL-AAU-1.001');
    // The rotated preview and the print sheet are siblings: rotating the
    // screen preview cannot touch the print path.
    expect(
      document.querySelector('.qr-label-modal-preview .qr-label-print-sheet'),
    ).toBeNull();
    expect(screen.getAllByRole('button', { name: 'Print' })).toHaveLength(1);
  });
});
