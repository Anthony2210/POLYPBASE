import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { apiPatchMock } = vi.hoisted(() => ({
  apiPatchMock: vi.fn(),
}));

vi.mock('../api/client', () => ({
  ApiError: class ApiError extends Error {
    status: number;
    data: unknown;
    constructor(status: number, message: string, data: unknown = null) {
      super(message);
      this.status = status;
      this.data = data;
    }
  },
  apiPatch: apiPatchMock,
}));

import { ApiError } from '../api/client';
import { createTranslator } from '../i18n';
import type { SpeciesStrain } from '../utils/speciesCatalog';
import SpeciesStrainsPanel from './SpeciesStrainsPanel';
import StrainEditDialog from './StrainEditDialog';

const t = createTranslator('fr');

function makeStrain(overrides: Partial<SpeciesStrain> = {}): SpeciesStrain {
  return {
    id: 42,
    code: 'AUR-BRE-1',
    name: 'Souche Brest',
    strain_number: 1,
    active_box_count: 1,
    is_box_usable: true,
    is_owned: true,
    revision: 3,
    notes: 'Notes initiales',
    recorded_provenance_name: 'Brest',
    recorded_country_code: 'FR',
    translations: {
      fr: { name: 'Souche Brest', description: 'Description initiale' },
    },
    origin: {
      source_type: 'donation',
      event_date: '2026-03-14',
      description: '',
      origin_institution_name: 'Institut Marin',
      latitude: '0.000000',
      longitude: '0.000000',
      technique: '',
    },
    ...overrides,
  };
}

describe('StrainEditDialog', () => {
  beforeEach(() => {
    apiPatchMock.mockReset();
  });

  it('prefills fields including zero coordinates and submits PATCH with expected_revision', async () => {
    const user = userEvent.setup();
    const onSaved = vi.fn();
    const updated = makeStrain({ revision: 4, notes: 'Nouvelles notes' });
    apiPatchMock.mockResolvedValueOnce(updated);

    render(
      <StrainEditDialog
        speciesName="Aurelia aurita"
        strain={makeStrain()}
        language="fr"
        t={t}
        onClose={vi.fn()}
        onSaved={onSaved}
        onReload={vi.fn()}
      />,
    );

    expect(
      screen.getByRole('heading', { name: t('speciesStrainEdit') }),
    ).toBeTruthy();
    expect(
      (screen.getByLabelText(t('strainName')) as HTMLInputElement).value,
    ).toBe('Souche Brest');
    expect(
      (
        screen.getByLabelText(
          t('taxonomyDescriptionByLanguage'),
        ) as HTMLTextAreaElement
      ).value,
    ).toBe('Description initiale');
    expect(
      (screen.getByLabelText(t('strainDonorInstitution')) as HTMLInputElement)
        .value,
    ).toBe('Institut Marin');
    expect(
      (screen.getByLabelText(t('speciesStrainOriginDate')) as HTMLInputElement)
        .value,
    ).toBe('2026-03-14');
    // 0 coordinates stay "0.000000", never treated as empty.
    expect(
      (screen.getByLabelText(t('strainGpsLatitude')) as HTMLInputElement).value,
    ).toBe('0.000000');
    expect(
      (screen.getByLabelText(t('strainGpsLongitude')) as HTMLInputElement)
        .value,
    ).toBe('0.000000');
    expect(
      (screen.getByLabelText(t('auditMetaNotes')) as HTMLTextAreaElement).value,
    ).toBe('Notes initiales');

    const notesInput = screen.getByLabelText(t('auditMetaNotes'));
    await user.clear(notesInput);
    await user.type(notesInput, 'Nouvelles notes');

    await user.click(screen.getByRole('button', { name: t('commonSave') }));

    await waitFor(() => {
      expect(apiPatchMock).toHaveBeenCalledWith('/api/admin/strains/42/', {
        expected_revision: 3,
        language: 'fr',
        name: 'Souche Brest',
        description: 'Description initiale',
        acquisition_type: 'donation',
        donor_institution: 'Institut Marin',
        acquisition_date: '2026-03-14',
        latitude: '0.000000',
        longitude: '0.000000',
        notes: 'Nouvelles notes',
      });
    });
    expect(onSaved).toHaveBeenCalledWith(updated);
  });

  it('keeps zero distinct from empty and validates coordinate pairs', async () => {
    const user = userEvent.setup();
    render(
      <StrainEditDialog
        speciesName="Aurelia aurita"
        strain={makeStrain({
          origin: {
            source_type: 'field_collection',
            event_date: null,
            description: '',
            origin_institution_name: '',
            latitude: null,
            longitude: null,
            technique: '',
          },
        })}
        language="fr"
        t={t}
        onClose={vi.fn()}
        onSaved={vi.fn()}
        onReload={vi.fn()}
      />,
    );

    const latInput = screen.getByLabelText(
      t('strainGpsLatitude'),
    ) as HTMLInputElement;
    const lonInput = screen.getByLabelText(
      t('strainGpsLongitude'),
    ) as HTMLInputElement;
    expect(latInput.value).toBe('');
    expect(lonInput.value).toBe('');

    // Entering only 0 latitude requires longitude too (0 is a real value).
    await user.type(latInput, '0');
    await user.click(screen.getByRole('button', { name: t('commonSave') }));
    expect(apiPatchMock).not.toHaveBeenCalled();
    expect(lonInput.getAttribute('aria-invalid')).toBe('true');

    // Entering 0 longitude allows submit with "0" / "0".
    apiPatchMock.mockResolvedValueOnce(makeStrain({ revision: 4 }));
    await user.type(lonInput, '0');
    await user.click(screen.getByRole('button', { name: t('commonSave') }));

    await waitFor(() => {
      expect(apiPatchMock).toHaveBeenCalledWith(
        '/api/admin/strains/42/',
        expect.objectContaining({
          latitude: '0',
          longitude: '0',
          donor_institution: null,
        }),
      );
    });
  });

  it('shows saving state while request is pending and handles 409 stale_revision with reload', async () => {
    const user = userEvent.setup();
    const onReload = vi.fn();
    let rejectRequest!: (err: unknown) => void;
    apiPatchMock.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectRequest = reject;
        }),
    );

    render(
      <StrainEditDialog
        speciesName="Aurelia aurita"
        strain={makeStrain()}
        language="fr"
        t={t}
        onClose={vi.fn()}
        onSaved={vi.fn()}
        onReload={onReload}
      />,
    );

    await user.click(screen.getByRole('button', { name: t('commonSave') }));
    expect(screen.getByRole('dialog').getAttribute('aria-busy')).toBe('true');
    expect(
      (screen.getByRole('button', { name: t('saving') }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    rejectRequest(
      new ApiError(409, 'Conflict', { code: 'stale_revision', revision: 4 }),
    );

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(t('speciesStrainEditStale'));
    await user.click(screen.getByRole('button', { name: t('reloadAction') }));
    expect(onReload).toHaveBeenCalledTimes(1);
  });

  it('hides donor institution and sends null when acquisition type changes away from donation', async () => {
    const user = userEvent.setup();
    apiPatchMock.mockResolvedValueOnce(makeStrain({ revision: 4 }));

    render(
      <StrainEditDialog
        speciesName="Aurelia aurita"
        strain={makeStrain()}
        language="fr"
        t={t}
        onClose={vi.fn()}
        onSaved={vi.fn()}
        onReload={vi.fn()}
      />,
    );

    expect(screen.getByLabelText(t('strainDonorInstitution'))).toBeTruthy();
    await user.selectOptions(
      screen.getByLabelText(t('strainAcquisitionType')),
      'field_collection',
    );
    expect(screen.queryByLabelText(t('strainDonorInstitution'))).toBeNull();

    await user.click(screen.getByRole('button', { name: t('commonSave') }));
    await waitFor(() => {
      expect(apiPatchMock).toHaveBeenCalledWith(
        '/api/admin/strains/42/',
        expect.objectContaining({
          acquisition_type: 'field_collection',
          donor_institution: null,
        }),
      );
    });
  });
});

describe('SpeciesStrainsPanel edit button visibility', () => {
  it('shows Edit strain only for owned strains when onEditStrain is provided', async () => {
    const user = userEvent.setup();
    const onEditStrain = vi.fn();
    const owned = makeStrain({ id: 1, code: 'AUR-BRE-1', is_owned: true });
    const legacy = makeStrain({ id: 2, code: 'AUR-LEG-1', is_owned: false });

    const { rerender } = render(
      <SpeciesStrainsPanel
        strains={[owned, legacy]}
        boxes={[]}
        boxCollectionStatus="ready"
        onRetryBoxCollection={vi.fn()}
        organizationId={1}
        speciesName="Aurelia aurita"
        language="fr"
        onOpenBox={vi.fn()}
        onOpenZone={vi.fn()}
        onEditStrain={onEditStrain}
        t={t}
      />,
    );

    const buttons = screen.getAllByRole('button', {
      name: t('speciesStrainEdit'),
    });
    expect(buttons).toHaveLength(1);
    await user.click(buttons[0]);
    expect(onEditStrain).toHaveBeenCalledWith(owned);

    // Without onEditStrain (technician / reader), no edit button is rendered.
    rerender(
      <SpeciesStrainsPanel
        strains={[owned, legacy]}
        boxes={[]}
        boxCollectionStatus="ready"
        onRetryBoxCollection={vi.fn()}
        organizationId={1}
        speciesName="Aurelia aurita"
        language="fr"
        onOpenBox={vi.fn()}
        onOpenZone={vi.fn()}
        t={t}
      />,
    );
    expect(
      screen.queryByRole('button', { name: t('speciesStrainEdit') }),
    ).toBeNull();
  });
});
