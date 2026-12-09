import {
  type MouseEvent,
  type ReactNode,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';

import type { Translator } from '../i18n';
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

function EntityLink({
  href,
  onOpen,
  children,
}: {
  href: string;
  onOpen: () => void;
  children: ReactNode;
}) {
  function follow(event: MouseEvent<HTMLAnchorElement>) {
    if (
      event.button !== 0 ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      event.altKey
    )
      return;
    event.preventDefault();
    onOpen();
  }
  return (
    <a className="entity-link" href={href} onClick={follow}>
      {children}
    </a>
  );
}

type BoxListProps = {
  boxes: TodayBox[];
  limit?: number;
  listRef?: React.Ref<HTMLUListElement>;
  onOpenBox: (id: number) => void;
  t: Translator;
};

function BoxList({
  boxes,
  limit = boxes.length,
  listRef,
  onOpenBox,
  t,
}: BoxListProps) {
  return (
    <ul className={styles.list} ref={listRef}>
      {boxes.map((box, index) => (
        <li key={box.id} className={index >= limit ? styles.hidden : undefined}>
          <EntityLink
            href={`/boxes/${encodeURIComponent(box.global_code)}`}
            onOpen={() => onOpenBox(box.id)}
          >
            <span
              className={
                box.status === 'recorded' ? styles.recorded : undefined
              }
            >
              {box.local_code || box.global_code}
            </span>
            {box.status === 'recorded' ? (
              <span className="sr-only"> {t('pilotageRecorded')}</span>
            ) : null}
          </EntityLink>
        </li>
      ))}
    </ul>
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
    <article className={styles.card} data-status={boxes[0].status}>
      <h3 className={styles.name} title={name}>
        {zone ? (
          <EntityLink
            href={`/zones/${zone.id}`}
            onOpen={() => onOpenZone(zone.id)}
          >
            {name}
          </EntityLink>
        ) : (
          name
        )}
      </h3>
      <div className={styles.slot} ref={slot}>
        <BoxList
          boxes={boxes}
          limit={visible}
          listRef={list}
          onOpenBox={onOpenBox}
          t={t}
        />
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
        </button>
      </div>
      {isOpen ? (
        <ReadDialog title={name} onClose={() => setIsOpen(false)} t={t}>
          <BoxList
            boxes={boxes}
            onOpenBox={(id) => {
              setIsOpen(false);
              onOpenBox(id);
            }}
            t={t}
          />
        </ReadDialog>
      ) : null}
    </article>
  );
}
