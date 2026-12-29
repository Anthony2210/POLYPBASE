import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { apiGetMock, apiPostMock } = vi.hoisted(() => ({
  apiGetMock: vi.fn(),
  apiPostMock: vi.fn(),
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
  ApiResourceCancelledError: class ApiResourceCancelledError extends Error {},
  apiGet: apiGetMock,
  apiPost: apiPostMock,
}));

import { ApiError } from '../api/client';
import { createTranslator } from '../i18n';
import {
  type SpeciesCodeChangeApplied,
  type SpeciesCodeChangePreview,
  resetSpeciesCodeChangeAttemptStore,
  speciesCodeChangeStorageKey,
} from '../utils/speciesCodeChange';
import SpeciesCodeChangeDialog from './SpeciesCodeChangeDialog';

const t = createTranslator('fr');
const FP_1 = '1'.repeat(64);
const FP_2 = '2'.repeat(64);

function makePreview(
  overrides: Partial<SpeciesCodeChangePreview> = {},
): SpeciesCodeChangePreview {
  return {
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
        current_code: 'AAU-BRE-1',
        proposed_code: 'AUR-BRE-1',
        ownership: 'institution_owned',
        action: 'rename',
        reasons: [],
        box_count: 2,
      },
      {
        id: 12,
        current_code: 'AAU-KOB-2',
        proposed_code: 'AUR-KOB-2',
        ownership: 'institution_owned',
        action: 'rename',
        reasons: [],
        box_count: 1,
      },
    ],
    boxes: [
      {
        id: 101,
        strain_id: 11,
        status: 'active',
        current_local_id: 'AAU-BRE-1.001',
        proposed_local_id: 'AUR-BRE-1.001',
        previous_local_id: null,
        global_id: '11111111-1111-4111-8111-111111111111',
        is_merged_alias: false,
        action: 'rename',
        reasons: [],
      },
      {
        id: 102,
        strain_id: 11,
        status: 'inactive',
        current_local_id: 'AAU-BRE-1.002',
        proposed_local_id: null,
        previous_local_id: null,
        global_id: null,
        is_merged_alias: true,
        action: 'unchanged',
        reasons: ['merged_alias_retained'],
      },
      {
        id: 103,
        strain_id: 12,
        status: 'active',
        current_local_id: 'AAU-KOB-2.001',
        proposed_local_id: 'AUR-KOB-2.001',
        previous_local_id: null,
        global_id: '22222222-2222-4222-8222-222222222222',
        is_merged_alias: false,
        action: 'rename',
        reasons: [],
      },
    ],
    summary: {
      strains: 2,
      strains_to_rename: 2,
      strains_blocked: 0,
      strains_unchanged: 0,
      boxes: 3,
      boxes_to_rename: 2,
      boxes_blocked: 0,
      boxes_unchanged: 1,
      boxes_missing_global_id: 1,
      blockers: 0,
    },
    dependencies: [],
    plan_fingerprint: FP_1,
    advisory_only: true,
    revalidation_required: true,
    mutation_available: false,
    ...overrides,
  };
}

function makeApplied(
  overrides: Partial<SpeciesCodeChangeApplied> = {},
): SpeciesCodeChangeApplied {
  return {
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
    plan_fingerprint: FP_1,
    strains: [{ id: 11, old_code: 'AAU-BRE-1', new_code: 'AUR-BRE-1' }],
    boxes: [
      {
        id: 101,
        old_local_id: 'AAU-BRE-1.001',
        new_local_id: 'AUR-BRE-1.001',
      },
    ],
    retained_merged_box_ids: [102],
    replayed: false,
    ...overrides,
  };
}

describe('SpeciesCodeChangeDialog', () => {
  beforeEach(() => {
    apiGetMock.mockReset();
    apiPostMock.mockReset();
    resetSpeciesCodeChangeAttemptStore();
    window.sessionStorage.clear();
  });

  it('validates the 3-letter input, shows a feasible preview with folded box list, and confirms with fingerprint', async () => {
    const user = userEvent.setup();
    const onApplied = vi.fn();
    apiGetMock.mockResolvedValueOnce(makePreview());
    const applied = makeApplied();
    apiPostMock.mockResolvedValueOnce(applied);

    render(
      <SpeciesCodeChangeDialog
        organizationId={1}
        profileId={3}
        speciesName="Aurelia aurita"
        currentCode="AAU"
        t={t}
        onClose={vi.fn()}
        onApplied={onApplied}
        onReload={vi.fn()}
      />,
    );

    const input = screen.getByLabelText(
      t('speciesCodeChangeNewLabel'),
    ) as HTMLInputElement;
    expect(document.activeElement).toBe(input);
    expect(
      screen.queryByRole('button', {
        name: t('speciesCodeChangeConfirmAction'),
      }),
    ).toBeNull();

    // Empty submission -> required error, no request.
    await user.click(
      screen.getByRole('button', { name: t('speciesCodeChangePreviewAction') }),
    );
    expect(
      screen.getByText(t('speciesCodeChangeCodeRequiredError')),
    ).toBeTruthy();
    expect(apiGetMock).not.toHaveBeenCalled();

    // Invalid format -> format error, no request.
    await user.type(input, 'A1');
    await user.click(
      screen.getByRole('button', { name: t('speciesCodeChangePreviewAction') }),
    );
    expect(
      screen.getByText(t('speciesCodeChangeCodeFormatError')),
    ).toBeTruthy();
    expect(apiGetMock).not.toHaveBeenCalled();

    // Valid code -> read-only preview.
    await user.clear(input);
    await user.type(input, 'aur{Enter}');

    await waitFor(() => {
      expect(apiGetMock).toHaveBeenCalledWith(
        '/api/admin/institution-species/3/code-change-preview/?proposed_code=AUR',
        expect.objectContaining({ cache: 'no-store' }),
      );
    });

    // Plain summary, example, unchanged count, and 4 consequences.
    expect(screen.getByText('Changement prévu : AAU → AUR')).toBeTruthy();
    expect(
      screen.getByText('2 souches et 2 boîtes changeront de code.'),
    ).toBeTruthy();
    expect(
      screen.getByText('Exemple de boîte : AAU-BRE-1.001 → AUR-BRE-1.001'),
    ).toBeTruthy();
    expect(screen.getByText('Inchangés : 0 souches, 1 boîte.')).toBeTruthy();
    expect(
      screen.getByText(t('speciesCodeChangeConsequenceOldCodeText')),
    ).toBeTruthy();
    expect(
      screen.getByText(t('speciesCodeChangeConsequenceQrText')),
    ).toBeTruthy();
    expect(
      screen.getByText(t('speciesCodeChangeConsequenceRecordsText')),
    ).toBeTruthy();
    expect(
      screen.getByText(t('speciesCodeChangeConsequenceLabelsText')),
    ).toBeTruthy();

    // Box list is available but folded by default.
    const details = document.querySelector('details') as HTMLDetailsElement;
    expect(details).not.toBeNull();
    expect(details.open).toBe(false);
    await user.click(screen.getByText('Afficher les 3 boîtes'));
    expect(details.open).toBe(true);
    expect(screen.getByText('AAU-KOB-2.001')).toBeTruthy();
    expect(screen.getByText('AUR-KOB-2.001')).toBeTruthy();

    // Permanent-change notice sits next to the confirm button in the footer.
    const confirmButton = screen.getByRole('button', {
      name: t('speciesCodeChangeConfirmAction'),
    });
    expect(confirmButton.getAttribute('aria-describedby')).toBe(
      'species-code-change-permanent-notice',
    );
    expect(confirmButton.closest('footer')?.textContent).toContain(
      t('speciesCodeChangePermanentBoxesNotice'),
    );

    // Confirm sends exact fingerprint and valid UUID request_id.
    await user.click(confirmButton);
    await waitFor(() => {
      expect(apiPostMock).toHaveBeenCalledWith(
        '/api/admin/institution-species/3/code-change/',
        expect.objectContaining({
          proposed_code: 'AUR',
          expected_plan_fingerprint: FP_1,
          request_id: expect.stringMatching(
            /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
          ),
        }),
      );
    });
    expect(onApplied).toHaveBeenCalledWith(applied);
  });

  it('invalidates the preview as soon as the code input is edited', async () => {
    const user = userEvent.setup();
    apiGetMock.mockResolvedValueOnce(makePreview());

    render(
      <SpeciesCodeChangeDialog
        organizationId={1}
        profileId={3}
        speciesName="Aurelia aurita"
        currentCode="AAU"
        initialProposedCode="AUR"
        t={t}
        onClose={vi.fn()}
        onApplied={vi.fn()}
        onReload={vi.fn()}
      />,
    );

    expect(
      await screen.findByRole('button', {
        name: t('speciesCodeChangeConfirmAction'),
      }),
    ).toBeTruthy();

    const input = screen.getByLabelText(t('speciesCodeChangeNewLabel'));
    await user.type(input, '{Backspace}B');

    expect(
      screen.queryByRole('button', {
        name: t('speciesCodeChangeConfirmAction'),
      }),
    ).toBeNull();
    expect(screen.queryByText('Changement prévu : AAU → AUR')).toBeNull();
    expect(apiPostMock).not.toHaveBeenCalled();
  });

  it('renders blocked reasons with concerned codes, safe generic fallback for unknown codes, and no confirm button', async () => {
    apiGetMock.mockResolvedValueOnce(
      makePreview({
        feasible: false,
        blockers: [
          {
            code: 'code_assigned_in_institution',
            scientific_name: 'Cassiopea andromeda',
          },
          {
            code: 'box_local_id_collision',
            identifier: 'AUR-BRE-1.001',
            scope: 'this_institution',
          },
          {
            code: 'pr236_future_blocker_code',
            identifier: 'AUR-BRE-1.009',
          },
        ],
        warnings: [{ code: 'pr236_future_warning_code' }],
      }),
    );

    render(
      <SpeciesCodeChangeDialog
        organizationId={1}
        profileId={3}
        speciesName="Aurelia aurita"
        currentCode="AAU"
        initialProposedCode="AUR"
        t={t}
        onClose={vi.fn()}
        onApplied={vi.fn()}
        onReload={vi.fn()}
      />,
    );

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Cassiopea andromeda');
    expect(alert.textContent).toContain('AUR-BRE-1.001');
    expect(alert.textContent).toContain('AUR-BRE-1.009');
    expect(alert.textContent).not.toContain('pr236_future_blocker_code');
    expect(
      screen.getByText(t('speciesCodeChangeWarningUnknownWarning')),
    ).toBeTruthy();
    expect(
      screen.queryByRole('button', {
        name: t('speciesCodeChangeConfirmAction'),
      }),
    ).toBeNull();
  });

  it('on 409 plan_changed asks to review the new preview and never re-applies silently', async () => {
    const user = userEvent.setup();
    apiGetMock
      .mockResolvedValueOnce(makePreview({ plan_fingerprint: FP_1 }))
      .mockResolvedValueOnce(
        makePreview({
          plan_fingerprint: FP_2,
          summary: {
            ...makePreview().summary,
            boxes_to_rename: 3,
          },
        }),
      );
    apiPostMock
      .mockRejectedValueOnce(
        new ApiError(409, 'Conflict', {
          code: 'species_code_change_plan_changed',
        }),
      )
      .mockResolvedValueOnce(makeApplied({ plan_fingerprint: FP_2 }));

    render(
      <SpeciesCodeChangeDialog
        organizationId={1}
        profileId={3}
        speciesName="Aurelia aurita"
        currentCode="AAU"
        initialProposedCode="AUR"
        t={t}
        onClose={vi.fn()}
        onApplied={vi.fn()}
        onReload={vi.fn()}
      />,
    );

    await user.click(
      await screen.findByRole('button', {
        name: t('speciesCodeChangeConfirmAction'),
      }),
    );

    expect(
      await screen.findByText(t('speciesCodeChangePlanChangedError')),
    ).toBeTruthy();
    // Refreshed preview automatically, but POST was only called once (never re-applied silently).
    await waitFor(() => {
      expect(apiGetMock).toHaveBeenCalledTimes(2);
    });
    expect(apiPostMock).toHaveBeenCalledTimes(1);

    // Explicit second confirm sends the NEW fingerprint.
    await user.click(
      await screen.findByRole('button', {
        name: t('speciesCodeChangeConfirmAction'),
      }),
    );
    await waitFor(() => {
      expect(apiPostMock).toHaveBeenCalledTimes(2);
      expect(apiPostMock).toHaveBeenLastCalledWith(
        '/api/admin/institution-species/3/code-change/',
        expect.objectContaining({ expected_plan_fingerprint: FP_2 }),
      );
    });
  });

  it('on 409 busy informs the admin and allows explicit retry', async () => {
    const user = userEvent.setup();
    const onApplied = vi.fn();
    apiGetMock.mockResolvedValueOnce(makePreview());
    apiPostMock
      .mockRejectedValueOnce(
        new ApiError(409, 'Busy', { code: 'species_code_change_busy' }),
      )
      .mockResolvedValueOnce(makeApplied());

    render(
      <SpeciesCodeChangeDialog
        organizationId={1}
        profileId={3}
        speciesName="Aurelia aurita"
        currentCode="AAU"
        initialProposedCode="AUR"
        t={t}
        onClose={vi.fn()}
        onApplied={onApplied}
        onReload={vi.fn()}
      />,
    );

    await user.click(
      await screen.findByRole('button', {
        name: t('speciesCodeChangeConfirmAction'),
      }),
    );

    expect(
      await screen.findByText(t('speciesCodeChangeBusyError')),
    ).toBeTruthy();
    await user.click(screen.getByRole('button', { name: t('commonRetry') }));

    await waitFor(() => {
      expect(onApplied).toHaveBeenCalledTimes(1);
    });
  });

  it('records attempt before sending and replays the exact request_id and payload across dialog unmount/remount after a lost response', async () => {
    const user = userEvent.setup();
    const onApplied = vi.fn();
    const storageKey = speciesCodeChangeStorageKey(1, 3);
    let storedBeforeReject: string | null = null;

    apiGetMock.mockResolvedValueOnce(makePreview());
    apiPostMock.mockImplementationOnce(async () => {
      storedBeforeReject = window.sessionStorage.getItem(storageKey);
      throw new TypeError('Failed to fetch');
    });

    const { unmount } = render(
      <SpeciesCodeChangeDialog
        organizationId={1}
        profileId={3}
        speciesName="Aurelia aurita"
        currentCode="AAU"
        initialProposedCode="AUR"
        t={t}
        onClose={vi.fn()}
        onApplied={onApplied}
        onReload={vi.fn()}
      />,
    );

    await user.click(
      await screen.findByRole('button', {
        name: t('speciesCodeChangeConfirmAction'),
      }),
    );

    expect(
      await screen.findByRole('button', {
        name: t('speciesCodeChangeResendAction'),
      }),
    ).toBeTruthy();
    expect(storedBeforeReject).not.toBeNull();
    const firstPayload = apiPostMock.mock.calls[0][1] as {
      request_id: string;
      proposed_code: string;
      expected_plan_fingerprint: string;
    };

    // Simulate closing the dialog or resizing the window below 1024px (unmount)
    // and later reopening it (even after a full memory reset / reload).
    unmount();
    resetSpeciesCodeChangeAttemptStore();

    const replayedResult = makeApplied({
      request_id: firstPayload.request_id,
      replayed: true,
    });
    apiPostMock.mockResolvedValueOnce(replayedResult);

    render(
      <SpeciesCodeChangeDialog
        organizationId={1}
        profileId={3}
        speciesName="Aurelia aurita"
        currentCode="AAU"
        t={t}
        onClose={vi.fn()}
        onApplied={onApplied}
        onReload={vi.fn()}
      />,
    );

    const resend = screen.getByRole('button', {
      name: t('speciesCodeChangeResendAction'),
    });
    expect(
      (
        screen.getByLabelText(
          t('speciesCodeChangeNewLabel'),
        ) as HTMLInputElement
      ).disabled,
    ).toBe(true);
    await user.click(resend);

    await waitFor(() => {
      expect(apiPostMock).toHaveBeenCalledTimes(2);
      expect(apiPostMock).toHaveBeenLastCalledWith(
        '/api/admin/institution-species/3/code-change/',
        firstPayload,
      );
      expect(onApplied).toHaveBeenCalledWith(replayedResult);
    });
  });

  it('on 409 blocked from apply shows the returned blockers and removes confirm button', async () => {
    const user = userEvent.setup();
    apiGetMock.mockResolvedValueOnce(makePreview());
    apiPostMock.mockRejectedValueOnce(
      new ApiError(409, 'Blocked', {
        code: 'species_code_change_blocked',
        blockers: [
          {
            code: 'noncanonical_box_unsupported',
            box_id: 101,
          },
        ],
      }),
    );

    render(
      <SpeciesCodeChangeDialog
        organizationId={1}
        profileId={3}
        speciesName="Aurelia aurita"
        currentCode="AAU"
        initialProposedCode="AUR"
        t={t}
        onClose={vi.fn()}
        onApplied={vi.fn()}
        onReload={vi.fn()}
      />,
    );

    await user.click(
      await screen.findByRole('button', {
        name: t('speciesCodeChangeConfirmAction'),
      }),
    );

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('AAU-BRE-1.001');
    expect(
      screen.queryByRole('button', {
        name: t('speciesCodeChangeConfirmAction'),
      }),
    ).toBeNull();
  });

  it('shows forbidden message on 403 preview without offering confirm', async () => {
    apiGetMock.mockRejectedValueOnce(new ApiError(403, 'Forbidden'));

    render(
      <SpeciesCodeChangeDialog
        organizationId={1}
        profileId={3}
        speciesName="Aurelia aurita"
        currentCode="AAU"
        initialProposedCode="AUR"
        t={t}
        onClose={vi.fn()}
        onApplied={vi.fn()}
        onReload={vi.fn()}
      />,
    );

    expect(
      await screen.findByText(t('speciesCodeChangeForbidden')),
    ).toBeTruthy();
    expect(
      screen.queryByRole('button', {
        name: t('speciesCodeChangeConfirmAction'),
      }),
    ).toBeNull();
    expect(
      screen.queryByText(t('speciesCodeChangePermanentBoxesNotice')),
    ).toBeNull();
  });

  it('shows the permanent notice for strains-only renames and omits it when 0 strains and 0 boxes change', async () => {
    apiGetMock.mockResolvedValueOnce(
      makePreview({
        boxes: [],
        summary: {
          ...makePreview().summary,
          strains: 1,
          strains_to_rename: 1,
          boxes: 0,
          boxes_to_rename: 0,
          boxes_unchanged: 0,
        },
      }),
    );

    const first = render(
      <SpeciesCodeChangeDialog
        organizationId={1}
        profileId={3}
        speciesName="Aurelia aurita"
        currentCode="AAU"
        initialProposedCode="AUR"
        t={t}
        onClose={vi.fn()}
        onApplied={vi.fn()}
        onReload={vi.fn()}
      />,
    );

    const confirmStrains = await screen.findByRole('button', {
      name: t('speciesCodeChangeConfirmAction'),
    });
    expect(confirmStrains.closest('footer')?.textContent).toContain(
      t('speciesCodeChangePermanentStrainsNotice'),
    );
    first.unmount();

    apiGetMock.mockResolvedValueOnce(
      makePreview({
        strains: [],
        boxes: [],
        summary: {
          ...makePreview().summary,
          strains: 0,
          strains_to_rename: 0,
          boxes: 0,
          boxes_to_rename: 0,
          boxes_unchanged: 0,
        },
      }),
    );

    render(
      <SpeciesCodeChangeDialog
        organizationId={1}
        profileId={3}
        speciesName="Aurelia aurita"
        currentCode="AAU"
        initialProposedCode="AUR"
        t={t}
        onClose={vi.fn()}
        onApplied={vi.fn()}
        onReload={vi.fn()}
      />,
    );

    const confirmEmpty = await screen.findByRole('button', {
      name: t('speciesCodeChangeConfirmAction'),
    });
    expect(confirmEmpty.getAttribute('aria-describedby')).toBeNull();
    expect(
      screen.queryByText(t('speciesCodeChangePermanentBoxesNotice')),
    ).toBeNull();
    expect(
      screen.queryByText(t('speciesCodeChangePermanentStrainsNotice')),
    ).toBeNull();
  });
});
