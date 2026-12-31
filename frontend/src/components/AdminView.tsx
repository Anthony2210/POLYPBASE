import { type FormEvent, useEffect, useRef, useState } from 'react';

import {
  ApiError,
  apiGet,
  apiPatch,
  apiPost,
  invalidateInFlightGet,
} from '../api/client';
import type {
  AccountInvitation,
  AccountInvitationResendPayload,
  AccountInvitationResendResponse,
  AccountInvitations,
  AccountMember,
  AccountMemberCreated,
  AccountMembers,
  BoxActivatePayload,
  BoxDeactivatePayload,
  BoxInitialLocationPayload,
  BoxInventoryBatchQualifyPayload,
  BoxInventoryBatchResult,
  BoxItem,
  BoxQualifyPayload,
  MeasurementCorrectionHandle,
  MembershipRole,
  NewMemberPayload,
  ResponsableRelinquishResponse,
  ThermalZone,
  UserProfile,
} from '../types';
import type { Language, Translator } from '../i18n';
import type {
  LocationBlock,
  LocationBlockPayload,
  LocationBlockUpdatePayload,
  ThermalZonePayload,
  ThermalZoneDeletionEligibility,
  ThermalZoneUpdatePayload,
} from '../types/admin';
import {
  filterMembersByRole,
  getAccountMemberRoleLabel,
  getMemberRoleCounts,
  getMemberRowActions,
  type MemberRoleFilter,
  type MemberRowAction,
} from '../utils/accountMembers';
import type { BoxCollectionStatus } from '../utils/boxCollection';
import { formatRelativeDateTime } from '../utils/dateFormat';
import {
  formatFirstName,
  formatLastName,
  formatReadableUserIdentity,
  getUserInitials,
} from '../utils/userIdentity';

import { getAccountErrorMessage } from '../utils/errors';
import {
  createInvitationsStore,
  INVITATION_EMAIL_LANGUAGES,
  resolveInvitationEmailLanguage,
} from '../utils/accountInvitations';
import {
  beginMemberMutation,
  endMemberMutation,
} from '../utils/memberMutationLock';
import {
  getMemberRowClassName,
  MEMBER_FEEDBACK_MS,
  MEMBER_MUTATION_FEEDBACK,
  type MemberFeedbackTone,
  type MemberMutationKind,
} from '../utils/memberFeedback';
import AccountInvitationsPanel, {
  type InvitationsSnapshot,
} from './AccountInvitationsPanel';
import AdminActionPanel from './AdminActionPanel';
import AdminAuditSection from './AdminAuditSection';
import BoxInventoryAdminSection from './BoxInventoryAdminSection';
import InstitutionSettingsAdminSection from './InstitutionSettingsAdminSection';
import InstitutionalExchangesPage from './sharing/InstitutionalExchangesPage';
import { useConfirmAction } from './ConfirmActionModal';
import LabConfigurationAdminSection from './LabConfigurationAdminSection';
import DetailBackButton from './DetailBackButton';
import PageLoader from './PageLoader';
import PersonCard from './PersonCard';
import PolypbaseIcon from './PolypbaseIcon';
import { RowActionMenu } from './RowActionMenu';
import SkeletonRows from './SkeletonRows';
import SpeciesStrainsAdminSection from './SpeciesStrainsAdminSection';
import UserBadge from './UserBadge';
import { userCanAccessAdministration } from '../utils/profilePermissions';
import type { AdminSpeciesTarget } from '../utils/speciesCatalog';
import type { SpeciesCodeChangeApplied } from '../utils/speciesCodeChange';
import sectionNavStyles from './AdminSectionNav.module.css';
import styles from './AdminView.module.css';
import invitationStyles from './AccountInvitationsPanel.module.css';
import memberTableStyles from './MemberTable.module.css';
import sectionStyles from './AdminSection.module.css';
import adminFormStyles from './AdminForm.module.css';

export type { MeasurementCorrectionHandle } from '../types';

const ADMIN_SECTIONS = [
  { key: 'accounts', label: 'adminTabUsers' },
  { key: 'inventory', label: 'adminSectionInventory' },
  { key: 'species', label: 'commonSpeciesCatalog' },
  { key: 'environment', label: 'adminLabLocationsTitle' },
  { key: 'transfers', label: 'adminTabTransfers' },
  { key: 'history', label: 'adminSectionHistory' },
  { key: 'institution', label: 'adminTabInstitutionSettings' },
] as const;

export type AdminSectionKey = (typeof ADMIN_SECTIONS)[number]['key'];

const INVITATIONS_PATH = '/api/accounts/invitations/';

const emptyMemberForm = {
  first_name: '',
  last_name: '',
  email: '',
};

function getMemberDisplayName(
  member: Pick<AccountMember, 'first_name' | 'last_name' | 'email'>,
) {
  return formatReadableUserIdentity(member);
}

const MEMBER_NAME_MAX_LENGTH = 150;
const memberNameFields = ['first_name', 'last_name'] as const;
const memberFields = [...memberNameFields, 'email', 'email_language'] as const;
type MemberField = (typeof memberFields)[number];
type MemberFieldErrors = Partial<Record<MemberField, string>>;

function getMemberFieldError(error: unknown, field: MemberField) {
  if (
    !(error instanceof ApiError) ||
    !error.data ||
    typeof error.data !== 'object'
  )
    return null;
  const value = (error.data as Record<string, unknown>)[field];
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const message = value.find(
      (item): item is string => typeof item === 'string',
    );
    return message ?? null;
  }
  return null;
}

function AccountManagementSection({
  language,
  organizationName,
  onResponsableChange,
  t,
}: {
  language: Language;
  organizationName: string;
  onResponsableChange: (organizationId: number, isResponsable: boolean) => void;
  t: Translator;
}) {
  const [data, setData] = useState<AccountMembers | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [form, setForm] = useState(emptyMemberForm);
  const [organizationId, setOrganizationId] = useState<number | null>(null);
  const [role, setRole] = useState<MembershipRole>('viewer');
  const [emailLanguage, setEmailLanguage] = useState<Language>(language);
  const [isAdding, setIsAdding] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [formFieldErrors, setFormFieldErrors] = useState<MemberFieldErrors>({});
  const memberFormRef = useRef<HTMLFormElement>(null);
  const invalidFieldRef = useRef<MemberField | undefined>(undefined);
  const [feedback, setFeedback] = useState<{
    membershipId: number;
    message: string;
    tone: MemberFeedbackTone;
  } | null>(null);
  const feedbackTimerRef = useRef<number | null>(null);
  const busyMemberIdsRef = useRef<Set<number>>(new Set());
  const [busyMemberIds, setBusyMemberIds] = useState<ReadonlySet<number>>(
    () => new Set(),
  );
  const [roleFilter, setRoleFilter] = useState<MemberRoleFilter>('all');
  const [isMemberFormOpen, setIsMemberFormOpen] = useState(false);
  const [isInvitationInfoOpen, setIsInvitationInfoOpen] = useState(false);
  const [invitationSnapshot, setInvitationSnapshot] =
    useState<InvitationsSnapshot | null>(null);
  const [invitationsError, setInvitationsError] = useState<string | null>(null);
  const isMountedRef = useRef(true);
  const tRef = useRef(t);
  tRef.current = t;
  // One store per mounted section; the section is keyed by organization.
  const invitationsStoreRef = useRef<ReturnType<
    typeof createInvitationsStore
  > | null>(null);
  if (invitationsStoreRef.current == null) {
    invitationsStoreRef.current = createInvitationsStore({
      request: () => apiGet<AccountInvitations>(INVITATIONS_PATH),
      invalidateRequest: () => invalidateInFlightGet(INVITATIONS_PATH),
      isActive: () => isMountedRef.current,
      onChange: (snapshot, { keepError }) => {
        setInvitationSnapshot(snapshot);
        if (!keepError) setInvitationsError(null);
      },
      onError: (requestError) =>
        setInvitationsError(getAccountErrorMessage(requestError, tRef.current)),
    });
  }
  const { confirmAction, confirmActionModal } = useConfirmAction();

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  // Resolves true only when this response became the displayed state.
  function loadInvitations(options?: {
    keepError?: boolean;
  }): Promise<boolean> {
    return invitationsStoreRef.current!.load(options);
  }

  useEffect(() => {
    let isActive = true;

    loadInvitations();

    async function loadMembers() {
      try {
        setIsLoading(true);
        const response = await apiGet<AccountMembers>('/api/accounts/members/');
        if (!isActive) return;
        setData(response);
        setOrganizationId(response.manageable_organizations[0]?.id ?? null);
        setRole(
          response.roles.find((roleOption) => roleOption.value === 'viewer')
            ?.value ??
            response.roles[0]?.value ??
            'viewer',
        );
      } catch (requestError) {
        if (!isActive) return;
        setLoadError(getAccountErrorMessage(requestError, t));
      } finally {
        if (isActive) setIsLoading(false);
      }
    }

    loadMembers();
    return () => {
      isActive = false;
    };
  }, []);

  function upsertMember(updated: AccountMember) {
    setData((current) => {
      if (!current) return current;
      const exists = current.members.some(
        (member) => member.membership_id === updated.membership_id,
      );
      const members = exists
        ? current.members.map((member) =>
            member.membership_id === updated.membership_id ? updated : member,
          )
        : [...current.members, updated];
      members.sort(
        (a, b) =>
          a.organization.name.localeCompare(b.organization.name) ||
          getMemberDisplayName(a).localeCompare(getMemberDisplayName(b)) ||
          a.email.localeCompare(b.email),
      );
      return { ...current, members };
    });
  }

  useEffect(() => {
    const fieldName = invalidFieldRef.current;
    if (isAdding || !fieldName) return;
    invalidFieldRef.current = undefined;
    if (!formFieldErrors[fieldName]) return;
    const field = memberFormRef.current?.elements.namedItem(fieldName);
    if (field instanceof HTMLElement) field.focus();
  }, [formFieldErrors, isAdding]);

  function showMemberFieldErrors(errors: MemberFieldErrors) {
    invalidFieldRef.current = memberFields.find((field) => errors[field]);
    setFormFieldErrors(errors);
    return invalidFieldRef.current !== undefined;
  }

  async function handleAddMember(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isAdding || organizationId == null || data == null) return;

    setFormError(null);
    const names = {
      first_name: formatFirstName(form.first_name),
      last_name: formatLastName(form.last_name),
    };
    const nameErrors: MemberFieldErrors = {};
    for (const field of memberNameFields) {
      if (!names[field]) {
        nameErrors[field] = t('institutionSettingsErrorRequired');
      } else if (Array.from(names[field]).length > MEMBER_NAME_MAX_LENGTH) {
        nameErrors[field] = t('manageErrorNameTooLong');
      }
    }
    if (
      showMemberFieldErrors(nameErrors) ||
      !event.currentTarget.reportValidity()
    )
      return;
    setIsAdding(true);

    const payload: NewMemberPayload = {
      ...form,
      email: form.email.trim(),
      ...names,
      organization_id: organizationId,
      role,
      email_language: emailLanguage,
    };

    try {
      // A new access is an invitation until the person chooses a password, so it
      // belongs to the Invitations subsection and not to the members list.
      const member = await apiPost<AccountMemberCreated>(
        '/api/accounts/members/',
        payload,
      );
      if (!isMountedRef.current) return;
      // Show the server's own row for the new invitation right away, so an
      // overlapping resend that discards the refresh below cannot hide it.
      invitationsStoreRef.current!.applyMutation(member.invitation);

      // Reconcile ordering and clock with a fresh list; a failure leaves the
      // row visible and shows the retry action.
      await loadInvitations();
      if (!isMountedRef.current) return;
      setForm(emptyMemberForm);
      setRole(
        data.roles.find((roleOption) => roleOption.value === 'viewer')?.value ??
          data.roles[0]?.value ??
          'viewer',
      );
      setEmailLanguage(language);
      setFormFieldErrors({});
      setIsMemberFormOpen(false);
      showMemberFeedback(member.membership_id, 'created');
    } catch (requestError) {
      if (!isMountedRef.current) return;
      const fieldErrors: MemberFieldErrors = {};
      for (const field of memberFields) {
        const message = getMemberFieldError(requestError, field);
        if (!message) continue;
        if (field === 'first_name' || field === 'last_name') {
          if (message === 'max_length') {
            fieldErrors[field] = t('manageErrorNameTooLong');
          } else if (message === 'required') {
            fieldErrors[field] = t('institutionSettingsErrorRequired');
          } else {
            fieldErrors[field] = t('manageErrorNameInvalid');
          }
        } else {
          fieldErrors[field] = message;
        }
      }
      if (!showMemberFieldErrors(fieldErrors)) {
        setFormError(getAccountErrorMessage(requestError, t));
      }
    } finally {
      setIsAdding(false);
    }
  }

  // Clears any pending row feedback when the section unmounts.
  useEffect(
    () => () => {
      if (feedbackTimerRef.current != null)
        window.clearTimeout(feedbackTimerRef.current);
    },
    [],
  );

  function showMemberFeedback(membershipId: number, kind: MemberMutationKind) {
    if (feedbackTimerRef.current != null)
      window.clearTimeout(feedbackTimerRef.current);
    const { key, tone } = MEMBER_MUTATION_FEEDBACK[kind];
    setFeedback({ membershipId, message: t(key), tone });
    feedbackTimerRef.current = window.setTimeout(() => {
      feedbackTimerRef.current = null;
      setFeedback(null);
    }, MEMBER_FEEDBACK_MS);
  }

  function beginBusyMember(membershipId: number): boolean {
    if (!beginMemberMutation(busyMemberIdsRef.current, membershipId))
      return false;
    setBusyMemberIds(new Set(busyMemberIdsRef.current));
    return true;
  }

  function endBusyMember(membershipId: number) {
    endMemberMutation(busyMemberIdsRef.current, membershipId);
    setBusyMemberIds(new Set(busyMemberIdsRef.current));
  }

  async function handleInvitationResend(
    invitation: AccountInvitation,
    resendLanguage: Language,
  ) {
    if (!invitation.can_resend) return;
    setInvitationsError(null);
    if (!beginBusyMember(invitation.id)) return;

    try {
      const payload: AccountInvitationResendPayload = {
        email_language: resendLanguage,
      };
      const response = await apiPost<AccountInvitationResendResponse>(
        `/api/accounts/invitations/${invitation.id}/resend/`,
        payload,
      );
      if (!isMountedRef.current) return;
      // Discards every list request started before this success.
      invitationsStoreRef.current!.applyMutation(
        response.invitation,
        response.server_time,
      );
      setInvitationsError(null);
      showMemberFeedback(invitation.id, 'resend_invitation');
    } catch (requestError) {
      if (!isMountedRef.current) return;
      setInvitationsError(getAccountErrorMessage(requestError, t));
      // The invitation changed under us (resent elsewhere or accepted): resync,
      // keeping the explanation visible.
      if (requestError instanceof ApiError && requestError.status === 409) {
        await loadInvitations({ keepError: true });
      }
    } finally {
      endBusyMember(invitation.id);
    }
  }

  function memberActionLabel(action: MemberRowAction): string {
    switch (action) {
      case 'promote':
        return t('managePromoteToTechnician');
      case 'demote':
        return t('manageDemoteToViewer');
      case 'promote_to_admin':
        return t('managePromoteToAdmin');
      case 'demote_to_technician':
        return t('manageDemoteToTechnician');
      case 'deactivate':
        return t('manageDeactivate');
      case 'reactivate':
        return t('manageReactivate');
      case 'relinquish_responsable':
        return t('manageRelinquishResponsable');
    }
  }

  async function handleMemberAction(
    member: AccountMember,
    action: MemberRowAction,
  ) {
    setLoadError(null);

    if (action === 'deactivate' || action === 'relinquish_responsable') {
      const isRelinquishing = action === 'relinquish_responsable';
      const confirmed = await confirmAction({
        title: t(
          isRelinquishing
            ? 'manageRelinquishResponsableConfirmTitle'
            : 'manageDeactivateConfirmTitle',
        ),
        message: t(
          isRelinquishing
            ? 'manageRelinquishResponsableConfirmMessage'
            : 'manageDeactivateConfirmMessage',
        ),
        details: [
          {
            label: t('commonMemberUser'),
            value: getMemberDisplayName(member),
          },
          { label: t('manageConfirmOrganization'), value: organizationName },
        ],
        confirmLabel: t(
          isRelinquishing ? 'manageRelinquishResponsable' : 'manageDeactivate',
        ),
        cancelLabel: t('cancel'),
        variant: 'danger',
      });

      if (!confirmed) return;
    }

    // The dialog and the confirmation resolver already protect the confirmation
    // phase; the lock only needs to cover the in-flight request.
    if (!beginBusyMember(member.membership_id)) return;

    try {
      if (action === 'relinquish_responsable') {
        const response = await apiPost<ResponsableRelinquishResponse>(
          '/api/accounts/responsable/relinquish/',
          {},
        );
        setData((current) =>
          current
            ? {
                ...current,
                members: current.members.map((item) =>
                  item.membership_id === response.member.membership_id
                    ? response.member
                    : item,
                ),
                roles: response.roles,
                can_manage_admin_memberships:
                  response.can_manage_admin_memberships,
                can_relinquish_responsable: response.can_relinquish_responsable,
              }
            : current,
        );
        setRole((currentRole) =>
          response.roles.some((roleOption) => roleOption.value === currentRole)
            ? currentRole
            : (response.roles.find(
                (roleOption) => roleOption.value === 'viewer',
              )?.value ??
              response.roles[0]?.value ??
              'viewer'),
        );
        onResponsableChange(
          response.member.organization.id,
          response.member.is_responsable,
        );
        showMemberFeedback(member.membership_id, action);
      } else {
        const payload =
          action === 'promote'
            ? { role: 'lab_technician' as MembershipRole }
            : action === 'demote'
              ? { role: 'viewer' as MembershipRole }
              : action === 'promote_to_admin'
                ? { role: 'admin' as MembershipRole }
                : action === 'demote_to_technician'
                  ? { role: 'lab_technician' as MembershipRole }
                  : { is_active: action === 'reactivate' };
        const updated = await apiPatch<AccountMember>(
          `/api/accounts/members/${member.membership_id}/`,
          payload,
        );
        upsertMember(updated);
        showMemberFeedback(member.membership_id, action);
      }
    } catch (requestError) {
      setLoadError(getAccountErrorMessage(requestError, t));
    } finally {
      endBusyMember(member.membership_id);
    }
  }

  if (isLoading || (loadError && !data)) {
    return (
      <section className="profile-block" aria-labelledby="admin-accounts-title">
        <h2 className="sr-only" id="admin-accounts-title">
          {t('manageAccountsTitle')}
        </h2>
        {isLoading ? (
          <SkeletonRows count={3} />
        ) : (
          <p className="inline-error">{loadError}</p>
        )}
      </section>
    );
  }

  if (!data) return null;

  const roles = data.roles;
  const memberCounts = getMemberRoleCounts(data.members);
  const filteredMembers = filterMembersByRole(data.members, roleFilter);

  function toggleRoleFilter(nextRole: MembershipRole) {
    setRoleFilter((currentRole) =>
      currentRole === nextRole ? 'all' : nextRole,
    );
  }

  const selectedRoleDescription =
    role === 'admin'
      ? t('roleDescAdmin')
      : role === 'lab_technician'
        ? t('roleDescTechnician')
        : t('roleDescViewer');

  return (
    <section
      className={`admin-section account-management ${styles.root} ${sectionStyles.root}`}
      id="admin-accounts"
      aria-labelledby="admin-accounts-title"
    >
      <h2 className="sr-only" id="admin-accounts-title">
        {t('manageAccountsTitle')}
      </h2>
      <div className="admin-section-toolbar">
        <strong className="admin-section-count">
          {t(
            memberCounts.all === 1
              ? 'manageAccountCountOne'
              : 'manageAccountCountMany',
          ).replace('{count}', String(memberCounts.all))}
        </strong>
        <button
          className="secondary-button"
          type="button"
          onClick={() => {
            setFormError(null);
            setFormFieldErrors({});
            setEmailLanguage(language);
            setIsInvitationInfoOpen(false);
            setIsMemberFormOpen(true);
          }}
        >
          {t('manageAddTitle')}
        </button>
      </div>

      {isMemberFormOpen ? (
        <AdminActionPanel
          title={t('manageAddTitle')}
          closeLabel={t('close')}
          onClose={() => setIsMemberFormOpen(false)}
        >
          <form
            className={`member-add-form ${styles.root}`}
            noValidate
            ref={memberFormRef}
            onSubmit={handleAddMember}
          >
            <div className="member-password-flow">
              <div className="member-password-flow-heading">
                <strong>{t('manageTemporaryPasswordTitle')}</strong>
                <button
                  type="button"
                  className="member-info-button"
                  aria-label={t('manageInvitationInfoLabel')}
                  aria-expanded={isInvitationInfoOpen}
                  onClick={() => setIsInvitationInfoOpen((open) => !open)}
                >
                  <PolypbaseIcon name="info" size={16} />
                </button>
              </div>
              {isInvitationInfoOpen ? (
                <span className="member-password-flow-help">
                  {t('manageTemporaryPasswordText')}
                </span>
              ) : null}
            </div>
            <div className="member-add-grid">
              {memberNameFields.map((field) => {
                const isFirstName = field === 'first_name';
                const error = formFieldErrors[field];
                const labelId = `member-add-${field}-label`;
                const errorId = `member-add-${field}-error`;
                return (
                  <label key={field}>
                    <span id={labelId}>
                      {t(
                        isFirstName
                          ? 'manageFieldFirstName'
                          : 'manageFieldLastName',
                      )}
                    </span>
                    <input
                      name={field}
                      required
                      autoComplete={isFirstName ? 'given-name' : 'family-name'}
                      disabled={isAdding || organizationId == null}
                      aria-labelledby={labelId}
                      aria-invalid={Boolean(error)}
                      aria-describedby={error ? errorId : undefined}
                      value={form[field]}
                      onChange={(event) => {
                        const value = event.target.value;
                        setForm((current) => ({
                          ...current,
                          [field]: isFirstName
                            ? value
                            : value.toLocaleUpperCase('fr-FR'),
                        }));
                        setFormFieldErrors((current) => ({
                          ...current,
                          [field]: undefined,
                        }));
                      }}
                      onBlur={() => {
                        const format = isFirstName
                          ? formatFirstName
                          : formatLastName;
                        setForm((current) => ({
                          ...current,
                          [field]: format(current[field]),
                        }));
                      }}
                    />
                    {error ? (
                      <small
                        id={errorId}
                        className={`member-field-error ${adminFormStyles.root}`}
                      >
                        {error}
                      </small>
                    ) : null}
                  </label>
                );
              })}
              <label>
                {t('profileEmail')}
                <input
                  name="email"
                  required
                  type="email"
                  autoComplete="email"
                  disabled={isAdding || organizationId == null}
                  aria-invalid={Boolean(formFieldErrors.email)}
                  value={form.email}
                  onChange={(event) => {
                    setForm((current) => ({
                      ...current,
                      email: event.target.value,
                    }));
                    setFormFieldErrors((current) => ({
                      ...current,
                      email: undefined,
                    }));
                  }}
                />
                {formFieldErrors.email ? (
                  <small
                    className={`member-field-error ${adminFormStyles.root}`}
                  >
                    {formFieldErrors.email}
                  </small>
                ) : null}
              </label>
              <label>
                {t('manageInvitationEmailLanguage')}
                <select
                  name="email_language"
                  value={emailLanguage}
                  disabled={isAdding || organizationId == null}
                  aria-invalid={Boolean(formFieldErrors.email_language)}
                  onChange={(event) => {
                    setEmailLanguage(
                      resolveInvitationEmailLanguage(event.target.value),
                    );
                    setFormFieldErrors((current) => ({
                      ...current,
                      email_language: undefined,
                    }));
                  }}
                >
                  {INVITATION_EMAIL_LANGUAGES.map((option) => (
                    <option key={option.value} value={option.value}>
                      {t(option.labelKey)}
                    </option>
                  ))}
                </select>
                {formFieldErrors.email_language ? (
                  <small
                    className={`member-field-error ${adminFormStyles.root}`}
                  >
                    {formFieldErrors.email_language}
                  </small>
                ) : null}
              </label>
              <label className="member-role-choice">
                {t('commonMembershipRole')}
                <select
                  value={role}
                  disabled={isAdding || organizationId == null}
                  onChange={(event) =>
                    setRole(event.target.value as MembershipRole)
                  }
                >
                  {roles.map((roleOption) => (
                    <option key={roleOption.value} value={roleOption.value}>
                      {roleOption.label}
                    </option>
                  ))}
                </select>
                <small>{selectedRoleDescription}</small>
              </label>
            </div>

            {formError ? (
              <p className="inline-error" role="alert">
                {formError}
              </p>
            ) : null}

            <button type="submit" disabled={isAdding || organizationId == null}>
              {isAdding ? t('manageAdding') : t('manageAddAction')}
            </button>
          </form>
        </AdminActionPanel>
      ) : null}

      <p className="sr-only" role="status">
        {feedback?.message ?? ''}
      </p>
      {loadError && data ? <p className="inline-error">{loadError}</p> : null}
      <div className="account-overview">
        <button
          type="button"
          className={
            roleFilter === 'all'
              ? 'account-overview-card is-active'
              : 'account-overview-card'
          }
          onClick={() => setRoleFilter('all')}
        >
          <strong>{memberCounts.all}</strong>
          <span>{t('manageAllAccounts')}</span>
        </button>
        <button
          type="button"
          className={
            roleFilter === 'admin'
              ? 'account-overview-card is-active'
              : 'account-overview-card'
          }
          onClick={() => toggleRoleFilter('admin')}
        >
          <strong>{memberCounts.admin}</strong>
          <span>{t('manageAdminAccounts')}</span>
        </button>
        <button
          type="button"
          className={
            roleFilter === 'lab_technician'
              ? 'account-overview-card is-active'
              : 'account-overview-card'
          }
          onClick={() => toggleRoleFilter('lab_technician')}
        >
          <strong>{memberCounts.lab_technician}</strong>
          <span>{t('manageTechnicianAccounts')}</span>
        </button>
        <button
          type="button"
          className={
            roleFilter === 'viewer'
              ? 'account-overview-card is-active'
              : 'account-overview-card'
          }
          onClick={() => toggleRoleFilter('viewer')}
        >
          <strong>{memberCounts.viewer}</strong>
          <span>{t('manageViewerAccounts')}</span>
        </button>
      </div>

      {filteredMembers.length ? (
        <div className={`member-table-shell ${memberTableStyles.root}`}>
          <table className={`member-table ${styles.root}`}>
            <thead>
              <tr>
                <th scope="col">{t('commonMemberUser')}</th>
                <th scope="col">{t('commonMembershipRole')}</th>
                <th scope="col">{t('manageColLastLogin')}</th>
                <th scope="col">{t('commonStatus')}</th>
                <th scope="col" className="member-action-heading" />
              </tr>
            </thead>
            <tbody>
              {filteredMembers.map((member) => {
                const memberName = getMemberDisplayName(member);
                const lastLogin = member.last_login
                  ? formatRelativeDateTime(member.last_login, {
                      todayAt: t('manageLastLoginTodayAt'),
                      yesterdayAt: t('manageLastLoginYesterdayAt'),
                    })
                  : null;
                const memberActions = getMemberRowActions(member, {
                  canManageAdminMemberships: data.can_manage_admin_memberships,
                  canRelinquishResponsable: data.can_relinquish_responsable,
                }).map((item) => ({
                  ...item,
                  label: memberActionLabel(item.action),
                }));
                return (
                  <tr
                    key={member.membership_id}
                    className={getMemberRowClassName(
                      member.is_active,
                      feedback?.membershipId === member.membership_id
                        ? feedback.tone
                        : null,
                    )}
                  >
                    <td>
                      <div className="member-identity-row">
                        <UserBadge
                          initials={getUserInitials(member)}
                          imageUrl={member.photo_url}
                          className="member-avatar"
                        />
                        <span className="member-identity">
                          <PersonCard
                            name={memberName}
                            initials={getUserInitials(member)}
                            photoUrl={member.photo_url}
                            roleLabel={getAccountMemberRoleLabel(
                              member,
                              t('roleResponsable'),
                            )}
                            institutionName={member.organization.name}
                            closeLabel={t('close')}
                            triggerClassName="member-name-trigger"
                          />
                          {memberName !== member.email && member.email ? (
                            <small>{member.email}</small>
                          ) : null}
                        </span>
                      </div>
                    </td>
                    <td>
                      <span className="member-role-value">
                        {getAccountMemberRoleLabel(
                          member,
                          t('roleResponsable'),
                        )}
                      </span>
                    </td>
                    <td className="member-last-login">
                      {member.last_login && lastLogin ? (
                        <time
                          dateTime={member.last_login}
                          title={lastLogin.exact}
                          aria-label={`${lastLogin.relative}. ${lastLogin.exact}`}
                        >
                          {lastLogin.relative}
                        </time>
                      ) : (
                        t('manageNeverConnected')
                      )}
                    </td>
                    <td>
                      <span
                        className={
                          member.is_active
                            ? 'member-state is-on'
                            : 'member-state is-off'
                        }
                      >
                        {member.is_active
                          ? t('manageStatusActive')
                          : t('manageStatusInactive')}
                      </span>
                    </td>
                    <td className="member-action-cell">
                      <RowActionMenu<MemberRowAction>
                        disabled={
                          busyMemberIds.has(member.membership_id) ||
                          memberActions.length === 0
                        }
                        actions={memberActions}
                        ariaLabel={`${t('manageMemberActions')} ${memberName}`}
                        onAction={(action) =>
                          handleMemberAction(member, action)
                        }
                      />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="muted compact-text">
          {data.members.length
            ? t('manageNoFilteredMembers')
            : t('manageNoMembers')}
        </p>
      )}
      <section
        className={`account-invitations ${invitationStyles.root}`}
        aria-labelledby="account-invitations-title"
      >
        <h3 id="account-invitations-title">{t('manageInvitationsTitle')}</h3>
        {invitationsError ? (
          <div className="inline-error invitation-error" role="alert">
            <span>{invitationsError}</span>
            <button
              className="secondary-button"
              type="button"
              onClick={() => loadInvitations()}
            >
              {t('commonRetry')}
            </button>
          </div>
        ) : null}
        {!invitationSnapshot ? (
          invitationsError ? null : (
            <SkeletonRows count={3} />
          )
        ) : invitationSnapshot.invitations.length ? (
          <AccountInvitationsPanel
            snapshot={invitationSnapshot}
            busyIds={busyMemberIds}
            feedback={
              feedback
                ? { id: feedback.membershipId, tone: feedback.tone }
                : null
            }
            getDisplayName={getMemberDisplayName}
            onResend={handleInvitationResend}
            onRevalidate={loadInvitations}
            t={t}
          />
        ) : (
          <p className="muted compact-text">{t('manageNoInvitations')}</p>
        )}
      </section>
      {confirmActionModal}
    </section>
  );
}

function AdminSectionNav({
  activeSection,
  sectionPaths,
  onSelect,
  t,
}: {
  activeSection: AdminSectionKey;
  sectionPaths: Readonly<Record<AdminSectionKey, string>>;
  onSelect: (section: AdminSectionKey) => void;
  t: Translator;
}) {
  return (
    <nav className={sectionNavStyles.links} aria-label={t('adminFlowLabel')}>
      {ADMIN_SECTIONS.map(({ key, label }) => (
        <a
          key={key}
          className={sectionNavStyles.link}
          href={sectionPaths[key]}
          aria-current={activeSection === key ? 'page' : undefined}
          onClick={(event) => {
            if (
              event.defaultPrevented ||
              event.button !== 0 ||
              event.altKey ||
              event.ctrlKey ||
              event.metaKey ||
              event.shiftKey
            )
              return;
            event.preventDefault();
            onSelect(key);
          }}
        >
          {t(label)}
        </a>
      ))}
    </nav>
  );
}

export default function AdminView({
  activeOrganizationId,
  activeSection,
  sectionPaths,
  boxes,
  boxCollectionStatus,
  onRetryBoxCollection,
  isLoading,
  language,
  profile,
  onResponsableChange,
  onSelectSection,
  onSettingsDirtyChange,
  onCreateZone,
  onUpdateZone,
  onLoadZoneDeletion,
  onDeleteZone,
  onCreateLocationBlock,
  onUpdateLocationBlock,
  onDeleteLocationBlock,
  onSetLocationBlockLocations,
  onAssignBoxLocation,
  onOpenBox,
  onOpenBoxByCode,
  onOpenZone,
  onBatchQualifyBoxes,
  onDeactivateBox,
  onQualifyBox,
  onReactivateBox,
  onEditMeasurement,
  speciesTarget,
  speciesBoxTableVersion,
  onOpenSpecies,
  onOpenMemberSpecies,
  onCloseSpecies,
  onCreateBoxForStrain,
  onSpeciesCodeChanged,
  t,
  zones,
}: {
  activeOrganizationId: number | null;
  activeSection: AdminSectionKey;
  sectionPaths: Readonly<Record<AdminSectionKey, string>>;
  // Species page opened from the Administration > Species catalog.
  speciesTarget: AdminSpeciesTarget | null;
  speciesBoxTableVersion: number;
  onOpenSpecies: (target: AdminSpeciesTarget) => void;
  onOpenMemberSpecies: (speciesId: number) => void;
  onCloseSpecies: () => void;
  // Continues a Strain creation with the existing New Box form (absent: no offer).
  onCreateBoxForStrain?: (strainId: number) => void;
  onSpeciesCodeChanged?: (applied: SpeciesCodeChangeApplied) => void;
  onOpenBoxByCode: (code: string) => void;
  // Only the species catalogue uses the complete institutional box collection.
  boxes: BoxItem[];
  boxCollectionStatus: BoxCollectionStatus;
  onRetryBoxCollection: () => void;
  isLoading: boolean;
  language: Language;
  profile: UserProfile | null;
  onResponsableChange: (organizationId: number, isResponsable: boolean) => void;
  onSelectSection: (section: AdminSectionKey) => void;
  onSettingsDirtyChange: (dirty: boolean) => void;
  onCreateZone: (payload: ThermalZonePayload) => Promise<{ id: number }>;
  onUpdateZone: (
    zoneId: number,
    payload: ThermalZoneUpdatePayload,
  ) => Promise<void>;
  onLoadZoneDeletion: (
    zoneId: number,
  ) => Promise<ThermalZoneDeletionEligibility>;
  onDeleteZone: (zoneId: number) => Promise<void>;
  onCreateLocationBlock: (
    payload: LocationBlockPayload,
  ) => Promise<LocationBlock>;
  onUpdateLocationBlock: (
    blockId: number,
    payload: LocationBlockUpdatePayload,
  ) => Promise<LocationBlock>;
  onDeleteLocationBlock: (blockId: number) => Promise<void>;
  onSetLocationBlockLocations: (
    blockId: number,
    locationIds: number[],
  ) => Promise<void>;
  onAssignBoxLocation: (
    boxId: number,
    payload: BoxInitialLocationPayload,
  ) => Promise<void>;
  onOpenBox: (boxId: number, code: string) => void;
  onOpenZone: (zoneId: number) => void;
  onBatchQualifyBoxes: (
    payload: BoxInventoryBatchQualifyPayload,
  ) => Promise<BoxInventoryBatchResult>;
  onDeactivateBox: (
    boxId: number,
    payload: BoxDeactivatePayload,
  ) => Promise<void>;
  onQualifyBox: (boxId: number, payload: BoxQualifyPayload) => Promise<void>;
  onReactivateBox: (
    boxId: number,
    payload: BoxActivatePayload,
  ) => Promise<void>;
  onEditMeasurement: (measurement: MeasurementCorrectionHandle) => void;
  t: Translator;
  zones: ThermalZone[];
}) {
  if (!profile || !userCanAccessAdministration(profile, activeOrganizationId))
    return null;

  // A Species page is a full entity page, like a Box or a Location: the
  // Administration section list returns with the catalog.
  const isSpeciesPage = activeSection === 'species' && speciesTarget !== null;

  if (isLoading) {
    return (
      <>
        {isSpeciesPage ? (
          <DetailBackButton label={t('back')} onBack={onCloseSpecies} />
        ) : null}
        <PageLoader variant="admin" label={t('admin')} />
      </>
    );
  }

  const activeOrganizationName = profile.active_organization?.name ?? '-';

  return (
    <section className={`admin-panel ${styles.root}`}>
      <div className={`admin-workspace ${sectionNavStyles.workspace}`}>
        {isSpeciesPage ? null : (
          <AdminSectionNav
            activeSection={activeSection}
            sectionPaths={sectionPaths}
            onSelect={onSelectSection}
            t={t}
          />
        )}

        <div className="admin-flow-panel">
          {activeSection === 'accounts' ? (
            <AccountManagementSection
              key={profile.active_organization?.id ?? 'no-organization'}
              language={language}
              organizationName={activeOrganizationName}
              onResponsableChange={onResponsableChange}
              t={t}
            />
          ) : null}

          {activeSection === 'inventory' ? (
            <BoxInventoryAdminSection
              key={profile.active_organization?.id ?? 'no-organization'}
              language={language}
              profile={profile}
              onAssignLocation={onAssignBoxLocation}
              onOpenBox={onOpenBox}
              onOpenMemberSpecies={onOpenMemberSpecies}
              onOpenZone={onOpenZone}
              onBatchQualify={onBatchQualifyBoxes}
              onDeactivate={onDeactivateBox}
              onQualify={onQualifyBox}
              onReactivate={onReactivateBox}
              t={t}
              zones={zones}
            />
          ) : null}

          {activeSection === 'species' && activeOrganizationId != null ? (
            <SpeciesStrainsAdminSection
              key={activeOrganizationId}
              target={speciesTarget}
              organizationId={activeOrganizationId}
              organizationName={profile?.active_organization?.name ?? ''}
              boxes={boxes}
              boxCollectionStatus={boxCollectionStatus}
              onRetryBoxCollection={onRetryBoxCollection}
              language={language}
              onOpenSpecies={onOpenSpecies}
              onOpenMemberSpecies={onOpenMemberSpecies}
              onOpenBox={onOpenBox}
              onOpenZone={onOpenZone}
              onBack={onCloseSpecies}
              onCreateBox={onCreateBoxForStrain}
              onSpeciesCodeChanged={onSpeciesCodeChanged}
              boxTableVersion={speciesBoxTableVersion}
              t={t}
            />
          ) : null}

          {activeSection === 'environment' && activeOrganizationId != null ? (
            <LabConfigurationAdminSection
              key={activeOrganizationId}
              organizationId={activeOrganizationId}
              zones={zones}
              onCreateZone={onCreateZone}
              onUpdateZone={onUpdateZone}
              onLoadZoneDeletion={onLoadZoneDeletion}
              onDeleteZone={onDeleteZone}
              onOpenZone={onOpenZone}
              onCreateLocationBlock={onCreateLocationBlock}
              onUpdateLocationBlock={onUpdateLocationBlock}
              onDeleteLocationBlock={onDeleteLocationBlock}
              onSetLocationBlockLocations={onSetLocationBlockLocations}
              t={t}
            />
          ) : null}

          {activeSection === 'transfers' && activeOrganizationId != null ? (
            <InstitutionalExchangesPage
              key={`${profile.id}:${activeOrganizationId}`}
              organizationId={activeOrganizationId}
              language={language}
              onOpenBox={onOpenBox}
              t={t}
            />
          ) : null}

          {activeSection === 'history' && activeOrganizationId != null ? (
            <AdminAuditSection
              activeOrganizationId={activeOrganizationId}
              key={activeOrganizationId}
              onEditMeasurement={onEditMeasurement}
              onOpenBoxByCode={onOpenBoxByCode}
              t={t}
            />
          ) : null}

          {activeSection === 'institution' && activeOrganizationId != null ? (
            <InstitutionSettingsAdminSection
              key={activeOrganizationId}
              language={language}
              onDirtyChange={onSettingsDirtyChange}
              t={t}
            />
          ) : null}
        </div>
      </div>
    </section>
  );
}
