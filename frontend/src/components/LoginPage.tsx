import { type FormEvent, useEffect, useMemo, useRef, useState } from 'react';

import { ApiError, apiEnsureCsrfCookie, apiPost } from '../api/client';
import { setStoredInterfaceLanguage, type Translator } from '../i18n';
import styles from './AuthLayout.module.css';

type SessionLoginResponse = {
  interface_language: string;
};

type Props = {
  onAuthenticated: () => void;
  t: Translator;
  skipOrganizationContext?: boolean;
};

export default function LoginPage({
  onAuthenticated,
  t,
  skipOrganizationContext = false,
}: Props) {
  const requestOptions = useMemo(
    () =>
      skipOrganizationContext
        ? { skipOrganizationContext: true, cache: 'no-store' as const }
        : undefined,
    [skipOrganizationContext],
  );
  const emailRef = useRef<HTMLInputElement | null>(null);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // "Forgot password" runs inside this page rather than on its own route: the
  // user only leaves it through the link received by email.
  const [isForgotMode, setIsForgotMode] = useState(false);
  const [resetEmail, setResetEmail] = useState('');
  const [resetSent, setResetSent] = useState(false);

  useEffect(() => {
    emailRef.current?.focus();
    void apiEnsureCsrfCookie(requestOptions).catch(() => undefined);
  }, [requestOptions]);

  async function handleForgotSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isSubmitting) return;

    setIsSubmitting(true);
    setError(null);

    try {
      await apiEnsureCsrfCookie(requestOptions);
      await apiPost<void>(
        '/api/auth/password-reset/',
        { email: resetEmail },
        requestOptions,
      );
      // The API answers the same way whether or not the address is known, so the
      // confirmation must stay just as neutral here.
      setResetSent(true);
    } catch {
      setError(t('forgotPasswordSendError'));
    } finally {
      setIsSubmitting(false);
    }
  }

  function backToLogin() {
    setIsForgotMode(false);
    setResetSent(false);
    setResetEmail('');
    setError(null);
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isSubmitting) return;

    setIsSubmitting(true);
    setError(null);

    try {
      await apiEnsureCsrfCookie(requestOptions);
      const session = await apiPost<SessionLoginResponse>(
        '/api/auth/session/',
        { email, password },
        requestOptions,
      );
      setStoredInterfaceLanguage(session.interface_language);
      onAuthenticated();
    } catch (requestError) {
      if (requestError instanceof ApiError && requestError.status === 400) {
        setError(t('loginInvalidCredentials'));
      } else {
        setError(t('loginUnavailable'));
      }
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <main className={`${styles.screen} login-screen`}>
      <section
        className={`${styles.content} login-content`}
        aria-labelledby="login-title"
      >
        <div className={`${styles.brand} login-brand`}>
          <span className="brand-mark" aria-hidden="true">
            <img src="/jellyfish.svg" alt="" />
          </span>
          <div>
            <p className="eyebrow">Polypbase</p>
            <strong>{t('laboratoryTracking')}</strong>
          </div>
        </div>

        {isForgotMode ? (
          <form
            className={`${styles.form} login-form`}
            onSubmit={handleForgotSubmit}
          >
            <header>
              <h1 id="login-title">{t('forgotPasswordTitle')}</h1>
              <p>{t('forgotPasswordIntro')}</p>
            </header>

            {resetSent ? (
              <>
                <p className={`${styles.success} login-success`} role="status">
                  {t('forgotPasswordSent')}
                </p>
                <button
                  className={`${styles.submit} login-submit`}
                  type="button"
                  onClick={backToLogin}
                >
                  {t('backToLogin')}
                </button>
              </>
            ) : (
              <>
                <label>
                  {t('emailAddress')}
                  <input
                    autoComplete="email"
                    disabled={isSubmitting}
                    required
                    type="email"
                    value={resetEmail}
                    onChange={(event) => setResetEmail(event.target.value)}
                  />
                </label>

                {error ? (
                  <p className={`${styles.error} login-error`} role="alert">
                    {error}
                  </p>
                ) : null}

                <button
                  className={`${styles.submit} login-submit`}
                  type="submit"
                  disabled={isSubmitting}
                >
                  {isSubmitting
                    ? t('forgotPasswordSending')
                    : t('forgotPasswordSend')}
                </button>
                <button
                  className={`${styles.link} login-link`}
                  type="button"
                  onClick={backToLogin}
                >
                  {t('backToLogin')}
                </button>
              </>
            )}
          </form>
        ) : (
          <form className={`${styles.form} login-form`} onSubmit={handleSubmit}>
            <header>
              <h1 id="login-title">{t('loginTitle')}</h1>
              <p>{t('loginIntro')}</p>
            </header>

            <label>
              {t('emailAddress')}
              <input
                ref={emailRef}
                autoComplete="email"
                disabled={isSubmitting}
                required
                type="email"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
              />
            </label>

            <label>
              {t('password')}
              <input
                autoComplete="current-password"
                disabled={isSubmitting}
                required
                type="password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
              />
            </label>

            {error ? (
              <p className={`${styles.error} login-error`} role="alert">
                {error}
              </p>
            ) : null}

            <button
              className={`${styles.submit} login-submit`}
              type="submit"
              disabled={isSubmitting}
            >
              {isSubmitting ? t('loginInProgress') : t('loginAction')}
            </button>

            <button
              className={`${styles.link} login-link`}
              type="button"
              onClick={() => {
                setIsForgotMode(true);
                setError(null);
              }}
            >
              {t('forgotPasswordAction')}
            </button>
          </form>
        )}
      </section>
    </main>
  );
}
