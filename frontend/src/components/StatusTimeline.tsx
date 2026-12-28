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
 * Dates sit under the exact point of change; a null date is still to choose,
 * or unknown without a mark when `pendingLabel` is null. The date row is
 * reserved only when the timeline has a point of change.
 */
export default function StatusTimeline({
  caption,
  timeline,
  pendingLabel,
  t,
}: {
  caption: string;
  timeline: StatusTimelineData;
  /** Shown for a null change; defaults to a date still to choose. Null shows no mark. */
  pendingLabel?: string | null;
  t: Translator;
}) {
  const pending =
    pendingLabel === undefined
      ? t('boxLifecycleRepairDateToChoose')
      : pendingLabel;
  const hasChange = timeline.segments.length > 1;

  return (
    <figure className={styles.timeline}>
      <figcaption className={styles.caption}>{caption}</figcaption>
      <div
        className={styles.track}
        data-change={hasChange || undefined}
        aria-hidden="true"
      >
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
              <ChangeMark value={timeline.changes[index]} pending={pending} />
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
            {index < timeline.segments.length - 1 &&
            (timeline.changes[index] || pending) ? (
              <li>
                {timeline.changes[index]
                  ? t('boxLifecycleRepairChangeOn').replace(
                      '{date}',
                      formatDisplayDate(timeline.changes[index]),
                    )
                  : pending}
              </li>
            ) : null}
          </Fragment>
        ))}
      </ol>
    </figure>
  );
}

function ChangeMark({
  value,
  pending,
}: {
  value: string | null | undefined;
  pending: string | null;
}) {
  if (!value && !pending) return null;
  return (
    <span className={styles.change} data-pending={value ? undefined : 'true'}>
      {value ? formatDisplayDate(value) : pending}
    </span>
  );
}
