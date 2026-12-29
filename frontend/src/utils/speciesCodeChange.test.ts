import { beforeEach, describe, expect, it, vi } from 'vitest';

const { apiPostMock } = vi.hoisted(() => ({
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
  apiPost: apiPostMock,
}));

import { ApiError } from '../api/client';
import { createTranslator } from '../i18n';
import {
  type PendingSpeciesCodeChangeAttempt,
  type SpeciesCodeChangeApplied,
  type SpeciesCodeChangePreview,
  executeSpeciesCodeChangeAttempt,
  firstRenamedBoxExample,
  firstRenamedStrainExample,
  forgetPendingSpeciesCodeChangeAttempt,
  formatSpeciesCodeChangeBlockers,
  formatSpeciesCodeChangeWarnings,
  readPendingSpeciesCodeChangeAttempt,
  resetSpeciesCodeChangeAttemptStore,
  speciesCodeChangeStorageKey,
} from './speciesCodeChange';

const FINGERPRINT = 'a'.repeat(64);
const REQUEST_ID = '11111111-2222-4333-8444-555555555555';

function makeAttempt(
  overrides: Partial<PendingSpeciesCodeChangeAttempt> = {},
): PendingSpeciesCodeChangeAttempt {
  return {
    version: 1,
    organizationId: 1,
    profileId: 3,
    request_id: REQUEST_ID,
    proposed_code: 'AUR',
    expected_plan_fingerprint: FINGERPRINT,
    current_code: 'AAU',
    status: 'pending',
    ...overrides,
  };
}

function makeApplied(
  overrides: Partial<SpeciesCodeChangeApplied> = {},
): SpeciesCodeChangeApplied {
  return {
    operation: 'species_code_change',
    batch_id: '22222222-3333-4444-8555-666666666666',
    request_id: REQUEST_ID,
    organization_id: 1,
    profile_id: 3,
    species_id: 7,
    assignment_id: 9,
    old_code: 'AAU',
    new_code: 'AUR',
    old_revision: 4,
    new_revision: 5,
    plan_fingerprint: FINGERPRINT,
    strains: [{ id: 11, old_code: 'AAU-BRE-1', new_code: 'AUR-BRE-1' }],
    boxes: [
      { id: 17, old_local_id: 'AAU-BRE-1.001', new_local_id: 'AUR-BRE-1.001' },
    ],
    retained_merged_box_ids: [],
    replayed: false,
    ...overrides,
  };
}

describe('speciesCodeChange attempt persistence and replay', () => {
  beforeEach(() => {
    apiPostMock.mockReset();
    resetSpeciesCodeChangeAttemptStore();
    window.sessionStorage.clear();
  });

  it('records the attempt in storage BEFORE sending the POST request', async () => {
    const attempt = makeAttempt();
    const storageKey = speciesCodeChangeStorageKey(1, 3);
    let storedWhenPosted: string | null = null;

    apiPostMock.mockImplementationOnce(async () => {
      storedWhenPosted = window.sessionStorage.getItem(storageKey);
      return makeApplied();
    });

    await executeSpeciesCodeChangeAttempt(attempt);

    expect(storedWhenPosted).not.toBeNull();
    if (!storedWhenPosted) throw new Error('Expected stored attempt');
    expect(JSON.parse(storedWhenPosted)).toMatchObject({
      request_id: REQUEST_ID,
      proposed_code: 'AUR',
      expected_plan_fingerprint: FINGERPRINT,
      status: 'pending',
    });
    // Cleared once the server definitively confirms success.
    expect(readPendingSpeciesCodeChangeAttempt(1, 3)).toBeNull();
    expect(window.sessionStorage.getItem(storageKey)).toBeNull();
  });

  it('preserves the exact request_id and payload on a lost response (network/5xx) and clears on replay success', async () => {
    const attempt = makeAttempt();
    apiPostMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));

    await expect(executeSpeciesCodeChangeAttempt(attempt)).rejects.toThrow(
      'Failed to fetch',
    );

    // Simulating dialog unmount / reload by clearing memory cache only: sessionStorage retains it.
    resetSpeciesCodeChangeAttemptStore();
    const stored = readPendingSpeciesCodeChangeAttempt(1, 3);
    expect(stored).toMatchObject({
      request_id: REQUEST_ID,
      proposed_code: 'AUR',
      expected_plan_fingerprint: FINGERPRINT,
      status: 'uncertain',
    });

    apiPostMock.mockResolvedValueOnce(makeApplied({ replayed: true }));
    if (!stored) throw new Error('Expected stored attempt');
    const replayed = await executeSpeciesCodeChangeAttempt(stored);
    expect(replayed.replayed).toBe(true);
    expect(apiPostMock).toHaveBeenLastCalledWith(
      '/api/admin/institution-species/3/code-change/',
      {
        request_id: REQUEST_ID,
        proposed_code: 'AUR',
        expected_plan_fingerprint: FINGERPRINT,
      },
    );
    expect(readPendingSpeciesCodeChangeAttempt(1, 3)).toBeNull();
  });

  it('clears stored attempt on definitive 4xx conflict (nothing committed)', async () => {
    const attempt = makeAttempt();
    apiPostMock.mockRejectedValueOnce(
      new ApiError(409, 'Plan changed', {
        code: 'species_code_change_plan_changed',
      }),
    );

    await expect(
      executeSpeciesCodeChangeAttempt(attempt),
    ).rejects.toBeInstanceOf(ApiError);
    expect(readPendingSpeciesCodeChangeAttempt(1, 3)).toBeNull();
  });

  it('clears explicitly via forgetPendingSpeciesCodeChangeAttempt', () => {
    const attempt = makeAttempt({ status: 'uncertain' });
    window.sessionStorage.setItem(
      speciesCodeChangeStorageKey(1, 3),
      JSON.stringify(attempt),
    );
    expect(readPendingSpeciesCodeChangeAttempt(1, 3)?.request_id).toBe(
      REQUEST_ID,
    );
    forgetPendingSpeciesCodeChangeAttempt(1, 3);
    expect(readPendingSpeciesCodeChangeAttempt(1, 3)).toBeNull();
  });
});

describe('speciesCodeChange blocker, warning, and example helpers', () => {
  const t = createTranslator('en');

  it('formats known blockers with their concerned codes and gives safe generic text for unknown codes', () => {
    const formatted = formatSpeciesCodeChangeBlockers(
      [
        {
          code: 'code_assigned_in_institution',
          scientific_name: 'Cassiopea andromeda',
        },
        {
          code: 'box_local_id_collision',
          identifier: 'AUR-BRE-1.001',
          scope: 'outside_institution',
        },
        {
          code: 'box_local_id_collision',
          identifier: 'AUR-BRE-1.002',
          scope: 'outside_institution',
        },
        {
          code: 'future_pr236_blocker_code',
          identifier: 'AUR-BRE-1.003',
        },
        {
          code: 'another_future_blocker_without_id',
        },
      ],
      [],
      [],
      t,
    );

    expect(formatted.map((item) => item.message)).toEqual([
      'This code is already assigned to Cassiopea andromeda in this institution.',
      'Box code already used in another institution: AUR-BRE-1.001, AUR-BRE-1.002.',
      'A constraint prevents this change for: AUR-BRE-1.003.',
      'A constraint prevents this change for now.',
    ]);
    // Never leaks raw snake_case backend code to the user.
    expect(
      formatted.some((item) => item.message.includes('future_pr236')),
    ).toBe(false);
  });

  it('formats known warnings and gives safe generic text for unknown warning codes', () => {
    const formatted = formatSpeciesCodeChangeWarnings(
      [
        { code: 'proposed_code_used_outside_institution' },
        { code: 'missing_global_id', box_ids: [1, 2] },
        { code: 'future_pr236_warning' },
      ],
      [],
      [],
      t,
    );

    expect(formatted.map((item) => item.message)).toEqual([
      'This code is already used in another institution.',
      '2 box(es) without a global identifier keep working by code.',
      'Notice reported for this change.',
    ]);
    expect(
      formatted.some((item) => item.message.includes('future_pr236')),
    ).toBe(false);
  });

  it('extracts first renamed box and strain examples', () => {
    const preview = {
      strains: [
        {
          id: 1,
          current_code: 'OLD1',
          proposed_code: null,
          ownership: 'institution_owned',
          action: 'unchanged',
          reasons: ['code_format'],
          box_count: 0,
        },
        {
          id: 2,
          current_code: 'AAU-BRE-1',
          proposed_code: 'AUR-BRE-1',
          ownership: 'institution_owned',
          action: 'rename',
          reasons: [],
          box_count: 2,
        },
      ],
      boxes: [
        {
          id: 10,
          strain_id: 2,
          status: 'inactive',
          current_local_id: 'AAU-BRE-1.000',
          proposed_local_id: null,
          previous_local_id: null,
          global_id: null,
          is_merged_alias: true,
          action: 'unchanged',
          reasons: ['merged_alias_retained'],
        },
        {
          id: 11,
          strain_id: 2,
          status: 'active',
          current_local_id: 'AAU-BRE-1.001',
          proposed_local_id: 'AUR-BRE-1.001',
          previous_local_id: null,
          global_id: '33333333-4444-4555-8666-777777777777',
          is_merged_alias: false,
          action: 'rename',
          reasons: [],
        },
      ],
    } as SpeciesCodeChangePreview;

    expect(firstRenamedBoxExample(preview)).toEqual({
      before: 'AAU-BRE-1.001',
      after: 'AUR-BRE-1.001',
    });
    expect(firstRenamedStrainExample(preview)).toEqual({
      before: 'AAU-BRE-1',
      after: 'AUR-BRE-1',
    });
  });
});
