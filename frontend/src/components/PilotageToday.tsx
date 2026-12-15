import { useEffect, useMemo, useState } from 'react';

import { apiGet } from '../api/client';
import { useIsTabletLayout } from '../hooks/useIsTabletLayout';
import { getLanguageLocale, type Translator } from '../i18n';
import { followEntityLink } from '../utils/entityLink';
import {
  sortZonesByReferenceTemperature,
  type ZoneTemperatureOrderSource,
} from '../utils/thermalZoneOrdering';
import PilotageActions from './PilotageActions';
import styles from './PilotageToday.module.css';
import SkeletonRows from './SkeletonRows';
import TodayLocationCard, {
  type TodayBox,
  type TodayLocation,
} from './TodayLocationCard';

const TODAY_PATH = '/api/overview/active-boxes/?today_only=1';

type TodayPayload = {
  reference_date: string;
  results: TodayBox[];
  next_planned_day: { date: string; count: number } | null;
};
type TodayRead =
  | { kind: 'loading' }
  | { kind: 'error' }
  | ({ kind: 'ready' } & TodayPayload);

type PilotageTodayProps = {
  activeOrganizationId: number;
  onOpenBox: (id: number) => void;
  onOpenBoxByCode: (code: string) => void;
  onOpenZone: (id: number) => void;
  onOpenPersonalJournal: () => void;
  onOpenOverview: () => void;
  zones: ZoneTemperatureOrderSource[];
  t: Translator;
};

function groupByLocation(
  boxes: TodayBox[],
  locale: string,
  zones: ZoneTemperatureOrderSource[],
) {
  const groups = new Map<number | null, TodayLocation>();
  for (const box of boxes) {
    const id = box.thermal_zone?.id ?? null;
    const location = groups.get(id) ?? { zone: box.thermal_zone, boxes: [] };
    location.boxes.push(box);
    groups.set(id, location);
  }
  for (const { boxes: rows } of groups.values()) {
    rows.sort((a, b) => a.global_code.localeCompare(b.global_code, locale));
  }

  const zoneOrder = new Map(
    sortZonesByReferenceTemperature(zones).map(({ id }, index) => [id, index]),
  );
  const collator = new Intl.Collator(locale, {
    numeric: true,
    sensitivity: 'base',
  });
  return [...groups.values()].sort((first, second) => {
    const noZoneOrder = Number(!first.zone) - Number(!second.zone);
    if (noZoneOrder) return noZoneOrder;

    const firstOrder = first.zone ? zoneOrder.get(first.zone.id) : undefined;
    const secondOrder = second.zone ? zoneOrder.get(second.zone.id) : undefined;
    if (firstOrder !== undefined || secondOrder !== undefined) {
      const locationOrder =
        (firstOrder ?? Number.POSITIVE_INFINITY) -
        (secondOrder ?? Number.POSITIVE_INFINITY);
      if (locationOrder) return locationOrder;
    }

    return collator.compare(first.zone?.name ?? '', second.zone?.name ?? '');
  });
}

function TodayRecords({
  onOpenBox,
  onOpenOverview,
  onOpenZone,
  zones,
  t,
}: Pick<
  PilotageTodayProps,
  'onOpenBox' | 'onOpenOverview' | 'onOpenZone' | 'zones' | 't'
>) {
  const [read, setRead] = useState<TodayRead>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const locale = getLanguageLocale(t.language);
  const groups = useMemo(
    () =>
      read.kind === 'ready' ? groupByLocation(read.results, locale, zones) : [],
    [read, locale, zones],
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
      <header className={`${styles.header} section-title`}>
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
        <div>
          <p className="muted compact-text">{t('pilotageTodayEmpty')}</p>
          {read.next_planned_day ? (
            <p className="muted compact-text">
              <a
                className="entity-link"
                href="/overview"
                onClick={(event) => followEntityLink(event, onOpenOverview)}
              >
                {t(
                  read.next_planned_day.count === 1
                    ? 'pilotageNextPlannedDayOne'
                    : 'pilotageNextPlannedDayMany',
                )
                  .replace(
                    '{date}',
                    new Intl.DateTimeFormat(locale, {
                      weekday: 'long',
                      day: 'numeric',
                      month: 'short',
                      timeZone: 'UTC',
                    }).format(
                      new Date(`${read.next_planned_day.date}T00:00:00Z`),
                    ),
                  )
                  .replace('{count}', String(read.next_planned_day.count))}
              </a>
            </p>
          ) : null}
        </div>
      )}
    </section>
  );
}

export default function PilotageToday({
  activeOrganizationId,
  onOpenBox,
  onOpenBoxByCode,
  onOpenZone,
  onOpenOverview,
  onOpenPersonalJournal,
  zones,
  t,
}: PilotageTodayProps) {
  const isTablet = useIsTabletLayout();
  return (
    <div className={styles.today} data-layout={isTablet ? 'tablet' : 'desktop'}>
      <TodayRecords
        key={activeOrganizationId}
        onOpenBox={onOpenBox}
        onOpenOverview={onOpenOverview}
        onOpenZone={onOpenZone}
        zones={zones}
        t={t}
      />
      <PilotageActions
        activeOrganizationId={activeOrganizationId}
        isTablet={isTablet}
        onOpenBoxByCode={onOpenBoxByCode}
        onOpenPersonalJournal={onOpenPersonalJournal}
        t={t}
      />
    </div>
  );
}
