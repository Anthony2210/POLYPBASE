import { type ReactNode, useLayoutEffect, useRef, useState } from 'react';

import type { Translator } from '../i18n';
import type { MeasurementAuthorBadge } from '../utils/boxMeasurement';
import { clampedPrefix, textGraphemes } from '../utils/clampedText';
import styles from './ReadingComment.module.css';
import { TextPopover, type TextPopoverOptions } from './TextPopover';
import UserBadge from './UserBadge';

export type ReadingCommentAuthor = MeasurementAuthorBadge;

export type ReadingCommentValue = {
  notes: string;
  /** The comment belongs to the record whose date and counts the card shows. */
  isCurrent: boolean;
  /** Display date of the record holding the comment. */
  date: string;
  /** Known original observer of the record holding the comment. */
  author: ReadingCommentAuthor | null;
};

type ReadingCommentProps = {
  /**
   * `null` without a comment: the block then shows `recordAuthor` alone, or,
   * without one, says that no comment is known.
   */
  comment: ReadingCommentValue | null;
  /** Author of the shown record, shown alone when there is no comment. */
  recordAuthor?: ReadingCommentAuthor | null;
  /** Screen reader text read before the comment. */
  screenReaderNote?: string;
  t: Translator;
  className?: string;
};

/**
 * The comment of a reading, cut to the line count set by the page through
 * `--reading-comment-lines` (two by default); "… Voir plus" at the end of the
 * last line opens the full comment. One secondary line gives the author when
 * known. The date follows only when the comment belongs to an older record
 * than the one the card shows. A known author also gets a decorative badge
 * before the text; the name stays the accessible text.
 */
export default function ReadingComment({
  comment,
  recordAuthor,
  screenReaderNote,
  t,
  className,
}: ReadingCommentProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const badgeAuthor = comment ? comment.author : recordAuthor;
  const rootClass = [
    styles.root,
    badgeAuthor ? styles.hasBadge : null,
    className,
  ]
    .filter(Boolean)
    .join(' ');
  const badge = badgeAuthor ? (
    <UserBadge
      className={styles.badge}
      initials={badgeAuthor.initials}
      imageUrl={badgeAuthor.photoUrl}
    />
  ) : null;
  if (!comment) {
    return (
      <div className={rootClass}>
        {badge}
        {recordAuthor ? (
          <p className={styles.authorOnly} title={recordAuthor.name}>
            {recordAuthor.name}
          </p>
        ) : (
          <>
            <h3 className="sr-only">{t('lastComment')}</h3>
            <p className={styles.unknown}>{t('noComment')}</p>
          </>
        )}
      </div>
    );
  }
  const { date, isCurrent, notes } = comment;
  const author = comment.author?.name ?? null;
  // The full comment opens over this block with the badge, the name and the
  // date of the record holding it; the date stands alone without an author.
  const popoverHeader = (
    <span className={styles.popoverHeader}>
      {comment.author ? (
        <UserBadge
          className={styles.popoverBadge}
          initials={comment.author.initials}
          imageUrl={comment.author.photoUrl}
        />
      ) : null}
      <span className={styles.popoverIdentity}>
        {author ? (
          <strong className={styles.popoverName}>{author}</strong>
        ) : null}
        <span className={styles.popoverDate}>{date}</span>
      </span>
    </span>
  );
  const template = t('boxCommentAuthorDate');
  let meta: ReactNode = date;
  if (isCurrent) {
    meta = author ? (
      <span className={styles.name} title={author}>
        {author}
      </span>
    ) : null;
  } else if (author) {
    meta = <AuthorDate template={template} author={author} date={date} />;
  }
  return (
    <div className={rootClass} ref={rootRef}>
      {badge}
      <div className={styles.body}>
        <h3 className="sr-only">{t('lastComment')}</h3>
        {screenReaderNote ? (
          <span className="sr-only">{screenReaderNote}</span>
        ) : null}
        <ClampedText
          text={notes}
          moreLabel={t('searchShowMore')}
          popover={{
            label: t('lastComment'),
            closeLabel: t('close'),
            header: popoverHeader,
            cover: () => rootRef.current,
            variant: 'reading',
            panelClassName: comment.author
              ? `${styles.popover} ${styles.popoverWithBadge}`
              : styles.popover,
          }}
        />
        <p className={styles.meta}>{meta}</p>
      </div>
    </div>
  );
}

/**
 * Clamped text. The hidden measure, as tall as the allowed lines, finds the
 * longest prefix, in whole graphemes, that fits beside the control, so the
 * control remains part of the last line in every browser's inline layout.
 * A cut inside a short word goes back to the previous space; a long word is
 * cut where it stops fitting. The trigger is phrasing content inside the
 * paragraph; its popover renders in a portal.
 */
function ClampedText({
  text,
  moreLabel,
  popover,
}: {
  text: string;
  moreLabel: string;
  popover: { label: string; closeLabel: string } & TextPopoverOptions;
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
            {...popover}
            text={text}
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
