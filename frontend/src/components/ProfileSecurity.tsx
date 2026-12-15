import {
  type FormEvent,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';

import { ApiError, apiGet, apiPost } from '../api/client';
import { useDialogFocusTrap } from '../hooks/useDialogFocusTrap';
import { useIsDesktopApp } from '../hooks/useIsDesktopApp';
import { useIsPhoneLayout } from '../hooks/useIsPhoneLayout';
import type { TranslationKey, Translator } from '../i18n';
import ModalPortal from './ModalPortal';
import styles from './ProfileSecurity.module.css';
import ProfileSessionDates from './ProfileSessionDates';
import { LoadingState } from './states';

type Session = {
  id: string;
  device: 'desktop' | 'tablet' | 'phone' | 'unknown';
  browser: string | null;
  os: string | null;
  signed_in_at: string | null;
  last_activity_at: string | null;
  current: boolean;
};

type SessionList =
  | { status: 'loading' | 'error' }
  | { status: 'ready'; sessions: Session[] };
type CloseTarget = { session: Session } | 'others';

const sessionsUrl = '/api/profile/sessions/';
const accountRequest = { skipOrganizationContext: true } as const;
const deviceKeys: Record<Session['device'], TranslationKey> = {
  desktop: 'profileDeviceDesktop',
  tablet: 'profileDeviceTablet',
  phone: 'profileDevicePhone',
  unknown: 'profileDeviceUnknown',
};

function sessionLabel(
  { device, browser, os, signed_in_at }: Session,
  t: Translator,
) {
  if (device === 'unknown' && signed_in_at === null)
    return t('profileSessionLegacy');

  const details =
    browser && os
      ? t('profileSessionBrowserText')
          .replace('{browser}', () => browser)
          .replace('{os}', () => os)
      : browser || os;
  const deviceLabel = t(deviceKeys[device]);
  return details
    ? t('profileSessionDeviceText')
        .replace('{device}', () => deviceLabel)
        .replace('{details}', () => details)
    : deviceLabel;
}

export default function ProfileSecurity({
  email,
  t,
}: {
  email: string;
  t: Translator;
}) {
  const isPhone = useIsPhoneLayout();
  return (
    <>
      <PasswordLink email={email} isPhone={isPhone} t={t} />
      <Sessions isPhone={isPhone} t={t} />
    </>
  );
}

function PasswordLink({
  email,
  isPhone,
  t,
}: {
  email: string;
  isPhone: boolean;
  t: Translator;
}) {
  const [isSending, setIsSending] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<TranslationKey | null>(null);

  async function sendLink() {
    if (isSending || !email) return;
    setIsSending(true);
    setSent(false);
    setError(null);
    try {
      await apiPost<void>(
        '/api/profile/password-link/',
        undefined,
        accountRequest,
      );
      setSent(true);
    } catch (requestError) {
      const status =
        requestError instanceof ApiError ? requestError.status : null;
      setError(
        status === 429
          ? 'profileSecurityThrottledError'
          : 'profilePasswordLinkError',
      );
    } finally {
      setIsSending(false);
    }
  }

  return (
    <section
      className={`profile-block profile-security-card ${styles.card}`}
      data-phone={isPhone}
    >
      <div className="section-title">
        <h2>{t('password')}</h2>
      </div>
      <div className={styles.actionRow}>
        <div className={styles.copy}>
          {email ? (
            <>
              <p>
                {t('profilePasswordLinkEmailText').replace(
                  '{email}',
                  () => email,
                )}
              </p>
              <p className="muted">{t('profilePasswordLinkHelp')}</p>
            </>
          ) : (
            <p className="muted">{t('profilePasswordNoEmailText')}</p>
          )}
        </div>
        <button
          type="button"
          className={`secondary-button ${styles.control}`}
          disabled={!email || isSending}
          onClick={sendLink}
        >
          {isSending ? t('loading') : t('profilePasswordLinkAction')}
        </button>
      </div>
      <div role="status">{sent ? t('profilePasswordLinkSentMessage') : ''}</div>
      {error && (
        <p className="inline-error" role="alert">
          {t(error)}
        </p>
      )}
    </section>
  );
}

function Sessions({ isPhone, t }: { isPhone: boolean; t: Translator }) {
  const [list, setList] = useState<SessionList>({ status: 'loading' });

  const [target, setTarget] = useState<CloseTarget | null>(null);
  const [notice, setNotice] = useState<'closed' | 'stale' | null>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const focusTitle = useRef(false);

  useEffect(() => {
    if (list.status !== 'loading') return;

    const controller = new AbortController();
    void apiGet<Session[]>(sessionsUrl, {
      ...accountRequest,
      cache: 'no-store',
      signal: controller.signal,
    }).then(
      (sessions) => {
        if (!controller.signal.aborted) setList({ status: 'ready', sessions });
      },
      () => {
        if (!controller.signal.aborted) setList({ status: 'error' });
      },
    );
    return () => controller.abort();
  }, [list.status]);

  useLayoutEffect(() => {
    if (!target && focusTitle.current) {
      focusTitle.current = false;
      titleRef.current?.focus({ preventScroll: true });
    }
  });

  function refresh() {
    focusTitle.current = true;
    setList({ status: 'loading' });
  }

  function handleCloseResult(closed: CloseTarget, stale: boolean) {
    focusTitle.current = true;
    setTarget(null);
    setNotice(stale ? 'stale' : 'closed');
    if (stale) {
      refresh();
    } else {
      setList((current) =>
        current.status === 'ready'
          ? {
              status: 'ready',
              sessions: current.sessions.filter(
                (session) =>
                  session.current ||
                  (closed !== 'others' && session.id !== closed.session.id),
              ),
            }
          : current,
      );
    }
  }

  function openDialog(next: CloseTarget) {
    setNotice(null);
    setTarget(next);
  }

  const sessions = list.status === 'ready' ? list.sessions : [];
  const now = new Date();
  return (
    <section
      className={`profile-block profile-security-card ${styles.card}`}
      data-phone={isPhone}
    >
      <div className={`section-title ${styles.actionRow}`}>
        <div>
          <h2 ref={titleRef} tabIndex={-1}>
            {t('profileSessionsTitle')}
          </h2>
          <p>{t('profileSessionsDescription')}</p>
        </div>
        {sessions.some((session) => !session.current) && (
          <button
            type="button"
            className={`secondary-button ${styles.control}`}
            onClick={() => openDialog('others')}
          >
            {t('profileSessionsCloseOthersAction')}
          </button>
        )}
      </div>
      <div role="status">
        {notice === 'closed' ? t('profileSessionsClosedMessage') : ''}
      </div>
      {notice === 'stale' && (
        <p className="inline-error" role="alert">
          {t('profileSessionStaleError')}
        </p>
      )}
      {list.status === 'loading' && (
        <LoadingState label={t('loading')} shape="row" count={2} />
      )}
      {list.status === 'error' && (
        <>
          <p className="inline-error" role="alert">
            {t('profileSessionsLoadError')}
          </p>
          <button
            type="button"
            className={`secondary-button ${styles.control}`}
            onClick={refresh}
          >
            {t('commonRetry')}
          </button>
        </>
      )}
      {list.status === 'ready' &&
        (sessions.length === 0 ? (
          <p className="muted">{t('profileSessionsEmpty')}</p>
        ) : (
          // Safari drops list semantics when the markers are hidden with CSS.
          // biome-ignore lint/a11y/noRedundantRoles: Preserve the list role in Safari.
          <ul className={styles.sessions} role="list">
            {sessions.map((session) => (
              <li
                className={`${styles.session} ${styles.actionRow}`}
                key={session.id}
              >
                <div className={styles.copy}>
                  <p className={styles.sessionIdentity}>
                    <strong id={`profile-session-${session.id}`}>
                      {sessionLabel(session, t)}
                    </strong>
                    {session.current && (
                      <span className="muted">
                        {t('profileSessionCurrent')}
                      </span>
                    )}
                  </p>
                  <ProfileSessionDates
                    signedIn={session.signed_in_at}
                    lastActivity={session.last_activity_at}
                    now={now}
                    t={t}
                  />
                </div>
                {!session.current && (
                  <button
                    type="button"
                    className={`secondary-button ${styles.control}`}
                    aria-describedby={`profile-session-${session.id}`}
                    onClick={() => openDialog({ session })}
                  >
                    {t('close')}
                  </button>
                )}
              </li>
            ))}
          </ul>
        ))}
      {sessions.length > 0 && (
        <p className="muted">{t('profileSessionsCloseHelp')}</p>
      )}
      {target && (
        <CloseSessionDialog
          target={target}
          onCancel={() => setTarget(null)}
          onResult={handleCloseResult}
          t={t}
        />
      )}
    </section>
  );
}

function CloseSessionDialog({
  target,
  onCancel,
  onResult,
  t,
}: {
  target: CloseTarget;
  onCancel: () => void;
  onResult: (target: CloseTarget, stale: boolean) => void;
  t: Translator;
}) {
  const titleId = useId();
  const errorId = useId();
  const isDesktop = useIsDesktopApp();
  const passwordRef = useRef<HTMLInputElement>(null);
  const submitting = useRef(false);
  const [isBusy, setIsBusy] = useState(false);
  const [error, setError] = useState<TranslationKey | null>(null);
  const passwordError =
    error === 'profileSessionPasswordError' ||
    error === 'profileSessionPasswordRequired';

  // biome-ignore lint/correctness/useExhaustiveDependencies: Open the native modal on mount before the shared focus hook runs.
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    const opener = document.activeElement;
    dialog?.showModal();
    return () => {
      dialog?.close();
      if (opener instanceof HTMLElement && opener.isConnected)
        opener.focus({ preventScroll: true });
    };
  }, []);

  function cancel() {
    if (!submitting.current) onCancel();
  }

  const { dialogRef } = useDialogFocusTrap<HTMLDialogElement>({
    isOpen: true,
    onClose: cancel,
    initialFocusRef: passwordRef,
  });

  async function closeSession(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const input = passwordRef.current;
    if (!input || submitting.current) return;
    const password = input.value;
    input.focus();
    if (!password) {
      setError('profileSessionPasswordRequired');
      return;
    }
    input.value = '';
    submitting.current = true;
    setIsBusy(true);
    setError(null);
    const suffix =
      target === 'others'
        ? 'close-others/'
        : `${encodeURIComponent(target.session.id)}/close/`;
    try {
      await apiPost<void>(
        `${sessionsUrl}${suffix}`,
        { password },
        accountRequest,
      );
      onResult(target, false);
    } catch (requestError) {
      const status =
        requestError instanceof ApiError ? requestError.status : null;
      if (status === 404) onResult(target, true);
      else if (status === 400) setError('profileSessionPasswordError');
      else if (status === 429) setError('profileSecurityThrottledError');
      else setError('commonRequestFailed');
    } finally {
      submitting.current = false;
      setIsBusy(false);
    }
  }

  const title =
    target === 'others'
      ? t('profileSessionsCloseOthersTitle')
      : t('profileSessionCloseTitle').replace('{device}', () =>
          sessionLabel(target.session, t),
        );

  return (
    <ModalPortal>
      <dialog
        ref={dialogRef}
        className={styles.dialog}
        data-full-width={!isDesktop}
        aria-modal="true"
        aria-labelledby={titleId}
        onCancel={(event) => {
          event.preventDefault();
          cancel();
        }}
      >
        <h2 id={titleId}>{title}</h2>
        <form className={styles.form} onSubmit={closeSession} noValidate>
          <label>
            {t('password')}
            <input
              ref={passwordRef}
              name="password"
              type="password"
              autoComplete="current-password"
              required
              readOnly={isBusy}
              aria-invalid={passwordError || undefined}
              aria-describedby={passwordError ? errorId : undefined}
              onChange={() => {
                if (passwordError) setError(null);
              }}
            />
          </label>
          {error && (
            <p id={errorId} className="inline-error" role="alert">
              {t(error)}
            </p>
          )}
          <div className={styles.actions}>
            <button
              type="button"
              className={`secondary-button ${styles.control}`}
              disabled={isBusy}
              onClick={cancel}
            >
              {t('cancel')}
            </button>
            <button
              type="submit"
              className={`primary-button ${styles.control}`}
              disabled={isBusy}
            >
              {isBusy
                ? t('loading')
                : t(
                    target === 'others'
                      ? 'profileSessionsCloseOthersAction'
                      : 'profileSessionCloseAction',
                  )}
            </button>
          </div>
        </form>
      </dialog>
    </ModalPortal>
  );
}
