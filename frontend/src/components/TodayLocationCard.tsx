import { type Ref, useLayoutEffect, useRef, useState } from 'react';

import type { Translator } from '../i18n';
import PolypbaseIcon from './PolypbaseIcon';
import ReadDialog from './ReadDialog';
import styles from './TodayLocationCard.module.css';

export type TodayBox = {
  id: number;
  local_code: string;
  global_code: string;
  thermal_zone: { id: number; name: string } | null;
  status: 'missed' | 'due_today' | 'recorded';
};

export type TodayLocation = {
  zone: TodayBox['thermal_zone'];
  boxes: TodayBox[];
};

type BoxListProps = {
  boxes: TodayBox[];
  limit?: number;
  listRef?: Ref<HTMLUListElement>;
  t: Translator;
};

function BoxList({ boxes, limit = boxes.length, listRef, t }: BoxListProps) {
  return (
    <ul className={styles.list} ref={listRef}>
      {boxes.map((box, index) => (
        <li key={box.id} className={index >= limit ? styles.hidden : undefined}>
          {box.status === 'recorded' ? (
            <>
              <s>{box.local_code || box.global_code}</s>
              <span className="sr-only"> {t('pilotageRecorded')}</span>
            </>
          ) : (
            box.local_code || box.global_code
          )}
        </li>
      ))}
    </ul>
  );
}

export default function TodayLocationCard({
  location,
  t,
}: {
  location: TodayLocation;
  t: Translator;
}) {
  const { boxes, zone } = location;
  const name = zone?.name ?? t('noZone');
  const slot = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const more = useRef<HTMLButtonElement>(null);
  const [visible, setVisible] = useState(boxes.length);
  const [isOpen, setIsOpen] = useState(false);
  const remaining = Math.max(0, boxes.length - visible);

  // Hidden rows keep their measured height without entering the tab order.
  useLayoutEffect(() => {
    if (!slot.current || !list.current || !more.current) return;
    const area = slot.current;
    const rows = list.current;
    const disclosure = more.current;
    const measure = () => {
      const available = area.getBoundingClientRect();
      if (available.height === 0) return;
      if (rows.getBoundingClientRect().bottom <= available.bottom) {
        setVisible(boxes.length);
        return;
      }
      const cutoff = disclosure.getBoundingClientRect().top;
      const firstHidden = Array.from(rows.children).findIndex(
        (row) => row.getBoundingClientRect().bottom > cutoff,
      );
      setVisible(firstHidden === -1 ? boxes.length : firstHidden);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    for (const element of [area, rows, disclosure]) observer.observe(element);
    return () => observer.disconnect();
  }, [boxes]);

  return (
    <article className={styles.card}>
      <header className={styles.header}>
        <PolypbaseIcon name="location" />
        <h3 className={styles.name} title={name}>
          {name}
        </h3>
      </header>
      <div className={styles.slot} ref={slot}>
        <BoxList boxes={boxes} limit={visible} listRef={list} t={t} />
        <button
          className={`entity-link ${styles.disclosure}${remaining ? '' : ` ${styles.hidden}`}`}
          type="button"
          aria-haspopup="dialog"
          ref={more}
          onClick={() => setIsOpen(true)}
        >
          {remaining === 1
            ? t('pilotageMoreOne')
            : t('pilotageMoreMany').replace('{count}', String(remaining))}
          <PolypbaseIcon name="chevron-right" />
        </button>
      </div>
      {isOpen ? (
        <ReadDialog title={name} onClose={() => setIsOpen(false)} t={t}>
          <BoxList boxes={boxes} t={t} />
        </ReadDialog>
      ) : null}
    </article>
  );
}
