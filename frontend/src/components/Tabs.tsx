import type { KeyboardEvent } from 'react';

import styles from './Tabs.module.css';

export type TabOption<Value extends string> = {
  value: Value;
  label: string;
  panelId?: string;
};

export default function Tabs<Value extends string>({
  label,
  options,
  value,
  onChange,
  idPrefix,
}: {
  label: string;
  options: readonly TabOption<Value>[];
  value: Value;
  onChange: (value: Value) => void;
  idPrefix: string;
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
      ?.querySelectorAll<HTMLButtonElement>('[role="tab"]')
      [next]?.focus();
    if (options[next].value !== value) onChange(options[next].value);
  }

  return (
    <div className={styles.list} role="tablist" aria-label={label}>
      {options.map((option, index) => {
        const isSelected = option.value === value;
        const tabId = `${idPrefix}-tab-${option.value}`;
        const panelId = option.panelId ?? `${idPrefix}-panel-${option.value}`;
        return (
          <button
            key={option.value}
            id={tabId}
            className={styles.tab}
            type="button"
            role="tab"
            aria-selected={isSelected}
            aria-controls={panelId}
            tabIndex={index === tabStop ? 0 : -1}
            onKeyDown={(event) => handleKeyDown(event, index)}
            onClick={() => onChange(option.value)}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
