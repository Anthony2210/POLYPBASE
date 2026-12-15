import { useEffect, useMemo, useRef, useState } from 'react';

import { apiGet } from '../api/client';
import { useIsTabletLayout } from '../hooks/useIsTabletLayout';
import { getLanguageLocale, type Translator } from '../i18n';
import {
  sortZonesByReferenceTemperature,
  type ZoneTemperatureOrderSource,
} from '../utils/thermalZoneOrdering';
import PilotageActions from './PilotageActions';
import styles from './PilotageToday.module.css';
import { EmptyState } from './states/EmptyState';
import { InlineError } from './states/InlineError';
import { LoadingState } from './states/LoadingBlock';
import { StaleDataBanner } from './states/StaleDataBanner';
import TodayLocationRow, {
  type TodayBox,
  type TodayLocation,
  type ZoneThermalMonitoringSummary,
} from './TodayLocationRow';

const TODAY_PATH =
  '/api/overview/active-boxes/?today_only=1&include_thermal_monitoring=1';

type TodayThermalMonitoring = {
  start: string;
  end: string;
  zones: Record<string, ZoneThermalMonitoringSummary>;
};

type TodayPayload = {
  reference_date: string;
  results: TodayBox[];
  next_planned_day: { date: string; count: number } | null;
  thermal_monitoring?: TodayThermalMonitoring | null;
};

type LoadedToday = {
  payload: TodayPayload;
  updatedAt: Date;
};

type TodayRead = {
  status: 'loading' | 'ready' | 'error';
  loaded: LoadedToday | null;
};

type PilotageTodayProps = {
  activeOrganizationId: number;
  onOpenBox?: (id: number) => void;
  onOpenBoxByCode: (code: string) => void;
  onOpenZone: (id: number) => void;
  onOpenPersonalJournal: () => void;
  onOpenOverview: () => void;
  zones: ZoneTemperatureOrderSource[];
  t: Translator;
};

function parseTimestampMs(value: string | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function groupByLocation(
  payload: TodayPayload,
  locale: string,
  zones: ZoneTemperatureOrderSource[],
): TodayLocation[] {
  const monitoringByZone = payload.thermal_monitoring?.zones ?? {};
  const windowStartMs = parseTimestampMs(payload.thermal_monitoring?.start);
  const windowEndMs = parseTimestampMs(payload.thermal_monitoring?.end);
  const groups = new Map<number | null, TodayLocation>();
  for (const box of payload.results) {
    const id = box.thermal_zone?.id ?? null;
    const location = groups.get(id) ?? {
      zone: box.thermal_zone,
      boxes: [],
      monitoring: id !== null ? (monitoringByZone[String(id)] ?? null) : null,
      windowStartMs,
      windowEndMs,
    };
    location.boxes.push(box);
    groups.set(id, location);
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
  onOpenOverview,
  onOpenZone,
  zones,
  t,
}: Pick<PilotageTodayProps, 'onOpenOverview' | 'onOpenZone' | 'zones' | 't'>) {
  const [read, setRead] = useState<TodayRead>({
    status: 'loading',
    loaded: null,
  });
  const [attempt, setAttempt] = useState(0);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const locale = getLanguageLocale(t.language);
  const payload = read.loaded?.payload ?? null;
  const groups = useMemo(
    () => (payload ? groupByLocation(payload, locale, zones) : []),
    [payload, locale, zones],
  );

  // Home remounts on return from recording. Don't share an earlier in-flight GET.
  // biome-ignore lint/correctness/useExhaustiveDependencies: A retry uses the same URL.
  useEffect(() => {
    let current = true;
    void Promise.resolve().then(async () => {
      if (!current) return;
      try {
        const nextPayload = await apiGet<TodayPayload>(TODAY_PATH, {
          cache: 'no-store',
        });
        if (current) {
          setRead({
            status: 'ready',
            loaded: { payload: nextPayload, updatedAt: new Date() },
          });
        }
      } catch {
        if (current) {
          setRead((prev) => ({ status: 'error', loaded: prev.loaded }));
        }
      }
    });
    return () => {
      current = false;
    };
  }, [attempt]);

  function handleRetry() {
    setRead((prev) => ({ status: 'loading', loaded: prev.loaded }));
    setAttempt((value) => value + 1);
  }

  const nextPlannedLabel = payload?.next_planned_day
    ? t(
        payload.next_planned_day.count === 1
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
          }).format(new Date(`${payload.next_planned_day.date}T00:00:00Z`)),
        )
        .replace('{count}', String(payload.next_planned_day.count))
    : null;

  return (
    <section className={styles.card} aria-labelledby="pilotage-day-heading">
      <header className={`${styles.header} section-title`}>
        <h2 id="pilotage-day-heading" ref={headingRef} tabIndex={-1}>
          {t('pilotageRecordsHeading')}
        </h2>
        {payload ? (
          <time dateTime={payload.reference_date}>
            {new Intl.DateTimeFormat(locale, {
              dateStyle: 'medium',
              timeZone: 'UTC',
            }).format(new Date(`${payload.reference_date}T00:00:00Z`))}
          </time>
        ) : null}
      </header>

      {read.loaded && read.status === 'error' ? (
        <StaleDataBanner
          updatedAt={read.loaded.updatedAt}
          onRetry={handleRetry}
          isRetrying={false}
          locale={locale}
          focusAfterRetryRef={headingRef}
          t={t}
        />
      ) : null}

      {!read.loaded && read.status === 'loading' ? (
        <LoadingState label={t('loading')} shape="row" count={3} />
      ) : !read.loaded && read.status === 'error' ? (
        <InlineError
          compact
          title={t('pilotageRecordsHeading')}
          message={t('pilotageTodayError')}
          retryLabel={t('commonRetry')}
          onRetry={handleRetry}
          focusAfterRetryRef={headingRef}
        />
      ) : groups.length ? (
        // biome-ignore lint/a11y/noRedundantRoles: Safari drops list semantics with list-style: none.
        <ul className={styles.rows} role="list">
          {groups.map((location) => (
            <li key={location.zone?.id ?? 'unlocated'}>
              <TodayLocationRow
                location={location}
                onOpenZone={onOpenZone}
                t={t}
              />
            </li>
          ))}
        </ul>
      ) : (
        <EmptyState
          compact
          title={t('pilotageTodayEmpty')}
          action={
            nextPlannedLabel
              ? {
                  label: nextPlannedLabel,
                  onClick: () => onOpenOverview(),
                  variant: 'secondary',
                }
              : null
          }
        />
      )}
    </section>
  );
}

export default function PilotageToday({
  activeOrganizationId,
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
