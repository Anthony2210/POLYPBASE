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

export type TextPopoverOptions = {
  /**
   * Visible heading content beside the close button, such as an author and a
   * date. The label then stays the dialog's accessible name only.
   */
  header?: ReactNode;
  /** Opens over this element and takes its width (see useAnchoredPopover). */
  cover?: () => HTMLElement | null;
  /**
   * `reading`: body-size text that scrolls inside the panel past
   * --text-popover-text-max-block-size, with the header kept visible.
   */
  variant?: 'note' | 'reading';
  /** Owner class on the portaled panel, for its documented custom properties. */
  panelClassName?: string;
  /** Owner class added to the icon button, such as a highlighted state. */
  buttonClassName?: string;
  /**
   * Labelled texts shown in order instead of `text`, such as the before and
   * after sides of a changed note.
   */
  sections?: ReadonlyArray<TextPopoverSection>;
};

export type TextPopoverSection = {
  label: string;
  text: string;
  /** The text says that this side is empty; it is shown as secondary. */
  empty?: boolean;
};

/**
 * A small dialog with a text, anchored to its trigger. Without options it is
 * the compact note bubble; `TextPopoverOptions` add a custom header, cover
 * placement and a scrolling reading text.
 */
export function TextPopover({
  label,
  closeLabel,
  text,
  meta,
  icon,
  trigger: textTrigger,
  header,
  cover,
  variant = 'note',
  panelClassName,
  buttonClassName,
  sections,
}: {
  label: string;
  closeLabel: string;
  text: string;
  /** A secondary line below the text, such as its author and date. */
  meta?: string;
} & TextPopoverTrigger &
  TextPopoverOptions) {
  const [isOpen, setIsOpen] = useState(false);
  const [isTextScrollable, setIsTextScrollable] = useState(false);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const textRef = useRef<HTMLElement | null>(null);
  const setTextNode = useCallback((node: HTMLElement | null) => {
    textRef.current = node;
  }, []);
  const close = useCallback((restoreFocus = false) => {
    setIsOpen(false);
    if (restoreFocus) trigger.current?.focus({ preventScroll: true });
  }, []);
  const { anchorRef, panelRef, position, id } =
    useAnchoredPopover<HTMLButtonElement>(isOpen, close, 'end', false, {
      cover,
    });
  const descriptionId = `${id}-text`;
  const isReading = variant === 'reading';

  useLayoutEffect(() => {
    if (isOpen && position.visibility === 'visible')
      panelRef.current?.focus({ preventScroll: true });
  }, [isOpen, panelRef, position.visibility]);

  // A scrolling text is a keyboard stop, so it can scroll without a pointer.
  // biome-ignore lint/correctness/useExhaustiveDependencies: A new text must be measured again.
  useLayoutEffect(() => {
    const node = textRef.current;
    if (!isOpen || !isReading || !node) return;
    const measure = () =>
      setIsTextScrollable(node.scrollHeight > node.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [isOpen, isReading, text, sections]);

  const panelClass = [
    'anchored-popover',
    styles.panel,
    isReading ? styles.reading : null,
    panelClassName,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <>
      <button
        type="button"
        className={
          textTrigger
            ? textTrigger.className
            : [styles.iconButton, buttonClassName].filter(Boolean).join(' ')
        }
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
              className={panelClass}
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
                {header ?? <strong>{label}</strong>}
                <button
                  type="button"
                  className={styles.iconButton}
                  aria-label={closeLabel}
                  onClick={() => close(true)}
                >
                  <X size={16} aria-hidden="true" />
                </button>
              </div>
              {sections ? (
                <div
                  id={descriptionId}
                  ref={setTextNode}
                  className={isReading ? styles.readingText : styles.text}
                  tabIndex={isReading && isTextScrollable ? 0 : undefined}
                >
                  {sections.map((section) => (
                    <div className={styles.section} key={section.label}>
                      <p className={styles.sectionLabel}>{section.label}</p>
                      <p
                        className={
                          section.empty
                            ? `${styles.sectionText} ${styles.sectionEmpty}`
                            : styles.sectionText
                        }
                      >
                        {section.text}
                      </p>
                    </div>
                  ))}
                </div>
              ) : (
                <p
                  id={descriptionId}
                  ref={setTextNode}
                  className={isReading ? styles.readingText : styles.text}
                  tabIndex={isReading && isTextScrollable ? 0 : undefined}
                >
                  {text}
                </p>
              )}
              {meta ? <p className={styles.meta}>{meta}</p> : null}
            </div>,
            trigger.current?.closest('[aria-modal="true"]') ?? document.body,
          )
        : null}
    </>
  );
}
