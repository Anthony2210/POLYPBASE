import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';

import { useAnchoredPopover } from '../hooks/useAnchoredPopover';
import type { Translator } from '../i18n';
import { clampedPrefix, textGraphemes } from '../utils/clampedText';
import styles from './ReadingComment.module.css';
import { TextPopover } from './TextPopover';

export type ReadingCommentValue = {
  notes: string;
  /** The comment belongs to the record whose date and counts the card shows. */
  isCurrent: boolean;
  /** Display date of the record holding the comment. */
  date: string;
  /** Readable name of the record's known original observer. */
  author: string | null;
};

type ReadingCommentProps = {
  /** `null` when the history is incomplete and no comment is known. */
  comment: ReadingCommentValue | null;
  t: Translator;
  className?: string;
};

/**
 * The comment of a reading: at most two lines, then "… Voir plus" at the end
 * of the second line opens the full comment. One secondary line gives the
 * author, when known, and the date of the record holding the comment. A
 * comment from the displayed record carries a mark naming it as such.
 */
export default function ReadingComment({
  comment,
  t,
  className,
}: ReadingCommentProps) {
  const rootClass = className ? `${styles.root} ${className}` : styles.root;
  if (!comment) {
    return (
      <div className={rootClass}>
        <h3 className="sr-only">{t('lastComment')}</h3>
        <p className={styles.unknown}>{t('noComment')}</p>
      </div>
    );
  }
  const { author, date, isCurrent, notes } = comment;
  const template = t('boxCommentAuthorDate');
  return (
    <div className={rootClass} data-tone={isCurrent ? 'current' : 'older'}>
      <h3 className="sr-only">{t('lastComment')}</h3>
      {isCurrent ? (
        <LatestRecordMark label={t('boxCommentFromLatestRecord')} />
      ) : null}
      <div className={styles.content}>
        <ClampedText
          text={notes}
          moreLabel={t('searchShowMore')}
          popover={{
            label: t('lastComment'),
            closeLabel: t('close'),
            meta: author
              ? template
                  .replace('{name}', () => author)
                  .replace('{date}', () => date)
              : date,
          }}
        />
        <p className={styles.meta}>
          {author ? (
            <AuthorDate template={template} author={author} date={date} />
          ) : (
            date
          )}
        </p>
      </div>
    </div>
  );
}

/**
 * Two lines of text. The hidden measure finds the longest prefix, in whole
 * graphemes, that fits beside the control, so the control remains part of the
 * second line in every browser's inline layout. A cut inside a short word
 * goes back to the previous space; a long word is cut where it stops fitting.
 * The trigger is phrasing content inside the paragraph; its popover renders
 * in a portal.
 */
function ClampedText({
  text,
  moreLabel,
  popover,
}: {
  text: string;
  moreLabel: string;
  popover: { label: string; closeLabel: string; meta: string };
}) {
  const measureRef = useRef<HTMLDivElement>(null);
  const [visibleText, setVisibleText] = useState(text);
  const [isClamped, setIsClamped] = useState(false);

  useLayoutEffect(() => {
    const node = measureRef.current;
    if (!node) return;
    const measureNode = node;
    const characters = textGraphemes(text);
    const probe = document.createElement('button');
    probe.type = 'button';
    probe.className = styles.more;
    probe.textContent = `… ${moreLabel}`;

    function fits(prefix: string) {
      measureNode.replaceChildren(document.createTextNode(prefix), probe);
      return measureNode.scrollHeight <= measureNode.clientHeight + 1;
    }

    function measure() {
      measureNode.replaceChildren(document.createTextNode(text));
      if (measureNode.scrollHeight <= measureNode.clientHeight + 1) {
        setVisibleText(text);
        setIsClamped(false);
        return;
      }

      let low = 0;
      let high = characters.length;
      while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        if (fits(characters.slice(0, middle).join(''))) low = middle;
        else high = middle - 1;
      }

      setVisibleText(clampedPrefix(characters, low));
      setIsClamped(true);
    }

    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(measureNode);
    return () => observer.disconnect();
  }, [moreLabel, text]);

  const control = (
    <>
      <span className={styles.ellipsis} aria-hidden="true">
        …{' '}
      </span>
      {moreLabel}
    </>
  );
  return (
    <div className={styles.clamp}>
      <p className={styles.text} data-clamped={isClamped ? '' : undefined}>
        {isClamped ? <span className="sr-only">{text}</span> : null}
        <span aria-hidden={isClamped ? true : undefined}>{visibleText}</span>
        {isClamped ? (
          <TextPopover
            label={popover.label}
            closeLabel={popover.closeLabel}
            text={text}
            meta={popover.meta}
            trigger={{ content: control, className: styles.more }}
          />
        ) : null}
      </p>
      <div
        ref={measureRef}
        className={`${styles.text} ${styles.measure}`}
        aria-hidden="true"
      />
    </div>
  );
}

/** "Name, date" where only the name shortens with an ellipsis. */
function AuthorDate({
  template,
  author,
  date,
}: {
  template: string;
  author: string;
  date: string;
}) {
  return template.split(/(\{name\}|\{date\})/).map((part, index) => {
    const key = `${index}-${part}`;
    if (part === '{name}')
      return (
        <span key={key} className={styles.name} title={author}>
          {author}
        </span>
      );
    if (part === '{date}')
      return (
        <span key={key} className={styles.date}>
          {date}
        </span>
      );
    return part ? <span key={key}>{part}</span> : null;
  });
}

/**
 * A small mark before the displayed record's comment. Its name is also a
 * tooltip shown on hover, focus and tap.
 */
function LatestRecordMark({ label }: { label: string }) {
  const [isOpen, setIsOpen] = useState(false);
  const closeTimer = useRef<number>();
  const pointerInside = useRef(false);
  const button = useRef<HTMLButtonElement | null>(null);
  const clearCloseTimer = useCallback(
    () => window.clearTimeout(closeTimer.current),
    [],
  );
  // A tooltip never takes focus, so closing it has no focus to return; a
  // returned focus would reopen it.
  const close = useCallback(() => {
    clearCloseTimer();
    pointerInside.current = false;
    setIsOpen(false);
  }, [clearCloseTimer]);
  const { anchorRef, panelRef, position, id } =
    useAnchoredPopover<HTMLButtonElement>(isOpen, close);

  useEffect(() => clearCloseTimer, [clearCloseTimer]);

  // A short delay lets the pointer move onto the tooltip without closing it.
  function scheduleClose() {
    clearCloseTimer();
    closeTimer.current = window.setTimeout(() => {
      if (!pointerInside.current && document.activeElement !== button.current)
        close();
    }, 180);
  }

  return (
    <>
      <button
        ref={(node) => {
          button.current = node;
          anchorRef.current = node;
        }}
        type="button"
        className={styles.mark}
        aria-label={label}
        onPointerEnter={(event) => {
          if (event.pointerType !== 'mouse') return;
          pointerInside.current = true;
          clearCloseTimer();
          setIsOpen(true);
        }}
        onPointerLeave={() => {
          pointerInside.current = false;
          scheduleClose();
        }}
        onFocus={() => {
          clearCloseTimer();
          setIsOpen(true);
        }}
        onBlur={() => close()}
        onClick={() => setIsOpen(true)}
      >
        <span className={styles.markDot} aria-hidden="true">
          !
        </span>
      </button>
      {isOpen
        ? createPortal(
            <div
              ref={panelRef}
              id={id}
              className={`anchored-popover ${styles.tooltip}`}
              role="tooltip"
              style={position}
              onPointerEnter={() => {
                pointerInside.current = true;
                clearCloseTimer();
              }}
              onPointerLeave={() => {
                pointerInside.current = false;
                scheduleClose();
              }}
            >
              {label}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
