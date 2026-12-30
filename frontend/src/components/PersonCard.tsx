import { X } from 'lucide-react';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { useAnchoredPopover } from '../hooks/useAnchoredPopover';
import styles from './PersonCard.module.css';
import UserBadge from './UserBadge';

export type PersonCardProps = {
  name: string;
  initials: string;
  photoUrl?: string | null;
  roleLabel: string;
  institutionName: string;
  closeLabel: string;
  /** Render a compact UserBadge inside the trigger next to the name. */
  inlineBadge?: boolean;
  triggerClassName?: string;
};

/**
 * Compact anchored person card triggered from a person's name.
 * Shows only photo or initials, name, role, and institution.
 */
export default function PersonCard({
  name,
  initials,
  photoUrl,
  roleLabel,
  institutionName,
  closeLabel,
  inlineBadge = false,
  triggerClassName,
}: PersonCardProps) {
  const [isOpen, setIsOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const close = useCallback((restoreFocus = false) => {
    setIsOpen(false);
    if (restoreFocus) triggerRef.current?.focus({ preventScroll: true });
  }, []);
  const { anchorRef, panelRef, position, id } =
    useAnchoredPopover<HTMLButtonElement>(isOpen, close, 'start', true);
  const nameId = `${id}-name`;

  useLayoutEffect(() => {
    if (isOpen && position.visibility === 'visible') {
      panelRef.current?.focus({ preventScroll: true });
    }
  }, [isOpen, panelRef, position.visibility]);

  return (
    <>
      <button
        type="button"
        className={
          triggerClassName
            ? `${styles.trigger} ${triggerClassName}`
            : styles.trigger
        }
        ref={(node) => {
          triggerRef.current = node;
          anchorRef.current = node;
        }}
        title={name}
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        aria-controls={isOpen ? id : undefined}
        onClick={() => setIsOpen((open) => !open)}
      >
        {inlineBadge ? (
          <UserBadge
            initials={initials}
            imageUrl={photoUrl}
            className={styles.inlineBadge}
          />
        ) : null}
        <span className={styles.triggerName}>{name}</span>
      </button>
      {isOpen
        ? createPortal(
            <div
              id={id}
              className={`anchored-popover ${styles.panel}`}
              ref={panelRef}
              style={position}
              role="dialog"
              aria-labelledby={nameId}
              tabIndex={-1}
              onBlur={(event) => {
                if (
                  !event.currentTarget.contains(event.relatedTarget) &&
                  event.relatedTarget !== triggerRef.current
                ) {
                  close();
                }
              }}
            >
              <UserBadge
                initials={initials}
                imageUrl={photoUrl}
                className={styles.cardBadge}
              />
              <div className={styles.details}>
                <strong id={nameId} className={styles.name}>
                  {name}
                </strong>
                <span className={styles.role}>{roleLabel}</span>
                <span className={styles.institution}>{institutionName}</span>
              </div>
              <button
                type="button"
                className={styles.closeButton}
                aria-label={closeLabel}
                onClick={() => close(true)}
              >
                <X size={16} aria-hidden="true" />
              </button>
            </div>,
            triggerRef.current?.closest('[aria-modal="true"]') ?? document.body,
          )
        : null}
    </>
  );
}
