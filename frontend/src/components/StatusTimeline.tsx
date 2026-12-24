import { Fragment } from 'react';
import type { Translator } from '../i18n';
import { formatDisplayDate } from '../utils/dateFormat';
import styles from './StatusTimeline.module.css';

export type StatusTimelineStatus = 'active' | 'stopped' | 'unknown';

export type StatusTimelineSegment = {
  status: StatusTimelineStatus;
  location?: string | null;
};

/** Segments in order; `changes[i]` dates the point between segments i and i + 1. */
export type StatusTimelineData = {
  segments: StatusTimelineSegment[];
  changes: (string | null)[];
};

const words = {
  active: 'boxLifecycleStatusActive',
  stopped: 'boxLifecycleRepairStopped',
  unknown: 'subcultureUnknown',
} as const;

/**
 * A box's status periods as large bars that show order, not duration, so a
 * one-day period stays as readable as a year. Each bar names its status in
 * words; the dashed outline, solid fill and dark fill repeat it visually.
 * Dates sit under the exact point of change; a null date is still to choose.
 */
export default function StatusTimeline({
  caption,
  timeline,
  pendingLabel,
  t,
}: {
  caption: string;
  timeline: StatusTimelineData;
  /** Shown for a null change; defaults to a date still to choose. */
  pendingLabel?: string;
  t: Translator;
}) {
  const dateLabel = (value: string | null | undefined) =>
    value
      ? formatDisplayDate(value)
      : (pendingLabel ?? t('boxLifecycleRepairDateToChoose'));

  return (
    <figure className={styles.timeline}>
      <figcaption className={styles.caption}>{caption}</figcaption>
      <div className={styles.track} aria-hidden="true">
        {timeline.segments.map((segment, index) => (
          <div
            // biome-ignore lint/suspicious/noArrayIndexKey: Segments are positional and never reorder.
            key={index}
            className={styles.segment}
          >
            <div
              className={styles.bar}
              data-status={segment.status}
              title={segment.location || undefined}
            >
              <span className={styles.word}>{t(words[segment.status])}</span>
              <span className={styles.location}>{segment.location || ' '}</span>
            </div>
            {index < timeline.segments.length - 1 ? (
              <span
                className={styles.change}
                data-pending={timeline.changes[index] ? undefined : 'true'}
              >
                {dateLabel(timeline.changes[index])}
              </span>
            ) : null}
          </div>
        ))}
      </div>
      <ol className="sr-only">
        {timeline.segments.map((segment, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: Segments are positional and never reorder.
          <Fragment key={index}>
            <li>
              {t(words[segment.status])}
              {segment.location ? `, ${segment.location}` : ''}
            </li>
            {index < timeline.segments.length - 1 ? (
              <li>
                {timeline.changes[index]
                  ? t('boxLifecycleRepairChangeOn').replace(
                      '{date}',
                      dateLabel(timeline.changes[index]),
                    )
                  : dateLabel(null)}
              </li>
            ) : null}
          </Fragment>
        ))}
      </ol>
    </figure>
  );
}
