import { type ReactNode, useEffect, useRef } from 'react';

import styles from './Checkbox.module.css';

/**
 * Shared checkbox: the box sits on the same line as its label, an optional
 * secondary line sits below, and the whole label is the click target. The box
 * size comes from the base rule in `styles/components/forms.css`; on coarse
 * pointers the label grows to a 44 px hit area without enlarging the box.
 *
 * `indeterminate` is a visual state only: pass the mixed value through
 * `checked` and set `indeterminate` when the selection is partial.
 */
export default function Checkbox({
  label,
  secondary,
  checked,
  onChange,
  disabled = false,
  indeterminate = false,
  name,
  value,
  id,
  className,
  'aria-label': ariaLabel,
}: {
  label: ReactNode;
  secondary?: ReactNode;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  indeterminate?: boolean;
  name?: string;
  value?: string;
  id?: string;
  className?: string;
  'aria-label'?: string;
}) {
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (inputRef.current) inputRef.current.indeterminate = indeterminate;
  }, [indeterminate]);

  return (
    <label
      className={[styles.root, className].filter(Boolean).join(' ')}
      data-disabled={disabled || undefined}
    >
      <input
        ref={inputRef}
        type="checkbox"
        className={styles.box}
        checked={checked}
        disabled={disabled}
        name={name}
        value={value}
        id={id}
        aria-label={ariaLabel}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span className={styles.text}>
        <span className={styles.label}>{label}</span>
        {secondary ? (
          <span className={styles.secondary}>{secondary}</span>
        ) : null}
      </span>
    </label>
  );
}
