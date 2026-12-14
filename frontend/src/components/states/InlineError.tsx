import { AlertCircle } from 'lucide-react';
import { type ReactNode, type RefObject, useEffect, useRef } from 'react';

import styles from './StateComponents.module.css';

export function InlineError({
  title,
  message,
  onRetry,
  retryLabel,
  isRetrying = false,
  compact = false,
  icon,
  focusAfterRetryRef,
  className,
}: {
  title: string;
  message: string;
  onRetry?: () => void;
  retryLabel?: string;
  isRetrying?: boolean;
  compact?: boolean;
  icon?: ReactNode;
  focusAfterRetryRef?: RefObject<HTMLElement | null>;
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
      className={[
        styles.inlineError,
        compact ? styles.inlineErrorCompact : '',
        className,
      ]
        .filter(Boolean)
        .join(' ')}
      role="alert"
    >
      <div className={styles.inlineErrorBody}>
        <span className={styles.inlineErrorIcon} aria-hidden="true">
          {icon ?? <AlertCircle size={20} />}
        </span>
        <div className={styles.inlineErrorCopy}>
          <h3 className={styles.inlineErrorTitle}>{title}</h3>
          <p className={styles.inlineErrorMessage}>{message}</p>
        </div>
      </div>
      {onRetry && retryLabel ? (
        <button
          type="button"
          className={[styles.actionButton, styles.actionSecondary].join(' ')}
          onClick={handleRetry}
          disabled={isRetrying}
        >
          {retryLabel}
        </button>
      ) : null}
    </section>
  );
}
