import type { Translator } from '../i18n';
import ExpandableText from './ExpandableText';
import styles from './ReadingComment.module.css';
import UserBadge from './UserBadge';

export type ReadingCommentValue = {
  notes: string;
  /** The comment belongs to the record whose date and counts the card shows. */
  isCurrent: boolean;
  /** Display date of the record holding the comment. */
  date: string;
  author: { name: string; initials: string } | null;
};

type ReadingCommentProps = {
  comment: ReadingCommentValue | null;
  /** Phone stacks the badge and name above the bubble, tail on top. */
  layout: 'phone' | 'inline';
  t: Translator;
  className?: string;
};

/**
 * The comment of a reading as a speech bubble. The displayed record's comment
 * is tinted; an older one is white and its label carries its own date. The
 * author's badge only appears with the author's name. Without a comment, a
 * discreet line replaces the bubble.
 */
export default function ReadingComment({
  comment,
  layout,
  t,
  className,
}: ReadingCommentProps) {
  const rootClass = className ? `${styles.root} ${className}` : styles.root;
  if (!comment) {
    return (
      <div className={rootClass}>
        <h3 className="sr-only">{t('lastComment')}</h3>
        <p className={styles.empty}>{t('noComment')}</p>
      </div>
    );
  }
  const { author, date, isCurrent, notes } = comment;
  const label = author
    ? author.name
    : isCurrent
      ? t('commonComment')
      : t('boxCommentOnDate').replace('{date}', () => date);
  const dateSuffix =
    author && !isCurrent
      ? t('profileSessionAbsoluteDateText').replace('{date}', () => date)
      : null;
  return (
    <div
      className={rootClass}
      data-layout={layout}
      data-tone={isCurrent ? 'current' : 'older'}
      data-author={author ? 'known' : undefined}
    >
      <h3 className="sr-only">{t('lastComment')}</h3>
      {author ? (
        <UserBadge className={styles.badge} initials={author.initials} />
      ) : null}
      <span className={styles.bubble} aria-hidden="true" />
      <p className={styles.label}>
        <span className={styles.name} title={author ? author.name : undefined}>
          {label}
        </span>
        {dateSuffix ? <span className={styles.date}>{dateSuffix}</span> : null}
      </p>
      <ExpandableText
        key={notes}
        className={styles.text}
        text={notes}
        lines={4}
        showMoreLabel={t('searchShowMore')}
        showLessLabel={t('boxHeaderNoteShowLess')}
      />
    </div>
  );
}
