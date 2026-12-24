import { X } from 'lucide-react';
import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { useAnchoredPopover } from '../hooks/useAnchoredPopover';
import styles from './TextPopover.module.css';

type TextPopoverTrigger =
  /** An icon button named by the label. */
  | { icon: ReactNode; trigger?: never }
  /** A visible text control, named by its own content. */
  | { icon?: never; trigger: { content: ReactNode; className: string } };

export function TextPopover({
  label,
  closeLabel,
  text,
  meta,
  icon,
  trigger: textTrigger,
}: {
  label: string;
  closeLabel: string;
  text: string;
  /** A secondary line below the text, such as its author and date. */
  meta?: string;
} & TextPopoverTrigger) {
  const [isOpen, setIsOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const close = useCallback((restoreFocus = false) => {
    setIsOpen(false);
    if (restoreFocus) trigger.current?.focus({ preventScroll: true });
  }, []);
  const { anchorRef, panelRef, position, id } =
    useAnchoredPopover<HTMLButtonElement>(isOpen, close, 'end');
  const descriptionId = `${id}-text`;

  useLayoutEffect(() => {
    if (isOpen && position.visibility === 'visible')
      panelRef.current?.focus({ preventScroll: true });
  }, [isOpen, panelRef, position.visibility]);

  return (
    <>
      <button
        type="button"
        className={textTrigger ? textTrigger.className : styles.iconButton}
        ref={(node) => {
          trigger.current = node;
          anchorRef.current = node;
        }}
        aria-label={textTrigger ? undefined : label}
        title={textTrigger ? undefined : label}
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        aria-controls={isOpen ? id : undefined}
        onClick={() => setIsOpen((open) => !open)}
      >
        {textTrigger ? textTrigger.content : icon}
      </button>
      {isOpen
        ? createPortal(
            <div
              id={id}
              className={`anchored-popover ${styles.panel}`}
              ref={panelRef}
              style={position}
              role="dialog"
              aria-label={label}
              aria-describedby={descriptionId}
              tabIndex={-1}
              onBlur={(event) => {
                if (
                  !event.currentTarget.contains(event.relatedTarget) &&
                  event.relatedTarget !== trigger.current
                )
                  close();
              }}
            >
              <div className={styles.heading}>
                <strong>{label}</strong>
                <button
                  type="button"
                  className={styles.iconButton}
                  aria-label={closeLabel}
                  onClick={() => close(true)}
                >
                  <X size={16} aria-hidden="true" />
                </button>
              </div>
              <p id={descriptionId} className={styles.text}>
                {text}
              </p>
              {meta ? <p className={styles.meta}>{meta}</p> : null}
            </div>,
            trigger.current?.closest('[aria-modal="true"]') ?? document.body,
          )
        : null}
    </>
  );
}
