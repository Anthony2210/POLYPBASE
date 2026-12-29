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
        box_count: 3,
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
      {
        id: 13,
        current_code: 'AAU-NIC-3',
        proposed_code: 'AUR-NIC-3',
        ownership: 'institution_owned',
        action: 'rename',
        reasons: [],
        box_count: 0,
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
        status: 'active',
        current_local_id: 'AAU-BRE-1.002',
        proposed_local_id: 'AUR-BRE-1.002',
        previous_local_id: null,
        global_id: '22222222-2222-4222-8222-222222222222',
        is_merged_alias: false,
        action: 'rename',
        reasons: [],
      },
      {
        id: 103,
        strain_id: 11,
        status: 'inactive',
        current_local_id: 'AAU-BRE-1.003',
        proposed_local_id: 'AUR-BRE-1.003',
        previous_local_id: null,
        global_id: '33333333-3333-4333-8333-333333333333',
        is_merged_alias: false,
        action: 'rename',
        reasons: [],
      },
      {
        id: 104,
        strain_id: 12,
        status: 'active',
        current_local_id: 'AAU-KOB-2.001',
        proposed_local_id: 'AUR-KOB-2.001',
        previous_local_id: null,
        global_id: '44444444-4444-4444-8444-444444444444',
        is_merged_alias: false,
        action: 'rename',
        reasons: [],
      },
    ],
    summary: {
      strains: 3,
      strains_to_rename: 3,
      strains_blocked: 0,
      strains_unchanged: 0,
      boxes: 4,
      boxes_to_rename: 4,
      boxes_blocked: 0,
      boxes_unchanged: 0,
      boxes_missing_global_id: 0,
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
    retained_merged_box_ids: [],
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

  it('auto-loads preview on 3 valid letters without a Preview button, shows up to 4 boxes with toggle, and confirms with fingerprint', async () => {
    const user = userEvent.setup();
    const onApplied = vi.fn();
    const fiveBoxesPreview = makePreview({
      boxes: [
        ...makePreview().boxes,
        {
          id: 105,
          strain_id: 12,
          status: 'active',
          current_local_id: 'AAU-KOB-2.002',
          proposed_local_id: 'AUR-KOB-2.002',
          previous_local_id: null,
          global_id: '55555555-5555-4555-8555-555555555555',
          is_merged_alias: false,
          action: 'rename',
          reasons: [],
        },
      ],
      summary: {
        ...makePreview().summary,
        boxes: 5,
        boxes_to_rename: 5,
      },
    });
    apiGetMock.mockResolvedValueOnce(fiveBoxesPreview);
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

    const dialog = screen.getByRole('dialog', {
      name: t('speciesCodeChangeAction'),
    });
    expect(dialog.textContent).toContain('Aurelia aurita');
    expect(dialog.textContent).not.toContain('(AAU)');
    expect(screen.queryByRole('button', { name: /Prévisualiser/i })).toBeNull();

    const input = screen.getByLabelText(
      t('speciesCodeChangeNewLabel'),
    ) as HTMLInputElement;
    expect(document.activeElement).toBe(input);

    const confirmButton = screen.getByRole('button', {
      name: t('speciesCodeChangeAction'),
    }) as HTMLButtonElement;
    expect(confirmButton.disabled).toBe(true);
    expect(screen.getByRole('button', { name: t('cancel') })).toBeTruthy();

    // Non-letter character shows format error and does not call the API.
    await user.type(input, 'A1');
    expect(
      screen.getByText(t('speciesCodeChangeCodeFormatError')),
    ).toBeTruthy();
    expect(apiGetMock).not.toHaveBeenCalled();

    // 2 valid letters do not trigger preview yet.
    await user.clear(input);
    await user.type(input, 'au');
    expect(apiGetMock).not.toHaveBeenCalled();

    // 3rd valid letter automatically triggers read-only preview.
    await user.type(input, 'r');
    await waitFor(() => {
      expect(apiGetMock).toHaveBeenCalledWith(
        '/api/admin/institution-species/3/code-change-preview/?proposed_code=AUR',
        expect.objectContaining({ cache: 'no-store' }),
      );
    });

    expect(
      await screen.findByText('5 boîtes et 3 souches changent de code'),
    ).toBeTruthy();
    expect(screen.getByText('AAU-BRE-1.001')).toBeTruthy();
    expect(screen.getByText('AUR-BRE-1.001')).toBeTruthy();
    expect(screen.getByText('AAU-KOB-2.001')).toBeTruthy();
    // 5th box is folded behind "Voir les 5 boîtes".
    expect(screen.queryByText('AAU-KOB-2.002')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Voir les 5 boîtes' }));
    expect(screen.getByText('AAU-KOB-2.002')).toBeTruthy();
    expect(screen.getByText('AUR-KOB-2.002')).toBeTruthy();
    await user.click(
      screen.getByRole('button', { name: t('boxHeaderNoteShowLess') }),
    );
    expect(screen.queryByText('AAU-KOB-2.002')).toBeNull();

    // Plain grey permanent line is shown and linked via aria-describedby.
    expect(
      screen.getByText(t('speciesCodeChangePermanentBoxesNotice')),
    ).toBeTruthy();
    expect(confirmButton.disabled).toBe(false);
    expect(confirmButton.getAttribute('aria-describedby')).toBe(
      'species-code-change-permanent-notice',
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

  it('cancels stale preview requests and ignores late responses during fast typing', async () => {
    const user = userEvent.setup();
    let resolveFirst!: (value: SpeciesCodeChangePreview) => void;
    let firstSignal: AbortSignal | undefined;
    let resolveSecond!: (value: SpeciesCodeChangePreview) => void;

    apiGetMock
      .mockImplementationOnce(
        (_path: string, options?: { signal?: AbortSignal }) => {
          firstSignal = options?.signal;
          return new Promise<SpeciesCodeChangePreview>((resolve) => {
            resolveFirst = resolve;
          });
        },
      )
      .mockImplementationOnce(
        () =>
          new Promise<SpeciesCodeChangePreview>((resolve) => {
            resolveSecond = resolve;
          }),
      );

    render(
      <SpeciesCodeChangeDialog
        organizationId={1}
        profileId={3}
        speciesName="Aurelia aurita"
        currentCode="AAU"
        t={t}
        onClose={vi.fn()}
        onApplied={vi.fn()}
        onReload={vi.fn()}
      />,
    );

    const input = screen.getByLabelText(t('speciesCodeChangeNewLabel'));
    await user.type(input, 'AUR');
    expect(apiGetMock).toHaveBeenCalledTimes(1);
    expect(firstSignal?.aborted).toBe(false);

    // Edit immediately while first request is still pending.
    await user.clear(input);
    expect(firstSignal?.aborted).toBe(true);
    await user.type(input, 'DEF');
    expect(apiGetMock).toHaveBeenCalledTimes(2);

    // Late resolution from the first request must be ignored.
    resolveFirst(
      makePreview({
        proposed_code: 'AUR',
        summary: { ...makePreview().summary, boxes_to_rename: 1 },
      }),
    );
    await Promise.resolve();
    expect(screen.queryByText(/1 boîte et 3 souches/)).toBeNull();

    // Second request resolves and renders.
    resolveSecond(makePreview({ proposed_code: 'DEF' }));
    expect(
      await screen.findByText('4 boîtes et 3 souches changent de code'),
    ).toBeTruthy();
  });

  it('invalidates the preview and disables confirm as soon as the code input is edited', async () => {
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

    const confirmButton = screen.getByRole('button', {
      name: t('speciesCodeChangeAction'),
    }) as HTMLButtonElement;
    await waitFor(() => expect(confirmButton.disabled).toBe(false));

    const input = screen.getByLabelText(t('speciesCodeChangeNewLabel'));
    await user.type(input, '{Backspace}');

    expect(confirmButton.disabled).toBe(true);
    expect(
      screen.queryByText('4 boîtes et 3 souches changent de code'),
    ).toBeNull();
    expect(apiPostMock).not.toHaveBeenCalled();
  });

  it('renders short red blocked text with concerned codes, safe generic fallback for unknown codes, and disabled confirm button', async () => {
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
      }),
    );

    render(
      <SpeciesCodeChangeDialog
        organizationId={1}
        profileId={3}
        speciesName="Aurelia aurita"
        currentCode="AAU"
        initialProposedCode="CAN"
        t={t}
        onClose={vi.fn()}
        onApplied={vi.fn()}
        onReload={vi.fn()}
      />,
    );

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(
      'Déjà utilisé par Cassiopea andromeda.',
    );
    expect(alert.textContent).toContain('AUR-BRE-1.001');
    expect(alert.textContent).toContain('AUR-BRE-1.009');
    expect(alert.textContent).not.toContain('pr236_future_blocker_code');
    const confirmButton = screen.getByRole('button', {
      name: t('speciesCodeChangeAction'),
    }) as HTMLButtonElement;
    expect(confirmButton.disabled).toBe(true);
  });

  it('shows safe generic text for unknown warnings on a feasible preview', async () => {
    apiGetMock.mockResolvedValueOnce(
      makePreview({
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

    expect(
      await screen.findByText(t('speciesCodeChangeWarningUnknownWarning')),
    ).toBeTruthy();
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

    const confirmButton = screen.getByRole('button', {
      name: t('speciesCodeChangeAction'),
    }) as HTMLButtonElement;
    await waitFor(() => expect(confirmButton.disabled).toBe(false));
    await user.click(confirmButton);

    expect(
      await screen.findByText(t('speciesCodeChangePlanChangedError')),
    ).toBeTruthy();
    await waitFor(() => {
      expect(apiGetMock).toHaveBeenCalledTimes(2);
    });
    expect(apiPostMock).toHaveBeenCalledTimes(1);

    await waitFor(() => expect(confirmButton.disabled).toBe(false));
    await user.click(confirmButton);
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

    const confirmButton = screen.getByRole('button', {
      name: t('speciesCodeChangeAction'),
    }) as HTMLButtonElement;
    await waitFor(() => expect(confirmButton.disabled).toBe(false));
    await user.click(confirmButton);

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

    const confirmButton = screen.getByRole('button', {
      name: t('speciesCodeChangeAction'),
    }) as HTMLButtonElement;
    await waitFor(() => expect(confirmButton.disabled).toBe(false));
    await user.click(confirmButton);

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

    // Simulate closing the dialog or resizing below 1024px (unmount), then reopening.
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

  it('on 409 blocked from apply shows the returned blockers and disables confirm button', async () => {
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

    const confirmButton = screen.getByRole('button', {
      name: t('speciesCodeChangeAction'),
    }) as HTMLButtonElement;
    await waitFor(() => expect(confirmButton.disabled).toBe(false));
    await user.click(confirmButton);

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('AAU-BRE-1.001');
    expect(confirmButton.disabled).toBe(true);
  });

  it('shows forbidden message on 403 preview and keeps confirm disabled', async () => {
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
    const confirmButton = screen.getByRole('button', {
      name: t('speciesCodeChangeAction'),
    }) as HTMLButtonElement;
    expect(confirmButton.disabled).toBe(true);
    expect(
      screen.queryByText(t('speciesCodeChangePermanentBoxesNotice')),
    ).toBeNull();
  });

  it('adapts summary and permanent notice for strains-only and 0-strain/0-box renames', async () => {
    apiGetMock.mockResolvedValueOnce(
      makePreview({
        strains: [makePreview().strains[0]],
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

    expect(await screen.findByText('1 souche change de code')).toBeTruthy();
    expect(screen.getByText('AAU-BRE-1')).toBeTruthy();
    expect(screen.getByText('AUR-BRE-1')).toBeTruthy();
    expect(
      screen.getByText(t('speciesCodeChangePermanentStrainsNotice')),
    ).toBeTruthy();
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

    expect(
      await screen.findByText(t('speciesCodeChangeRenameNoneSummary')),
    ).toBeTruthy();
    const confirmEmpty = screen.getByRole('button', {
      name: t('speciesCodeChangeAction'),
    }) as HTMLButtonElement;
    expect(confirmEmpty.disabled).toBe(false);
    expect(confirmEmpty.getAttribute('aria-describedby')).toBeNull();
    expect(
      screen.queryByText(t('speciesCodeChangePermanentBoxesNotice')),
    ).toBeNull();
    expect(
      screen.queryByText(t('speciesCodeChangePermanentStrainsNotice')),
    ).toBeNull();
  });
});
