import { FilterX, Inbox } from 'lucide-react';
import type { ReactNode, Ref } from 'react';

import styles from './StateComponents.module.css';

export type EmptyStateAction = {
  label: string;
  onClick: () => void;
  variant?: 'primary' | 'secondary';
  buttonRef?: Ref<HTMLButtonElement>;
};

export function EmptyState({
  title,
  description,
  variant = 'empty',
  icon,
  action = null,
  canAct = true,
  compact = false,
  className,
}: {
  title: string;
  description?: string;
  variant?: 'empty' | 'filtered';
  icon?: ReactNode;
  action?: EmptyStateAction | null;
  canAct?: boolean;
  compact?: boolean;
  className?: string;
}) {
  const showAction = Boolean(action && canAct);
  const buttonStyle =
    action?.variant === 'primary'
      ? styles.actionPrimary
      : styles.actionSecondary;

  return (
    <div
      className={[
        styles.emptyState,
        compact ? styles.emptyStateCompact : '',
        className,
      ]
        .filter(Boolean)
        .join(' ')}
      role="status"
    >
      <span className={styles.emptyStateIcon} aria-hidden="true">
        {icon ??
          (variant === 'filtered' ? (
            <FilterX size={24} />
          ) : (
            <Inbox size={24} />
          ))}
      </span>
      <strong className={styles.emptyStateTitle}>{title}</strong>
      {description ? (
        <p className={styles.emptyStateDescription}>{description}</p>
      ) : null}
      {showAction && action ? (
        <div className={styles.emptyStateAction}>
          <button
            ref={action.buttonRef}
            type="button"
            className={[styles.actionButton, buttonStyle].join(' ')}
            onClick={action.onClick}
          >
            {action.label}
          </button>
        </div>
      ) : null}
    </div>
  );
}
