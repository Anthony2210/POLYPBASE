import { ApiError } from '../api/client';
import {
  createTranslator,
  getStoredInterfaceLanguage,
  resolveLanguage,
  type TranslationKey,
} from '../i18n';

function getDefaultErrorMessage() {
  const browserLanguage =
    typeof window === 'undefined' ? undefined : window.navigator.language;
  const language =
    getStoredInterfaceLanguage() ?? resolveLanguage(browserLanguage);
  return createTranslator(language)('commonRequestFailed');
}

export function getErrorMessage(error: unknown, fallback?: string) {
  if (error instanceof ApiError && error.message) {
    return error.message;
  }

  return fallback ?? getDefaultErrorMessage();
}

// Expected account-management refusals carry a stable backend code so the
// interface can translate them instead of showing the raw API prose.
const ACCOUNT_ERROR_KEYS: Record<string, TranslationKey> = {
  membership_admin_required: 'manageErrorMembershipAdminRequired',
  responsable_required: 'manageErrorResponsableRequired',
  responsable_membership_protected: 'manageErrorResponsableProtected',
  active_responsable_required: 'manageErrorActiveResponsableRequired',
  last_active_responsable: 'manageErrorLastActiveResponsable',
  invitation_not_pending: 'manageErrorInvitationNotPending',
  invitation_still_valid: 'manageErrorInvitationStillValid',
};

export function getAccountErrorMessage(
  error: unknown,
  t: (key: TranslationKey) => string,
  fallback = t('commonRequestFailed'),
) {
  if (error instanceof ApiError) {
    const code = getErrorCode(error.data);
    const key = code ? ACCOUNT_ERROR_KEYS[code] : undefined;
    return key ? t(key) : error.message || fallback;
  }

  return fallback;
}

function getErrorCode(data: unknown): string | null {
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const code = (data as Record<string, unknown>).code;
    if (typeof code === 'string') return code;
  }

  return null;
}
