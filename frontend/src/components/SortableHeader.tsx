import { ArrowDown, ArrowUp, ChevronsUpDown } from 'lucide-react';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useAnchoredPopover } from '../hooks/useAnchoredPopover';
import type { Translator } from '../i18n';
import {
  nextTableSort,
  type SortDirection,
  type SortKind,
  type TableSort,
} from '../utils/tableSorting';
import { fillTemplate } from '../utils/template';
import styles from './SortableHeader.module.css';

export type SortOption<Key extends string> = {
  key: Key;
  label: string;
  kind: SortKind;
};

type SortableHeaderProps<Key extends string> = {
  label: string;
  options: readonly [SortOption<Key>, ...SortOption<Key>[]];
  sort: TableSort<Key> | null;
  onSort: (sort: TableSort<Key>) => void;
  t: Translator;
  /** Use columnheader only under a semantic ARIA table or grid row. */
  as?: 'th' | 'columnheader' | 'div';
  className?: string;
  disabled?: boolean;
  /** Optional themed host; it must be outside any clipping ancestor. */
  portalHost?: HTMLElement | null;
};

function SortIndicator({ direction }: { direction?: SortDirection }) {
  const Icon =
    direction === 'ascending'
      ? ArrowUp
      : direction === 'descending'
        ? ArrowDown
        : ChevronsUpDown;
  return (
    <Icon
      className={styles.indicator}
      data-active={!!direction || undefined}
      aria-hidden="true"
    />
  );
}

export function SortableHeader<Key extends string>({
  label,
  options,
  sort,
  onSort,
  t,
  as = 'div',
  className,
  disabled,
  portalHost,
}: SortableHeaderProps<Key>) {
  const multiple = options.length > 1;
  const selected = options.find((option) => option.key === sort?.key);
  const direction = selected ? sort?.direction : undefined;
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const focusLast = useRef(false);
  const close = useCallback((restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) trigger.current?.focus();
  }, []);
  const isOpen = open && !disabled && multiple;
  const { anchorRef, panelRef, position, id } =
    useAnchoredPopover<HTMLButtonElement>(isOpen, close, 'start', true);
  const setTrigger = useCallback(
    (node: HTMLButtonElement | null) => {
      trigger.current = node;
      anchorRef.current = node;
    },
    [anchorRef],
  );

  useLayoutEffect(() => {
    if (open && !isOpen) close();
    if (!isOpen || position.visibility !== 'visible') return;
    const items = panelRef.current?.querySelectorAll<HTMLButtonElement>(
      '[role="menuitemradio"]',
    );
    if (items?.length) items[focusLast.current ? items.length - 1 : 0]?.focus();
  }, [close, isOpen, open, panelRef, position.visibility]);

  function choose(option: SortOption<Key>) {
    if (isOpen) close(true);
    onSort(nextTableSort(sort, option.key, option.kind));
  }

  const buttonId = `${id}-title`;
  const statusId = `${id}-status`;
  const content = (
    <>
      <button
        ref={setTrigger}
        id={buttonId}
        className={styles.trigger}
        type="button"
        disabled={disabled}
        aria-haspopup={multiple ? 'menu' : undefined}
        aria-expanded={multiple ? isOpen : undefined}
        aria-controls={isOpen ? id : undefined}
        aria-describedby={
          direction && (multiple || as === 'div') ? statusId : undefined
        }
        onClick={() => {
          if (multiple) {
            focusLast.current = false;
            setOpen(!isOpen);
          } else choose(options[0]);
        }}
        onKeyDown={(event) => {
          if (
            !multiple ||
            (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')
          )
            return;
          event.preventDefault();
          focusLast.current = event.key === 'ArrowUp';
          setOpen(true);
        }}
      >
        <span className={styles.label}>{label}</span>
        <SortIndicator direction={direction} />
      </button>
      <span className="sr-only" id={statusId} role="status" aria-atomic="true">
        {selected && direction
          ? fillTemplate(
              t(
                direction === 'ascending'
                  ? 'commonSortAscending'
                  : 'commonSortDescending',
              ),
              { column: selected.label },
            )
          : ''}
      </span>
      {isOpen &&
        createPortal(
          <div
            id={id}
            className={`anchored-popover ${styles.menu}`}
            ref={panelRef}
            style={position}
            role="menu"
            aria-label={label}
            onBlur={(event) => {
              if (
                !event.currentTarget.contains(event.relatedTarget) &&
                event.relatedTarget !== trigger.current
              )
                close();
            }}
            onKeyDown={(event) => {
              if (event.key === 'Tab') {
                close(true);
                return;
              }
              const items = Array.from(
                event.currentTarget.querySelectorAll<HTMLButtonElement>(
                  '[role="menuitemradio"]',
                ),
              );
              const index = items.indexOf(
                document.activeElement as HTMLButtonElement,
              );
              let next: number;
              switch (event.key) {
                case 'ArrowDown':
                  next = (index + 1) % items.length;
                  break;
                case 'ArrowUp':
                  next = (index + items.length - 1) % items.length;
                  break;
                case 'Home':
                  next = 0;
                  break;
                case 'End':
                  next = items.length - 1;
                  break;
                default:
                  return;
              }
              event.preventDefault();
              items[next]?.focus();
            }}
          >
            {options.map((option) => (
              <button
                key={option.key}
                className={styles.option}
                type="button"
                role="menuitemradio"
                aria-checked={selected === option}
                tabIndex={-1}
                onClick={() => choose(option)}
              >
                <span className={styles.label}>{option.label}</span>
                {selected === option ? (
                  <SortIndicator direction={direction} />
                ) : (
                  <span className={styles.indicator} aria-hidden="true" />
                )}
              </button>
            ))}
          </div>,
          portalHost ?? document.body,
        )}
    </>
  );

  if (as === 'th') {
    return (
      <th
        scope="col"
        className={className}
        aria-sort={direction}
        aria-labelledby={buttonId}
      >
        {content}
      </th>
    );
  }
  if (as === 'columnheader') {
    return (
      // biome-ignore lint/a11y/useFocusableInteractive: The button is the only keyboard stop in this header cell.
      // biome-ignore lint/a11y/useSemanticElements: An ARIA grid row cannot contain a native th.
      <div
        role="columnheader"
        className={className}
        aria-sort={direction}
        aria-labelledby={buttonId}
      >
        {content}
      </div>
    );
  }
  return <div className={className}>{content}</div>;
}
