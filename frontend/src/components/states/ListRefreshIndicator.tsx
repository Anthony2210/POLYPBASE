import type { ReactNode } from 'react';

import {
  DEFAULT_BUSY_DELAY_MS,
  useDelayedBusy,
} from '../../hooks/useDelayedBusy';
import styles from './StateComponents.module.css';

/**
 * Keeps previous list rows visible but dimmed with a thin progress bar on top
 * while a filter or page change refreshes, avoiding any layout jump.
 */
export function ListRefreshIndicator({
  isRefreshing,
  delayMs = DEFAULT_BUSY_DELAY_MS,
  label,
  children,
  className,
}: {
  isRefreshing: boolean;
  delayMs?: number;
  label: string;
  children: ReactNode;
  className?: string;
}) {
  const showVisual = useDelayedBusy(isRefreshing, delayMs);

  return (
    <div
      className={[styles.listRefreshContainer, className]
        .filter(Boolean)
        .join(' ')}
      aria-busy={isRefreshing}
    >
      <span className="sr-only" role="status">
        {showVisual ? label : ''}
      </span>
      <div
        className={[
          styles.listRefreshBarTrack,
          showVisual ? styles.listRefreshBarTrackActive : '',
        ]
          .filter(Boolean)
          .join(' ')}
        aria-hidden="true"
      >
        {showVisual ? <span className={styles.listRefreshBarFill} /> : null}
      </div>
      <div
        className={[
          styles.listRefreshContent,
          showVisual ? styles.listRefreshContentDimmed : '',
        ]
          .filter(Boolean)
          .join(' ')}
      >
        {children}
      </div>
    </div>
  );
}
