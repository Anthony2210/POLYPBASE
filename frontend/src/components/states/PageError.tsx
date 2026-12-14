import { AlertCircle } from 'lucide-react';
import { type RefObject, useEffect, useRef } from 'react';

import type { Translator } from '../../i18n';
import styles from './StateComponents.module.css';

export function PageError({
  title,
  message,
  onRetry,
  onGoHome,
  isRetrying = false,
  technicalDetails,
  focusAfterRetryRef,
  t,
  className,
}: {
  title?: string;
  message?: string;
  onRetry?: () => void;
  onGoHome?: () => void;
  isRetrying?: boolean;
  technicalDetails?: string | null;
  focusAfterRetryRef?: RefObject<HTMLElement | null>;
  t: Translator;
  className?: string;
}) {
  const retriedRef = useRef(false);

  useEffect(() => {
    return () => {
      if (retriedRef.current) {
        focusAfterRetryRef?.current?.focus({ preventScroll: true });
      }
    };
  }, [focusAfterRetryRef]);

  function handleRetry() {
    if (!onRetry || isRetrying) return;
    retriedRef.current = true;
    onRetry();
  }

  return (
    <section
      className={[styles.pageError, className].filter(Boolean).join(' ')}
      role="alert"
    >
      <div className={styles.screenHeader}>
        <span className={styles.screenIconError} aria-hidden="true">
          <AlertCircle size={24} />
        </span>
        <h2 className={styles.screenTitle}>
          {title ?? t('pageLoadErrorTitle')}
        </h2>
      </div>
      <p className={styles.screenMessage}>
        {message ?? t('commonPageErrorText')}
      </p>
      <div className={styles.screenActions}>
        {onRetry ? (
          <button
            type="button"
            className={[styles.actionButton, styles.actionPrimary].join(' ')}
            onClick={handleRetry}
            disabled={isRetrying}
          >
            {t('commonRetry')}
          </button>
        ) : null}
        {onGoHome ? (
          <button
            type="button"
            className={[styles.actionButton, styles.actionSecondary].join(' ')}
            onClick={onGoHome}
          >
            {t('commonGoHome')}
          </button>
        ) : null}
      </div>
      {technicalDetails ? (
        <details className={styles.technicalDetails}>
          <summary>{t('commonTechnicalDetails')}</summary>
          <pre>{technicalDetails}</pre>
        </details>
      ) : null}
    </section>
  );
}
