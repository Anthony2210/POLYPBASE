import type { CSSProperties, ReactNode } from 'react';

import {
  DEFAULT_BUSY_DELAY_MS,
  useDelayedBusy,
} from '../../hooks/useDelayedBusy';
import styles from './StateComponents.module.css';

export type LoadingBlockShape =
  | 'text'
  | 'heading'
  | 'title'
  | 'row'
  | 'card'
  | 'chart'
  | 'metric'
  | 'control';

const SHAPE_CLASS: Record<LoadingBlockShape, string> = {
  text: styles.shapeText,
  heading: styles.shapeHeading,
  title: styles.shapeTitle,
  row: styles.shapeRow,
  card: styles.shapeCard,
  chart: styles.shapeChart,
  metric: styles.shapeMetric,
  control: styles.shapeControl,
};

export function LoadingBlock({
  shape = 'text',
  className,
  style,
}: {
  shape?: LoadingBlockShape;
  className?: string;
  style?: CSSProperties;
}) {
  return (
    <span
      className={[styles.loadingBlock, SHAPE_CLASS[shape], className]
        .filter(Boolean)
        .join(' ')}
      style={style}
      aria-hidden="true"
    />
  );
}

export function LoadingState({
  isLoading = true,
  delayMs = DEFAULT_BUSY_DELAY_MS,
  label,
  shape = 'row',
  count = 1,
  className,
  children,
}: {
  isLoading?: boolean;
  delayMs?: number;
  label: string;
  shape?: LoadingBlockShape;
  count?: number;
  className?: string;
  children?: ReactNode;
}) {
  const showVisual = useDelayedBusy(isLoading, delayMs);

  if (!isLoading) return null;

  return (
    <div
      className={[styles.loadingState, className].filter(Boolean).join(' ')}
      role="status"
      aria-busy="true"
    >
      <span className="sr-only">{showVisual ? label : ''}</span>
      {showVisual
        ? (children ??
          Array.from(
            { length: count },
            (_, position) => `block-${position}`,
          ).map((blockKey) => <LoadingBlock key={blockKey} shape={shape} />))
        : null}
    </div>
  );
}
