import type { Translator } from '../i18n';
import type { BoxItem } from '../types';
import listStyles from './LookupList.module.css';
import PolypbaseIcon from './PolypbaseIcon';
import styles from './RecentAccessList.module.css';
import { LoadingBlock } from './states/LoadingBlock';

export default function RecentAccessList({
  boxes,
  isPhoneLayout,
  onSelectBox,
  pendingCount = 0,
  t,
}: {
  boxes: BoxItem[];
  isPhoneLayout: boolean;
  onSelectBox: (id: number) => void;
  pendingCount?: number;
  t: Translator;
}) {
  const placeholderCount = Math.max(0, pendingCount);

  if (!boxes.length && placeholderCount === 0) {
    return <p className="muted compact-text">{t('noRecentScans')}</p>;
  }

  return (
    <section
      className={
        isPhoneLayout
          ? `recent-panel ${styles.root} ${listStyles.root}`
          : `recent-panel ${styles.root} ${listStyles.root} ${styles.compactPanel}`
      }
      aria-label={t('recentAccessAriaLabel')}
      aria-busy={placeholderCount > 0 || undefined}
    >
      <div className="section-title">
        <h2>{t('recentAccess')}</h2>
        <span>{t('scanSearch')}</span>
      </div>

      {placeholderCount > 0 ? (
        <span className="sr-only" role="status">
          {t('loading')}
        </span>
      ) : null}

      <div
        className={
          isPhoneLayout ? 'recent-strip' : `recent-strip ${styles.compact}`
        }
      >
        {boxes.map((box) => (
          <button
            key={box.id}
            type="button"
            onClick={() => onSelectBox(box.id)}
          >
            <span className="recent-box-heading">
              <strong>{box.global_code}</strong>
            </span>
            <small>{box.species.scientific_name}</small>
            <span className="recent-box-meta">
              <span>{box.thermal_zone?.name ?? t('noZone')}</span>
            </span>
            {!isPhoneLayout ? (
              <span className="recent-box-chevron" aria-hidden="true">
                <PolypbaseIcon name="chevron-right" size={16} />
              </span>
            ) : null}
          </button>
        ))}

        {Array.from(
          { length: placeholderCount },
          (_, index) => `recent-loading-${index}`,
        ).map((slotKey) => (
          <div
            key={slotKey}
            className={styles.loadingCard}
            data-recent-loading-slot="true"
            aria-hidden="true"
          >
            <LoadingBlock shape="text" className={styles.loadingCode} />
            <LoadingBlock shape="text" className={styles.loadingSpecies} />
            <LoadingBlock shape="text" className={styles.loadingZone} />
          </div>
        ))}
      </div>
    </section>
  );
}
