import type { KeyboardEvent } from 'react';

import styles from './SegmentedControl.module.css';

export default function SegmentedControl<Value extends string>({
  label,
  options,
  value,
  onChange,
  compact = false,
  inline = false,
  manual = false,
  disabled = false,
  variant = 'default',
}: {
  label: string;
  options: readonly { value: Value; label: string; ariaLabel?: string }[];
  value: Value;
  onChange: (value: Value) => void;
  compact?: boolean;
  inline?: boolean;
  manual?: boolean;
  disabled?: boolean;
  /** 'embedded' integrates the tray inside a search surface with a soft well and elevated active pill. */
  variant?: 'default' | 'embedded';
}) {
  const tabStop = Math.max(
    0,
    options.findIndex((option) => option.value === value),
  );

  function handleKeyDown(
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
      return;
    let next: number;
    switch (event.key) {
      case 'ArrowLeft':
        next = (index - 1 + options.length) % options.length;
        break;
      case 'ArrowRight':
        next = (index + 1) % options.length;
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = options.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    event.currentTarget.parentElement
      ?.querySelectorAll<HTMLButtonElement>('button')
      [next]?.focus();
    if (!manual && options[next].value !== value) onChange(options[next].value);
  }

  return (
    <fieldset
      className={[
        styles.control,
        compact && styles.compact,
        inline && styles.inline,
        variant === 'embedded' && styles.embedded,
      ]
        .filter(Boolean)
        .join(' ')}
      aria-label={label}
      disabled={disabled}
    >
      {options.map((option, index) => (
        <button
          key={option.value}
          type="button"
          aria-label={option.ariaLabel}
          aria-pressed={option.value === value}
          tabIndex={index === tabStop ? 0 : -1}
          onKeyDown={(event) => handleKeyDown(event, index)}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </fieldset>
  );
}
