import { useEffect, useRef, useState } from 'react';

import type { AccountInvitation } from '../types';
import type { Language, Translator } from '../i18n';
import {
  formatInvitationCountdown,
  getInvitationEmailLanguageLabel,
  getInvitationRowClassName,
  getInvitationView,
  getServerClockOffset,
  INVITATION_EMAIL_LANGUAGES,
  type InvitationsSnapshot,
  needsExpiryRevalidation,
  resolveInvitationEmailLanguage,
  runInvitationRevalidation,
} from '../utils/accountInvitations';
import memberTableStyles from './MemberTable.module.css';
import styles from './AccountInvitationsPanel.module.css';

export type { InvitationsSnapshot };

function wait(ms: number) {
  return new Promise<void>((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

export function AccountInvitationsTable({
  invitations,
  serverNowMs,
  busyIds,
  feedback,
  selectedLanguages,
  onSelectLanguage,
  getDisplayName,
  onResend,
  t,
}: {
  invitations: readonly AccountInvitation[];
  serverNowMs: number;
  busyIds: ReadonlySet<number>;
  feedback: { id: number; tone: 'positive' | 'negative' } | null;
  selectedLanguages?: Readonly<Record<number, Language>>;
  onSelectLanguage?: (invitationId: number, language: Language) => void;
  getDisplayName: (invitation: AccountInvitation) => string;
  onResend: (invitation: AccountInvitation, emailLanguage: Language) => void;
  t: Translator;
}) {
  return (
    <div
      className={`member-table-shell ${memberTableStyles.root} ${styles.root}`}
    >
      <table className="member-table invitation-table">
        <thead>
          <tr>
            <th scope="col">{t('commonMemberUser')}</th>
            <th scope="col">{t('commonMembershipRole')}</th>
            <th scope="col">{t('commonStatus')}</th>
            <th scope="col">{t('manageColValidity')}</th>
            <th scope="col">{t('manageInvitationEmailLanguage')}</th>
            <th scope="col" className="member-action-heading" />
          </tr>
        </thead>
        <tbody>
          {invitations.map((invitation) => {
            const view = getInvitationView(invitation, serverNowMs);
            const name = getDisplayName(invitation);
            const isExpired = view.status === 'expired';
            const isBusy = busyIds.has(invitation.id);
            const storedLanguage = resolveInvitationEmailLanguage(
              invitation.email_language,
            );
            const chosenLanguage =
              selectedLanguages?.[invitation.id] ?? storedLanguage;
            return (
              <tr
                key={invitation.id}
                className={getInvitationRowClassName(
                  view.status,
                  feedback?.id === invitation.id ? feedback.tone : null,
                )}
              >
                <td>
                  <span className="member-identity">
                    <strong>{name}</strong>
                    {invitation.full_name.trim() && invitation.email ? (
                      <small>{invitation.email}</small>
                    ) : null}
                  </span>
                </td>
                <td>
                  <span className="member-role-value">
                    {invitation.role_label}
                  </span>
                </td>
                <td>
                  <span
                    className={
                      isExpired ? 'member-state is-off' : 'member-state is-on'
                    }
                  >
                    {isExpired
                      ? t('manageInvitationExpired')
                      : t('manageInvitationPending')}
                  </span>
                </td>
                <td className="invitation-validity">
                  {view.remainingMs != null && invitation.expires_at ? (
                    <time dateTime={invitation.expires_at}>
                      {`${t('manageInvitationExpiresIn')} ${formatInvitationCountdown(view.remainingMs)}`}
                    </time>
                  ) : (
                    <span aria-hidden="true">-</span>
                  )}
                </td>
                <td className="invitation-language">
                  {invitation.can_resend ? (
                    <select
                      className="invitation-language-select"
                      aria-label={`${t('manageInvitationEmailLanguageFor')} ${name}`}
                      value={chosenLanguage}
                      disabled={isBusy}
                      onChange={(event) =>
                        onSelectLanguage?.(
                          invitation.id,
                          resolveInvitationEmailLanguage(event.target.value),
                        )
                      }
                    >
                      {INVITATION_EMAIL_LANGUAGES.map((option) => (
                        <option key={option.value} value={option.value}>
                          {t(option.labelKey)}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <span className="invitation-language-value">
                      {getInvitationEmailLanguageLabel(storedLanguage, t)}
                    </span>
                  )}
                </td>
                <td className="member-action-cell">
                  {invitation.can_resend ? (
                    <button
                      type="button"
                      className="invitation-resend"
                      aria-label={`${t('manageInvitationResendFor')} ${name}`}
                      aria-disabled={isBusy}
                      aria-busy={isBusy}
                      onClick={() => {
                        if (!isBusy) onResend(invitation, chosenLanguage);
                      }}
                    >
                      {isBusy
                        ? t('manageInvitationResending')
                        : t('manageInvitationResend')}
                    </button>
                  ) : null}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export default function AccountInvitationsPanel({
  snapshot,
  busyIds,
  feedback,
  getDisplayName,
  onResend,
  onRevalidate,
  t,
}: {
  snapshot: InvitationsSnapshot;
  busyIds: ReadonlySet<number>;
  feedback: { id: number; tone: 'positive' | 'negative' } | null;
  getDisplayName: (invitation: AccountInvitation) => string;
  onResend: (invitation: AccountInvitation, emailLanguage: Language) => void;
  // Resolves true when fresh backend state was applied.
  onRevalidate: () => Promise<boolean>;
  t: Translator;
}) {
  const { invitations, serverTime, receivedAtMs } = snapshot;
  const offsetMs = getServerClockOffset(serverTime, receivedAtMs);
  const [localNowMs, setLocalNowMs] = useState(() => Date.now());
  const [draftLanguages, setDraftLanguages] = useState<
    Record<number, { base: Language; selected: Language }>
  >({});
  const serverNowMs = localNowMs + offsetMs;
  const hasPending = invitations.some(
    (invitation) =>
      getInvitationView(invitation, serverNowMs).status === 'pending',
  );
  const needsRevalidation = invitations.some((invitation) =>
    needsExpiryRevalidation(invitation, serverNowMs),
  );
  const revalidationsRef = useRef(0);

  // The local clock only drives the display; it ticks while a countdown is visible.
  useEffect(() => {
    setLocalNowMs(Date.now());
    if (!hasPending) return undefined;
    const timer = window.setInterval(() => setLocalNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasPending, snapshot]);

  // A row the local clock calls expired is only resendable once the backend
  // agrees, so ask it again with bounded retries. A failed refresh leaves the
  // error with its retry action visible in the section.
  useEffect(() => {
    if (!needsRevalidation) {
      revalidationsRef.current = 0;
      return undefined;
    }
    let cancelled = false;
    runInvitationRevalidation({
      attempts: revalidationsRef,
      revalidate: onRevalidate,
      wait,
      isCancelled: () => cancelled,
    });
    return () => {
      cancelled = true;
    };
  }, [needsRevalidation, snapshot]);

  const selectedLanguages: Record<number, Language> = {};
  for (const invitation of invitations) {
    const stored = resolveInvitationEmailLanguage(invitation.email_language);
    const draft = draftLanguages[invitation.id];
    selectedLanguages[invitation.id] =
      invitation.can_resend && draft && draft.base === stored
        ? draft.selected
        : stored;
  }

  function handleSelectLanguage(invitationId: number, language: Language) {
    const invitation = invitations.find((item) => item.id === invitationId);
    if (!invitation?.can_resend) return;
    const stored = resolveInvitationEmailLanguage(invitation.email_language);
    setDraftLanguages((current) => ({
      ...current,
      [invitationId]: { base: stored, selected: language },
    }));
  }

  return (
    <AccountInvitationsTable
      invitations={invitations}
      serverNowMs={serverNowMs}
      busyIds={busyIds}
      feedback={feedback}
      selectedLanguages={selectedLanguages}
      onSelectLanguage={handleSelectLanguage}
      getDisplayName={getDisplayName}
      onResend={onResend}
      t={t}
    />
  );
}
