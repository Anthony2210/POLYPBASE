import {
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Ref,
} from 'react';

import type { Translator } from '../i18n';
import { followEntityLink } from '../utils/entityLink';
import PolypbaseIcon from './PolypbaseIcon';
import ReadDialog from './ReadDialog';
import styles from './TodayLocationCard.module.css';

export type TodayBox = {
  id: number;

  global_code: string;
  thermal_zone: { id: number; name: string } | null;
  status: 'due_today' | 'recorded';
};

export type TodayLocation = {
  zone: TodayBox['thermal_zone'];
  boxes: TodayBox[];
};

const VISIBLE_BOXES = 3;

function BoxLink({
  box,
  onOpenBox,
}: {
  box: TodayBox;
  onOpenBox: (id: number) => void;
}) {
  return (
    <a
      className="entity-link"
      href={`/boxes/${encodeURIComponent(box.global_code)}`}
      onClick={(event) => followEntityLink(event, () => onOpenBox(box.id))}
    >
      {box.global_code}
    </a>
  );
}

function BoxList({
  boxes,
  listRef,
  more,
  onOpenBox,
  singleLine = false,
}: {
  boxes: TodayBox[];
  listRef?: Ref<HTMLUListElement>;
  more?: { count: number; label: string; onClick: () => void };
  onOpenBox: (id: number) => void;
  singleLine?: boolean;
}) {
  return (
    <ul
      className={
        singleLine ? `${styles.codes} ${styles.singleLine}` : styles.codes
      }
      ref={listRef}
      // biome-ignore lint/a11y/noRedundantRoles: Safari drops list semantics with list-style: none.
      role="list"
    >
      {boxes.map((box) => (
        <li key={box.id}>
          <BoxLink box={box} onOpenBox={onOpenBox} />
        </li>
      ))}
      {more ? (
        <li>
          <button
            type="button"
            className={`entity-link ${styles.more}`}
            aria-haspopup="dialog"
            aria-label={more.label}
            onClick={more.onClick}
          >
            +{more.count}
          </button>
        </li>
      ) : null}
    </ul>
  );
}

function FittingBoxList({
  boxes,
  locationName,
  onOpenBox,
  onShowAll,
  t,
}: {
  boxes: TodayBox[];
  locationName: string;
  onOpenBox: (id: number) => void;
  onShowAll: () => void;
  t: Translator;
}) {
  const [visibleCount, setVisibleCount] = useState(() =>
    Math.min(VISIBLE_BOXES, boxes.length),
  );
  const listRef = useRef<HTMLUListElement>(null);
  const measurementRef = useRef<HTMLUListElement>(null);

  useLayoutEffect(() => {
    const list = listRef.current;
    const measurement = measurementRef.current;
    const container = list?.parentElement;
    if (!list || !measurement || !container) return;
    const measuringList = measurement;
    const host = container;

    function measure() {
      const available = host.clientWidth;
      if (!available) return;

      const codeWidths = Array.from(measuringList.children)
        .slice(0, boxes.length)
        .map((item) => item.getBoundingClientRect().width);
      const overflowWidths = new Map(
        Array.from(
          measuringList.querySelectorAll<HTMLButtonElement>(
            '[data-overflow-count]',
          ),
          (button): [number, number] => [
            Number(button.dataset.overflowCount),
            button.getBoundingClientRect().width,
          ],
        ),
      );
      const gap =
        Number.parseFloat(getComputedStyle(measuringList).columnGap) || 0;
      let fit = 0;

      for (let count = boxes.length; count >= 0; count -= 1) {
        const overflowCount = boxes.length - count;
        const buttonWidth = overflowCount
          ? overflowWidths.get(overflowCount)
          : 0;
        if (buttonWidth === undefined) continue;
        const itemCount = count + Number(overflowCount > 0);
        const usedWidth =
          codeWidths.slice(0, count).reduce((sum, width) => sum + width, 0) +
          buttonWidth +
          Math.max(0, itemCount - 1) * gap;
        if (usedWidth <= available) {
          fit = count;
          break;
        }
      }

      setVisibleCount((current) => (current === fit ? current : fit));
    }

    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(host);
    return () => observer.disconnect();
  }, [boxes]);

  const overflow = boxes.length - visibleCount;
  return (
    <div className={styles.remaining}>
      <BoxList
        boxes={boxes.slice(0, visibleCount)}
        onOpenBox={onOpenBox}
        more={
          overflow > 0
            ? {
                count: overflow,
                label: t('pilotageMoreMany')
                  .replace('{count}', String(overflow))
                  .replace('{location}', locationName),
                onClick: onShowAll,
              }
            : undefined
        }
        listRef={listRef}
        singleLine
      />
      <ul
        aria-hidden="true"
        className={`${styles.codes} ${styles.singleLine} ${styles.measurement}`}
        ref={measurementRef}
      >
        {boxes.map((box) => (
          <li key={box.id}>
            <span className="entity-link">{box.global_code}</span>
          </li>
        ))}
        {boxes.map((_, index) => {
          const count = boxes.length - index;
          return (
            <li key={`overflow-${count}`}>
              <button
                className={`entity-link ${styles.more}`}
                data-overflow-count={count}
                tabIndex={-1}
                type="button"
              >
                +{count}
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export default function TodayLocationCard({
  location,
  onOpenBox,
  onOpenZone,
  t,
}: {
  location: TodayLocation;
  onOpenBox: (id: number) => void;
  onOpenZone: (id: number) => void;
  t: Translator;
}) {
  const { boxes, zone } = location;
  const name = zone?.name ?? t('noZone');
  const headingId = useId();
  const [isOpen, setIsOpen] = useState(false);
  const remaining = useMemo(
    () => boxes.filter((box) => box.status !== 'recorded'),
    [boxes],
  );
  const recorded = boxes.length - remaining.length;

  return (
    <article
      aria-labelledby={headingId}
      className={styles.location}
      data-complete={remaining.length === 0}
    >
      <header className={styles.heading}>
        <h3 id={headingId}>
          {zone ? (
            <a
              className="entity-link"
              href={`/zones/${zone.id}`}
              onClick={(event) =>
                followEntityLink(event, () => onOpenZone(zone.id))
              }
            >
              {name}
            </a>
          ) : (
            name
          )}
        </h3>
        <span className={styles.count} aria-hidden="true">
          {recorded} / {boxes.length}
        </span>
        {/* biome-ignore lint/a11y/useSemanticElements: The header separator is the visual meter. */}
        <div
          className={styles.track}
          role="meter"
          aria-label={t('pilotageGaugeLabel').replace('{location}', name)}
          aria-valuemin={0}
          aria-valuemax={boxes.length}
          aria-valuenow={recorded}
          aria-valuetext={`${recorded} / ${boxes.length}`}
        >
          {recorded > 0 ? (
            <div
              className={styles.fill}
              style={{ inlineSize: `${(100 * recorded) / boxes.length}%` }}
            />
          ) : null}
        </div>
      </header>
      {remaining.length ? (
        <FittingBoxList
          boxes={remaining}
          locationName={name}
          onOpenBox={onOpenBox}
          onShowAll={() => setIsOpen(true)}
          t={t}
        />
      ) : (
        <p className={styles.done}>
          <PolypbaseIcon name="check" size={14} />
          {t('pilotageLocationDone')}
        </p>
      )}
      {isOpen ? (
        <ReadDialog title={name} onClose={() => setIsOpen(false)} t={t}>
          <BoxList
            boxes={remaining}
            onOpenBox={(id) => {
              setIsOpen(false);
              onOpenBox(id);
            }}
          />
        </ReadDialog>
      ) : null}
    </article>
  );
}
