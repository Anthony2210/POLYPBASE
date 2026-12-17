import {
  useCallback,
  useLayoutEffect,
  useState,
  type MutableRefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { MoreHorizontal, MoreVertical } from 'lucide-react';

import { useAnchoredPopover } from '../hooks/useAnchoredPopover';

export interface RowActionMenuItem<TAction extends string> {
  action: TAction;
  label: string;
  title?: string;
  danger?: boolean;
  disabled?: boolean;
}

export interface RowActionMenuProps<TAction extends string> {
  disabled?: boolean;
  actions: RowActionMenuItem<TAction>[];
  onAction: (action: TAction) => void;
  ariaLabel: string;
  triggerRef?:
    | MutableRefObject<HTMLButtonElement | null>
    | ((node: HTMLButtonElement | null) => void);
  /** Vertical dots by default; horizontal next to a row of buttons. */
  orientation?: 'vertical' | 'horizontal';
  compact?: boolean;
}

export function RowActionMenu<TAction extends string>({
  disabled,
  actions,
  onAction,
  ariaLabel,
  triggerRef,
  orientation = 'vertical',
  compact = false,
}: RowActionMenuProps<TAction>) {
  const [isOpen, setIsOpen] = useState(false);
  const close = useCallback((restoreFocus = false) => {
    setIsOpen(false);
    if (restoreFocus) anchorRef.current?.focus();
  }, []);
  const { anchorRef, panelRef, position, id } =
    useAnchoredPopover<HTMLButtonElement>(isOpen, close, 'end');

  useLayoutEffect(() => {
    if (isOpen && position.visibility === 'visible')
      panelRef.current
        ?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')
        ?.focus();
  }, [isOpen, panelRef, position.visibility]);

  return (
    <>
      <button
        className="row-action-menu-trigger"
        data-compact={compact || undefined}
        ref={(node) => {
          anchorRef.current = node;
          if (typeof triggerRef === 'function') triggerRef(node);
          else if (triggerRef) triggerRef.current = node;
        }}
        type="button"
        disabled={disabled}
        aria-label={ariaLabel}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        aria-controls={isOpen ? id : undefined}
        onClick={() => setIsOpen((current) => !current)}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            setIsOpen(true);
          }
        }}
      >
        {orientation === 'horizontal' ? (
          <MoreHorizontal size={18} aria-hidden="true" />
        ) : (
          <MoreVertical size={18} aria-hidden="true" />
        )}
      </button>
      {isOpen
        ? createPortal(
            <div
              className="anchored-popover row-action-menu"
              id={id}
              ref={panelRef}
              role="menu"
              aria-label={ariaLabel}
              style={position}
              onBlur={(event) => {
                const target = event.relatedTarget as Node | null;
                if (
                  !event.currentTarget.contains(target) &&
                  !anchorRef.current?.contains(target)
                )
                  close();
              }}
              onKeyDown={(event) => {
                const items = Array.from(
                  panelRef.current?.querySelectorAll<HTMLButtonElement>(
                    '[role="menuitem"]:not(:disabled)',
                  ) ?? [],
                );
                const index = items.indexOf(
                  document.activeElement as HTMLButtonElement,
                );
                const next =
                  items.length === 0
                    ? null
                    : event.key === 'ArrowDown'
                      ? (index + 1) % items.length
                      : event.key === 'ArrowUp'
                        ? (index + items.length - 1) % items.length
                        : event.key === 'Home'
                          ? 0
                          : event.key === 'End'
                            ? items.length - 1
                            : null;
                if (next != null) {
                  event.preventDefault();
                  items[next]?.focus();
                }
                if (event.key === 'Tab') close(true);
              }}
            >
              {actions.map((item) => (
                <button
                  className={item.danger ? 'is-danger' : undefined}
                  key={item.action}
                  type="button"
                  role="menuitem"
                  title={item.title}
                  disabled={item.disabled}
                  onClick={() => {
                    if (item.disabled) return;
                    // Keep focus on the trigger so a dialog opened by the action has a
                    // stable, still-connected control to restore focus to.
                    close(true);
                    onAction(item.action);
                  }}
                >
                  {item.label}
                </button>
              ))}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
