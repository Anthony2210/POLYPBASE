import { AlertTriangle } from 'lucide-react';
import { type RefObject, useEffect, useRef } from 'react';

import type { Translator } from '../../i18n';
import { getDocumentLocale } from '../../utils/dateFormat';
import styles from './StateComponents.module.css';

export function formatStaleTime(
  updatedAt: Date | number | string,
  locale = getDocumentLocale(),
): string {
  const date = updatedAt instanceof Date ? updatedAt : new Date(updatedAt);
  if (Number.isNaN(date.getTime())) return '--:--';
  return new Intl.DateTimeFormat(locale, {
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}

/**
 * Shown above a list when a refresh fails while keeping the last loaded data
 * visible ("La liste affichée date de HH:MM" + "Réessayer").
 */
export function StaleDataBanner({
  updatedAt,
  onRetry,
  isRetrying = false,
  locale,
  message,
  retryLabel,
  focusAfterRetryRef,
  t,
  className,
}: {
  updatedAt: Date | number | string;
  onRetry: () => void;
  isRetrying?: boolean;
  locale?: string;
  message?: string;
  retryLabel?: string;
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
    if (isRetrying) return;
    retriedRef.current = true;
    onRetry();
  }

  const timeText = formatStaleTime(updatedAt, locale);
  const bannerText =
    message ?? t('commonStaleListBanner').replace('{time}', timeText);

  return (
    <div
      className={[styles.staleBanner, className].filter(Boolean).join(' ')}
      role="alert"
    >
      <div className={styles.staleBannerBody}>
        <span className={styles.staleBannerIcon} aria-hidden="true">
          <AlertTriangle size={18} />
        </span>
        <p className={styles.staleBannerMessage}>{bannerText}</p>
      </div>
      <button
        type="button"
        className={[styles.actionButton, styles.actionSecondary].join(' ')}
        onClick={handleRetry}
        disabled={isRetrying}
      >
        {retryLabel ?? t('commonRetry')}
      </button>
    </div>
  );
}
