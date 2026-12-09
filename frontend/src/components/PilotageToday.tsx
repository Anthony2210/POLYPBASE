import { useEffect, useMemo, useState } from 'react';

import { apiGet } from '../api/client';
import { useIsTabletLayout } from '../hooks/useIsTabletLayout';
import { getLanguageLocale, type Translator } from '../i18n';
import PilotageActions from './PilotageActions';
import styles from './PilotageToday.module.css';
import SkeletonRows from './SkeletonRows';
import TodayLocationCard, {
  type TodayBox,
  type TodayLocation,
} from './TodayLocationCard';

const TODAY_PATH = '/api/overview/active-boxes/?today_only=1';
const statusOrder = { missed: 0, due_today: 1, recorded: 2 };
type TodayPayload = { reference_date: string; results: TodayBox[] };
type TodayRead =
  | { kind: 'loading' }
  | { kind: 'error' }
  | ({ kind: 'ready' } & TodayPayload);

type PilotageTodayProps = {
  activeOrganizationId: number;
  onOpenBox: (id: number) => void;
  onOpenZone: (id: number) => void;
  onOpenProfileActions: () => void;
  t: Translator;
};

function groupByLocation(boxes: TodayBox[], locale: string) {
  const groups = new Map<number | null, TodayLocation>();
  for (const box of boxes) {
    const id = box.thermal_zone?.id ?? null;
    const location = groups.get(id) ?? { zone: box.thermal_zone, boxes: [] };
    location.boxes.push(box);
    groups.set(id, location);
  }
  for (const { boxes: rows } of groups.values()) {
    rows.sort(
      (a, b) =>
        statusOrder[a.status] - statusOrder[b.status] ||
        (a.local_code || a.global_code).localeCompare(
          b.local_code || b.global_code,
          locale,
        ),
    );
  }
  return [...groups.values()].sort(
    (a, b) =>
      Number(!a.zone) - Number(!b.zone) ||
      (a.zone?.name ?? '').localeCompare(b.zone?.name ?? '', locale),
  );
}

function TodayRecords({
  onOpenBox,
  onOpenZone,
  t,
}: Pick<PilotageTodayProps, 'onOpenBox' | 'onOpenZone' | 't'>) {
  const [read, setRead] = useState<TodayRead>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const locale = getLanguageLocale(t.language);
  const groups = useMemo(
    () => (read.kind === 'ready' ? groupByLocation(read.results, locale) : []),
    [read, locale],
  );

  // Home remounts on return from recording. Don't share an earlier in-flight GET.
  // biome-ignore lint/correctness/useExhaustiveDependencies: A retry uses the same URL.
  useEffect(() => {
    let current = true;
    void Promise.resolve().then(async () => {
      if (!current) return;
      try {
        const payload = await apiGet<TodayPayload>(TODAY_PATH, {
          cache: 'no-store',
        });
        if (current) setRead({ kind: 'ready', ...payload });
      } catch {
        if (current) setRead({ kind: 'error' });
      }
    });
    return () => {
      current = false;
    };
  }, [attempt]);

  return (
    <section className={styles.card} aria-labelledby="pilotage-day-heading">
      <header className={styles.header}>
        <h2 id="pilotage-day-heading">{t('pilotageRecordsHeading')}</h2>
        {read.kind === 'ready' ? (
          <time dateTime={read.reference_date}>
            {new Intl.DateTimeFormat(locale, {
              dateStyle: 'medium',
              timeZone: 'UTC',
            }).format(new Date(`${read.reference_date}T00:00:00Z`))}
          </time>
        ) : null}
      </header>
      {read.kind === 'loading' ? (
        <div className={styles.locations} role="status">
          <span className="sr-only">{t('loading')}</span>
          <div className={styles.locationSkeleton}>
            <SkeletonRows count={3} />
          </div>
          <div className={styles.locationSkeleton}>
            <SkeletonRows count={3} />
          </div>
        </div>
      ) : read.kind === 'error' ? (
        <div>
          <p role="alert" className="inline-error">
            {t('pilotageTodayError')}
          </p>
          <button
            type="button"
            className="secondary-button"
            onClick={() => {
              setRead({ kind: 'loading' });
              setAttempt((value) => value + 1);
            }}
          >
            {t('commonRetry')}
          </button>
        </div>
      ) : groups.length ? (
        <div className={styles.locations}>
          {groups.map((location) => (
            <TodayLocationCard
              key={location.zone?.id ?? 'unlocated'}
              location={location}
              onOpenBox={onOpenBox}
              onOpenZone={onOpenZone}
              t={t}
            />
          ))}
        </div>
      ) : (
        <p className="muted compact-text">{t('pilotageTodayEmpty')}</p>
      )}
    </section>
  );
}

export default function PilotageToday({
  activeOrganizationId,
  onOpenBox,
  onOpenZone,
  onOpenProfileActions,
  t,
}: PilotageTodayProps) {
  const isTablet = useIsTabletLayout();
  return (
    <div className={styles.today} data-layout={isTablet ? 'tablet' : 'desktop'}>
      <TodayRecords
        key={activeOrganizationId}
        onOpenBox={onOpenBox}
        onOpenZone={onOpenZone}
        t={t}
      />
      <PilotageActions
        activeOrganizationId={activeOrganizationId}
        isTablet={isTablet}
        onOpenBox={onOpenBox}
        onOpenProfileActions={onOpenProfileActions}
        t={t}
      />
    </div>
  );
}
