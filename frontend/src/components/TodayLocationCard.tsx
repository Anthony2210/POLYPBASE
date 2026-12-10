import { useId, useState } from 'react';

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

function BoxList({
  boxes,
  onOpenBox,
}: {
  boxes: TodayBox[];
  onOpenBox: (id: number) => void;
}) {
  return (
    // biome-ignore lint/a11y/noRedundantRoles: Safari drops list semantics with list-style: none.
    <ul className={styles.codes} role="list">
      {boxes.map((box) => (
        <li key={box.id}>
          <a
            className="entity-link"
            href={`/boxes/${encodeURIComponent(box.global_code)}`}
            onClick={(event) =>
              followEntityLink(event, () => onOpenBox(box.id))
            }
          >
            {box.global_code}
          </a>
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
  const headingId = useId();
  const [isOpen, setIsOpen] = useState(false);
  const remaining = boxes.filter((box) => box.status !== 'recorded');
  const recorded = boxes.length - remaining.length;
  const overflow = remaining.length - VISIBLE_BOXES;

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
        <div className={styles.remaining}>
          <BoxList
            boxes={remaining.slice(0, VISIBLE_BOXES)}
            onOpenBox={onOpenBox}
          />
          {overflow > 0 ? (
            <button
              type="button"
              className={`entity-link ${styles.more}`}
              aria-haspopup="dialog"
              aria-label={t('pilotageMoreMany')
                .replace('{count}', String(overflow))
                .replace('{location}', name)}
              onClick={() => setIsOpen(true)}
            >
              +{overflow}
            </button>
          ) : null}
        </div>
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
