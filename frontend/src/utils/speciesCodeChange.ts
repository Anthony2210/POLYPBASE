import { ApiError, ApiResourceCancelledError, apiPost } from '../api/client';
import type { TranslationKey, Translator } from '../i18n';
import { fillTemplate } from './template';

export type SpeciesCodeChangeBlocker = {
  code: string;
  category?: string;
  identifier?: string;
  scope?: 'this_institution' | 'outside_institution';
  species_id?: number;
  scientific_name?: string;
  strain_id?: number;
  box_id?: number;
  conflicting_strain_id?: number;
  conflicting_box_id?: number;
  count?: number;
};

export type SpeciesCodeChangeWarning = {
  code: string;
  strain_id?: number;
  box_id?: number;
  box_ids?: number[];
};

export type SpeciesCodeChangeStrainItem = {
  id: number;
  current_code: string;
  proposed_code: string | null;
  ownership: string;
  action: 'rename' | 'unchanged' | 'blocked';
  reasons: string[];
  box_count: number;
  also_used_by_another_institution?: boolean;
};

export type SpeciesCodeChangeBoxItem = {
  id: number;
  strain_id: number;
  status: string;
  current_local_id: string;
  proposed_local_id: string | null;
  previous_local_id: string | null;
  global_id: string | null;
  is_merged_alias: boolean;
  action: 'rename' | 'unchanged' | 'blocked';
  reasons: string[];
};

export type SpeciesCodeChangeSummary = {
  strains: number;
  strains_to_rename: number;
  strains_blocked: number;
  strains_unchanged: number;
  boxes: number;
  boxes_to_rename: number;
  boxes_blocked: number;
  boxes_unchanged: number;
  boxes_missing_global_id: number;
  blockers: number;
};

export type SpeciesCodeChangeDependency = {
  kind: string;
  effect: string;
  count: number;
};

export type SpeciesCodeChangePreview = {
  format: string;
  organization_id: number;
  institution_species: {
    id: number;
    species_id: number;
    scientific_name: string;
    revision: number;
  };
  code_assignment_id: number | null;
  current_code: string | null;
  proposed_code: string;
  feasible: boolean;
  blockers: SpeciesCodeChangeBlocker[];
  warnings: SpeciesCodeChangeWarning[];
  strains: SpeciesCodeChangeStrainItem[];
  boxes: SpeciesCodeChangeBoxItem[];
  summary: SpeciesCodeChangeSummary;
  dependencies: SpeciesCodeChangeDependency[];
  code_based_lookups?: Array<{ kind: string; effect: string }>;
  plan_fingerprint: string;
  advisory_only: boolean;
  revalidation_required: boolean;
  mutation_available: boolean;
};

export type SpeciesCodeChangeApplyPayload = {
  request_id: string;
  proposed_code: string;
  expected_plan_fingerprint: string;
};

export type SpeciesCodeChangeApplied = {
  operation: 'species_code_change';
  batch_id: string;
  request_id: string;
  organization_id: number;
  profile_id: number;
  species_id: number;
  assignment_id: number;
  old_code: string;
  new_code: string;
  old_revision: number;
  new_revision: number;
  plan_fingerprint: string;
  strains: Array<{ id: number; old_code: string; new_code: string }>;
  boxes: Array<{ id: number; old_local_id: string; new_local_id: string }>;
  retained_merged_box_ids: number[];
  replayed: boolean;
};

export type PendingSpeciesCodeChangeAttempt = {
  version: 1;
  organizationId: number;
  profileId: number;
  request_id: string;
  proposed_code: string;
  expected_plan_fingerprint: string;
  current_code: string | null;
  status: 'pending' | 'uncertain';
};

export function speciesCodeChangePreviewPath(
  profileId: number,
  proposedCode: string,
) {
  return `/api/admin/institution-species/${profileId}/code-change-preview/?proposed_code=${encodeURIComponent(proposedCode)}`;
}

export function speciesCodeChangeApplyPath(profileId: number) {
  return `/api/admin/institution-species/${profileId}/code-change/`;
}

// Stored outside React state so closing the dialog or resizing the window
// cannot lose the request_id and payload of an in-flight or uncertain apply.
const memoryAttempts = new Map<string, PendingSpeciesCodeChangeAttempt>();
const inFlightAttempts = new Map<string, Promise<SpeciesCodeChangeApplied>>();
const completedListeners = new Map<
  string,
  Set<(applied: SpeciesCodeChangeApplied) => void>
>();

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/;
const AAA_PATTERN = /^[A-Z]{3}$/;

export function speciesCodeChangeStorageKey(
  organizationId: number,
  profileId: number,
) {
  return `polypbase.speciesCodeChange.${organizationId}.${profileId}`;
}

export function createSpeciesCodeChangeRequestId() {
  if (
    typeof window !== 'undefined' &&
    typeof window.crypto?.randomUUID === 'function'
  ) {
    return window.crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (
    typeof window !== 'undefined' &&
    typeof window.crypto?.getRandomValues === 'function'
  ) {
    window.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(
    '',
  );
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function isValidAttempt(
  value: unknown,
  organizationId: number,
  profileId: number,
): value is PendingSpeciesCodeChangeAttempt {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    record.version === 1 &&
    record.organizationId === organizationId &&
    record.profileId === profileId &&
    typeof record.request_id === 'string' &&
    UUID_PATTERN.test(record.request_id) &&
    typeof record.proposed_code === 'string' &&
    AAA_PATTERN.test(record.proposed_code) &&
    typeof record.expected_plan_fingerprint === 'string' &&
    FINGERPRINT_PATTERN.test(record.expected_plan_fingerprint) &&
    (record.current_code === null || typeof record.current_code === 'string') &&
    (record.status === 'pending' || record.status === 'uncertain')
  );
}

export function readPendingSpeciesCodeChangeAttempt(
  organizationId: number,
  profileId: number,
): PendingSpeciesCodeChangeAttempt | null {
  const key = speciesCodeChangeStorageKey(organizationId, profileId);
  const inMemory = memoryAttempts.get(key);
  if (inMemory) return inMemory;
  try {
    const raw = window.sessionStorage.getItem(key);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!isValidAttempt(parsed, organizationId, profileId)) return null;
    memoryAttempts.set(key, parsed);
    return parsed;
  } catch {
    return null;
  }
}

export function writePendingSpeciesCodeChangeAttempt(
  attempt: PendingSpeciesCodeChangeAttempt,
) {
  const key = speciesCodeChangeStorageKey(
    attempt.organizationId,
    attempt.profileId,
  );
  memoryAttempts.set(key, attempt);
  try {
    window.sessionStorage.setItem(key, JSON.stringify(attempt));
  } catch {
    // In-memory store still survives dialog close and desktop resize.
  }
}

export function forgetPendingSpeciesCodeChangeAttempt(
  organizationId: number,
  profileId: number,
) {
  const key = speciesCodeChangeStorageKey(organizationId, profileId);
  memoryAttempts.delete(key);
  try {
    window.sessionStorage.removeItem(key);
  } catch {
    // Ignore storage removal errors.
  }
}

export function getInFlightSpeciesCodeChangeAttempt(
  organizationId: number,
  profileId: number,
): Promise<SpeciesCodeChangeApplied> | null {
  const key = speciesCodeChangeStorageKey(organizationId, profileId);
  return inFlightAttempts.get(key) ?? null;
}

export function subscribeSpeciesCodeChangeApplied(
  organizationId: number,
  profileId: number,
  listener: (applied: SpeciesCodeChangeApplied) => void,
) {
  const key = speciesCodeChangeStorageKey(organizationId, profileId);
  let set = completedListeners.get(key);
  if (!set) {
    set = new Set();
    completedListeners.set(key, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set && set.size === 0) completedListeners.delete(key);
  };
}

/** True when the server may have committed even though no HTTP response arrived. */
export function isUncertainSpeciesCodeChangeError(error: unknown) {
  if (error instanceof ApiResourceCancelledError) return false;
  if (!(error instanceof ApiError)) return true;
  return (
    error.status === 0 ||
    error.status === 408 ||
    error.status === 429 ||
    error.status >= 500
  );
}

/**
 * Record the attempt outside the dialog BEFORE sending, then POST the exact
 * payload. Reuses any already in-flight request for the same scope.
 */
export function executeSpeciesCodeChangeAttempt(
  attempt: PendingSpeciesCodeChangeAttempt,
): Promise<SpeciesCodeChangeApplied> {
  const key = speciesCodeChangeStorageKey(
    attempt.organizationId,
    attempt.profileId,
  );
  const existing = inFlightAttempts.get(key);
  if (existing) return existing;

  const pendingAttempt: PendingSpeciesCodeChangeAttempt = {
    ...attempt,
    status: 'pending',
  };
  writePendingSpeciesCodeChangeAttempt(pendingAttempt);

  const payload: SpeciesCodeChangeApplyPayload = {
    request_id: pendingAttempt.request_id,
    proposed_code: pendingAttempt.proposed_code,
    expected_plan_fingerprint: pendingAttempt.expected_plan_fingerprint,
  };

  const request = apiPost<SpeciesCodeChangeApplied>(
    speciesCodeChangeApplyPath(pendingAttempt.profileId),
    payload,
  ).then(
    (applied) => {
      if (inFlightAttempts.get(key) === request) {
        inFlightAttempts.delete(key);
      }
      forgetPendingSpeciesCodeChangeAttempt(
        pendingAttempt.organizationId,
        pendingAttempt.profileId,
      );
      const listeners = completedListeners.get(key);
      if (listeners) {
        for (const listener of listeners) listener(applied);
      }
      return applied;
    },
    (error: unknown) => {
      if (inFlightAttempts.get(key) === request) {
        inFlightAttempts.delete(key);
      }
      if (isUncertainSpeciesCodeChangeError(error)) {
        writePendingSpeciesCodeChangeAttempt({
          ...pendingAttempt,
          status: 'uncertain',
        });
      } else {
        forgetPendingSpeciesCodeChangeAttempt(
          pendingAttempt.organizationId,
          pendingAttempt.profileId,
        );
      }
      throw error;
    },
  );

  inFlightAttempts.set(key, request);
  return request;
}

/** Reset module-level caches (intended for unit tests). */
export function resetSpeciesCodeChangeAttemptStore() {
  memoryAttempts.clear();
  inFlightAttempts.clear();
  completedListeners.clear();
}

export function extractSpeciesCodeChangeConflict(error: unknown): {
  code: string | null;
  blockers: SpeciesCodeChangeBlocker[];
} {
  if (!(error instanceof ApiError) || !error.data || typeof error.data !== 'object') {
    return { code: null, blockers: [] };
  }
  const data = error.data as {
    code?: unknown;
    blockers?: unknown;
  };
  const code = typeof data.code === 'string' ? data.code : null;
  const blockers = Array.isArray(data.blockers)
    ? data.blockers.filter(
        (item): item is SpeciesCodeChangeBlocker =>
          Boolean(item) &&
          typeof item === 'object' &&
          typeof (item as { code?: unknown }).code === 'string',
      )
    : [];
  return { code, blockers };
}

export function firstRenamedBoxExample(
  preview: SpeciesCodeChangePreview,
): { before: string; after: string } | null {
  const box = preview.boxes.find(
    (item) => item.action === 'rename' && item.proposed_local_id != null,
  );
  if (!box || box.proposed_local_id == null) return null;
  return { before: box.current_local_id, after: box.proposed_local_id };
}

export function firstRenamedStrainExample(
  preview: SpeciesCodeChangePreview,
): { before: string; after: string } | null {
  const strain = preview.strains.find(
    (item) => item.action === 'rename' && item.proposed_code != null,
  );
  if (!strain || strain.proposed_code == null) return null;
  return { before: strain.current_code, after: strain.proposed_code };
}

function blockerCodeLabel(
  blocker: SpeciesCodeChangeBlocker,
  strainsById: Map<number, string>,
  boxesById: Map<number, string>,
): string | null {
  if (typeof blocker.identifier === 'string' && blocker.identifier.trim()) {
    return blocker.identifier.trim();
  }
  if (blocker.box_id != null) {
    const code = boxesById.get(blocker.box_id);
    if (code) return code;
  }
  if (blocker.strain_id != null) {
    const code = strainsById.get(blocker.strain_id);
    if (code) return code;
  }
  return null;
}

function blockerMessageKey(
  code: string,
  scope: SpeciesCodeChangeBlocker['scope'],
  hasCodes: boolean,
): TranslationKey {
  switch (code) {
    case 'species_code_missing':
      return 'speciesCodeChangeBlockerMissingMessage';
    case 'current_code_unusable':
      return 'speciesCodeChangeBlockerCurrentUnusableMessage';
    case 'code_unchanged':
      return 'speciesCodeChangeBlockerUnchangedMessage';
    case 'code_assigned_in_institution':
      return 'speciesCodeChangeBlockerAssignedMessage';
    case 'proposed_code_used_by_other_species':
      return 'speciesCodeChangeBlockerOtherSpeciesMessage';
    case 'strain_used_by_another_institution':
      return 'speciesCodeChangeBlockerStrainSharedMessage';
    case 'strain_without_owner':
      return 'speciesCodeChangeBlockerStrainUnownedMessage';
    case 'strain_owned_by_another_institution':
      return 'speciesCodeChangeBlockerStrainForeignMessage';
    case 'strain_not_exclusively_owned':
      return 'speciesCodeChangeBlockerStrainNotExclusiveMessage';
    case 'strain_prefix_mismatch':
      return 'speciesCodeChangeBlockerStrainPrefixMessage';
    case 'local_identity_mismatch':
    case 'local_identity_inconsistent':
    case 'strain_identity_inconsistent':
      return hasCodes
        ? 'speciesCodeChangeBlockerIdentityMismatchMessage'
        : 'speciesCodeChangeBlockerIdentityGeneralMessage';
    case 'assignment_used_by_unplanned_strain':
      return 'speciesCodeChangeBlockerUnplannedStrainsMessage';
    case 'strain_code_collision_in_batch':
      return 'speciesCodeChangeBlockerStrainBatchCollisionMessage';
    case 'strain_code_collision':
      return scope === 'outside_institution'
        ? 'speciesCodeChangeBlockerStrainCollisionOutsideMessage'
        : 'speciesCodeChangeBlockerStrainCollisionMessage';
    case 'box_namespace_reserved':
      return 'speciesCodeChangeBlockerNamespaceReservedMessage';
    case 'box_namespace_in_use':
      return scope === 'outside_institution'
        ? 'speciesCodeChangeBlockerNamespaceInUseOutsideMessage'
        : 'speciesCodeChangeBlockerNamespaceInUseMessage';
    case 'box_local_id_strain_mismatch':
      return 'speciesCodeChangeBlockerBoxStrainMismatchMessage';
    case 'local_id_history_unresolved':
      return 'speciesCodeChangeBlockerHistoryUnresolvedMessage';
    case 'reviewed_identity_protected':
      return 'speciesCodeChangeBlockerReviewedIdentityMessage';
    case 'box_local_id_collision_in_batch':
      return 'speciesCodeChangeBlockerBoxBatchCollisionMessage';
    case 'box_local_id_collision':
      return scope === 'outside_institution'
        ? 'speciesCodeChangeBlockerBoxCollisionOutsideMessage'
        : 'speciesCodeChangeBlockerBoxCollisionMessage';
    case 'box_local_id_historically_reserved':
      return scope === 'outside_institution'
        ? 'speciesCodeChangeBlockerBoxReservedOutsideMessage'
        : 'speciesCodeChangeBlockerBoxReservedMessage';
    case 'noncanonical_strain_unsupported':
      return 'speciesCodeChangeBlockerNoncanonicalStrainMessage';
    case 'noncanonical_box_unsupported':
      return 'speciesCodeChangeBlockerNoncanonicalBoxMessage';
    default:
      return hasCodes
        ? 'speciesCodeChangeBlockerUnknownCodesMessage'
        : 'speciesCodeChangeBlockerUnknownMessage';
  }
}

export type FormattedBlocker = {
  key: string;
  message: string;
};

/**
 * Group identical blocker kinds so multiple affected codes appear cleanly on
 * one plain-language line, with a safe generic fallback for any unknown code.
 */
export function formatSpeciesCodeChangeBlockers(
  blockers: readonly SpeciesCodeChangeBlocker[],
  strains: readonly SpeciesCodeChangeStrainItem[],
  boxes: readonly SpeciesCodeChangeBoxItem[],
  t: Translator,
): FormattedBlocker[] {
  const strainsById = new Map(
    strains.map((strain) => [strain.id, strain.current_code]),
  );
  const boxesById = new Map(
    boxes.map((box) => [box.id, box.current_local_id]),
  );

  type Group = {
    code: string;
    scope?: SpeciesCodeChangeBlocker['scope'];
    scientificName?: string;
    count?: number;
    codes: string[];
  };

  const groups = new Map<string, Group>();
  for (const blocker of blockers) {
    const groupKey = `${blocker.code}::${blocker.scope ?? ''}::${blocker.scientific_name ?? ''}`;
    let group = groups.get(groupKey);
    if (!group) {
      group = {
        code: blocker.code,
        scope: blocker.scope,
        scientificName: blocker.scientific_name,
        count: blocker.count,
        codes: [],
      };
      groups.set(groupKey, group);
    } else if (typeof blocker.count === 'number') {
      group.count = (group.count ?? 0) + blocker.count;
    }
    const label = blockerCodeLabel(blocker, strainsById, boxesById);
    if (label && !group.codes.includes(label)) {
      group.codes.push(label);
    }
  }

  return Array.from(groups.entries()).map(([key, group]) => {
    const codesText = group.codes.join(', ');
    const messageKey = blockerMessageKey(
      group.code,
      group.scope,
      group.codes.length > 0,
    );
    return {
      key,
      message: fillTemplate(t(messageKey), {
        codes: codesText,
        species: group.scientificName ?? '',
        count: String(group.count ?? 0),
      }),
    };
  });
}

export type FormattedWarning = {
  key: string;
  message: string;
};

export function formatSpeciesCodeChangeWarnings(
  warnings: readonly SpeciesCodeChangeWarning[],
  strains: readonly SpeciesCodeChangeStrainItem[],
  boxes: readonly SpeciesCodeChangeBoxItem[],
  t: Translator,
): FormattedWarning[] {
  const strainsById = new Map(
    strains.map((strain) => [strain.id, strain.current_code]),
  );
  const boxesById = new Map(
    boxes.map((box) => [box.id, box.current_local_id]),
  );

  type Group = {
    code: string;
    codes: string[];
    count: number;
  };
  const groups = new Map<string, Group>();
  for (const warning of warnings) {
    let group = groups.get(warning.code);
    if (!group) {
      group = { code: warning.code, codes: [], count: 0 };
      groups.set(warning.code, group);
    }
    if (warning.strain_id != null) {
      const code = strainsById.get(warning.strain_id);
      if (code && !group.codes.includes(code)) group.codes.push(code);
    }
    if (warning.box_id != null) {
      const code = boxesById.get(warning.box_id);
      if (code && !group.codes.includes(code)) group.codes.push(code);
    }
    if (Array.isArray(warning.box_ids)) {
      group.count += warning.box_ids.length;
    }
  }

  return Array.from(groups.values()).map((group) => {
    let key: TranslationKey;
    switch (group.code) {
      case 'proposed_code_used_outside_institution':
        key = 'speciesCodeChangeWarningOutsideWarning';
        break;
      case 'noncanonical_strain_unchanged':
        key = 'speciesCodeChangeWarningNoncanonicalStrainWarning';
        break;
      case 'box_without_current_code_unchanged':
        key = 'speciesCodeChangeWarningBoxWithoutCodeWarning';
        break;
      case 'current_code_on_other_species_boxes':
        key = 'speciesCodeChangeWarningOtherSpeciesBoxesWarning';
        break;
      case 'missing_global_id':
        key = 'speciesCodeChangeWarningMissingGlobalIdWarning';
        break;
      default:
        key = 'speciesCodeChangeWarningUnknownWarning';
        break;
    }
    return {
      key: group.code,
      message: fillTemplate(t(key), {
        codes: group.codes.join(', '),
        count: String(group.count),
      }),
    };
  });
}

export function formatStrainCount(count: number, t: Translator) {
  return `${count} ${t(count === 1 ? 'speciesCatalogStrain' : 'speciesCatalogStrains')}`;
}

export function formatBoxCount(count: number, t: Translator) {
  return fillTemplate(
    t(count === 1 ? 'qrLabelSpeciesCountSingular' : 'qrLabelSpeciesCount'),
    { count: String(count) },
  );
}
