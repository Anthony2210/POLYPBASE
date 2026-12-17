import type { ReactNode } from 'react';
import styles from './FilterBar.module.css';
import PolypbaseIcon from './PolypbaseIcon';

export type FilterBarProps = {
  ariaLabel: string;
  title: string;
  shown?: number;
  total?: number;
  showingLabel?: string;
  onReset?: () => void;
  resetDisabled?: boolean;
  resetLabel?: string;
  className?: string;
  headerClassName?: string;
  fieldsClassName?: string;
  headerAside?: ReactNode;
  footer?: ReactNode;
  children: ReactNode;
};

export default function FilterBar({
  ariaLabel,
  title,
  shown,
  total,
  showingLabel,
  onReset,
  resetDisabled = false,
  resetLabel,
  className,
  headerClassName,
  fieldsClassName,
  headerAside,
  footer,
  children,
}: FilterBarProps) {
  const showCount =
    shown !== undefined && total !== undefined && Boolean(showingLabel);

  return (
    <section
      className={className ? `${styles.card} ${className}` : styles.card}
      aria-label={ariaLabel}
    >
      <header
        className={
          headerClassName
            ? `${styles.header} ${headerClassName}`
            : styles.header
        }
      >
        <div>
          <strong>{title}</strong>
          {showCount ? (
            <span>
              <b>{shown}</b>/{total} {showingLabel}
            </span>
          ) : null}
        </div>
        {headerAside}
        {onReset && resetLabel ? (
          <button type="button" disabled={resetDisabled} onClick={onReset}>
            <span className="button-icon-label">
              <PolypbaseIcon name="reset-filter" size={15} />
              {resetLabel}
            </span>
          </button>
        ) : null}
      </header>
      <div
        className={
          fieldsClassName
            ? `${styles.fields} ${fieldsClassName}`
            : styles.fields
        }
      >
        {children}
      </div>
      {footer}
    </section>
  );
}
