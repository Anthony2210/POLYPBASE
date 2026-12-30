import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { useAnchoredPopover } from '../hooks/useAnchoredPopover';
import type { Translator } from '../i18n';
import { formatDisplayDate } from '../utils/dateFormat';
import styles from './StatusTimeline.module.css';

export type StatusTimelineStatus = 'active' | 'stopped' | 'unknown';

export type StatusTimelineSegment = {
  status: StatusTimelineStatus;
  location?: string | null;
};

/** A dated point of change; `removed` strikes it out as a date that disappears. */
export type StatusTimelineChange =
  | string
  | null
  | { date: string; removed: true };

/** Segments in order; `changes[i]` dates the point between segments i and i + 1. */
export type StatusTimelineData = {
  segments: StatusTimelineSegment[];
  changes: StatusTimelineChange[];
};

const words = {
  active: 'boxLifecycleStatusActive',
  stopped: 'boxLifecycleRepairStopped',
  unknown: 'subcultureUnknown',
} as const;

function changeDate(change: StatusTimelineChange | undefined) {
  if (!change) return null;
  return typeof change === 'string' ? change : change.date;
}

function isRemoved(change: StatusTimelineChange | undefined) {
  return typeof change === 'object' && change !== null && change.removed;
}

/**
 * A box's periods as large bars that show order, not duration, so a one-day
 * period stays as readable as a year. By default each bar names its status in
 * words, with its location below; with `labels="location"` each bar names its
 * location and only a stopped period names its status. The dashed outline,
 * solid fill and dark fill repeat the status visually. Dates sit under the
 * exact point of change; a null date is still to choose, or unknown without a
 * mark when `pendingLabel` is null. A removed date is struck out and announced
 * as removed. The date row is reserved only when the timeline has a point of
 * change. A name cut short by a narrow bar shows in full in a tooltip, on
 * hover and on keyboard focus. The compact variant puts the caption on the
 * left of smaller bars, for dialogs that show two timelines.
 */
export default function StatusTimeline({
  caption,
  timeline,
  pendingLabel,
  labels = 'status',
  variant = 'default',
  t,
}: {
  caption: string;
  timeline: StatusTimelineData;
  /** Shown for a null change; defaults to a date still to choose. Null shows no mark. */
  pendingLabel?: string | null;
  labels?: 'status' | 'location';
  variant?: 'default' | 'compact';
  t: Translator;
}) {
  const pending =
    pendingLabel === undefined
      ? t('boxLifecycleRepairDateToChoose')
      : pendingLabel;
  const hasChange = timeline.segments.length > 1;
  const named = (segment: StatusTimelineSegment) =>
    labels === 'location' && segment.status !== 'stopped';

  return (
    <figure className={styles.timeline} data-variant={variant}>
      <figcaption className={styles.caption}>{caption}</figcaption>
      <div
        className={styles.track}
        data-change={hasChange || undefined}
        data-labels={labels}
      >
        {timeline.segments.map((segment, index) => (
          <div
            // biome-ignore lint/suspicious/noArrayIndexKey: Segments are positional and never reorder.
            key={index}
            className={styles.segment}
          >
            <SegmentBar
              status={segment.status}
              word={
                named(segment)
                  ? segment.location || '—'
                  : t(words[segment.status])
              }
              location={
                named(segment) || (labels === 'location' && !segment.location)
                  ? null
                  : (segment.location ?? '')
              }
            />
            {index < timeline.segments.length - 1 ? (
              <ChangeMark value={timeline.changes[index]} pending={pending} />
            ) : null}
          </div>
        ))}
      </div>
      <ol className="sr-only">
        {timeline.segments.map((segment, index) => {
          const change = timeline.changes[index];
          const date = changeDate(change);
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: Segments are positional and never reorder.
            <Fragment key={index}>
              <li>
                {named(segment)
                  ? segment.location || '—'
                  : `${t(words[segment.status])}${
                      segment.location ? `, ${segment.location}` : ''
                    }`}
              </li>
              {index < timeline.segments.length - 1 && (date || pending) ? (
                <li>
                  {date
                    ? t(
                        isRemoved(change)
                          ? 'movementTimelineChangeRemoved'
                          : 'boxLifecycleRepairChangeOn',
                      ).replace('{date}', formatDisplayDate(date))
                    : pending}
                </li>
              ) : null}
            </Fragment>
          );
        })}
      </ol>
    </figure>
  );
}

/**
 * One bar. Its words are hidden from assistive technology, which reads the
 * list instead; a bar whose name is cut short gets a focusable tooltip
 * trigger laid over it so that keyboard users can read the full name too.
 * The bar and its words never remount, so a resize is always measured.
 */
function SegmentBar({
  status,
  word,
  location,
}: {
  status: StatusTimelineStatus;
  word: string;
  location: string | null;
}) {
  const wordRef = useRef<HTMLSpanElement>(null);
  const locationRef = useRef<HTMLSpanElement>(null);
  const [truncated, setTruncated] = useState(false);
  const [isOpen, setIsOpen] = useState(false);
  const close = () => setIsOpen(false);
  const { anchorRef, panelRef, position, id } =
    useAnchoredPopover<HTMLButtonElement>(isOpen, close);
  const full = location ? `${word}, ${location}` : word;

  // biome-ignore lint/correctness/useExhaustiveDependencies: A new text must be measured again.
  useLayoutEffect(() => {
    const parts = [wordRef.current, locationRef.current].filter(
      (node): node is HTMLSpanElement => node !== null,
    );
    const measure = () =>
      setTruncated(parts.some((node) => node.scrollWidth > node.clientWidth));
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    for (const node of parts) observer.observe(node);
    return () => observer.disconnect();
  }, [word, location]);

  useEffect(() => {
    if (!truncated) setIsOpen(false);
  }, [truncated]);

  const bar = (
    <div className={styles.bar} data-status={status}>
      <span ref={wordRef} className={styles.word} aria-hidden="true">
        {word}
      </span>
      {location !== null ? (
        <span ref={locationRef} className={styles.location} aria-hidden="true">
          {location || '\u00a0'}
        </span>
      ) : null}
    </div>
  );

  if (!truncated) return bar;

  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    // Escape hides the tooltip first; the dialog keeps its own Escape after.
    if (event.key !== 'Escape' || !isOpen) return;
    event.preventDefault();
    event.stopPropagation();
    event.nativeEvent.stopImmediatePropagation();
    close();
  }

  return (
    <>
      {bar}
      <button
        ref={anchorRef}
        type="button"
        className={styles.trigger}
        aria-label={full}
        onPointerEnter={(event) => {
          if (event.pointerType === 'mouse') setIsOpen(true);
        }}
        onPointerLeave={close}
        onFocus={() => setIsOpen(true)}
        onBlur={close}
        onClick={() => setIsOpen(true)}
        onKeyDown={onKeyDown}
      />
      {isOpen
        ? createPortal(
            <div
              ref={panelRef}
              id={id}
              className={`anchored-popover ${styles.tooltip}`}
              role="tooltip"
              style={position}
            >
              {full}
            </div>,
            document.body,
          )
        : null}
    </>
  );
}

function ChangeMark({
  value,
  pending,
}: {
  value: StatusTimelineChange | undefined;
  pending: string | null;
}) {
  const date = changeDate(value);
  if (!date && !pending) return null;
  return (
    <span
      className={styles.change}
      data-pending={date ? undefined : 'true'}
      data-removed={isRemoved(value) || undefined}
      aria-hidden="true"
    >
      {date ? (
        isRemoved(value) ? (
          <s>{formatDisplayDate(date)}</s>
        ) : (
          formatDisplayDate(date)
        )
      ) : (
        pending
      )}
    </span>
  );
}
