import { CalendarDays, Printer } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { getLanguageLocale, type Language, type Translator } from '../i18n';

import type {
  BoxDetail,
  OverviewBox,
  OverviewChartBatchBox,
  OverviewChartBatchResponse,
  OverviewResponse,
} from '../types';
import {
  createOverviewHistory,
  overviewDefaultRange,
  scopeOverviewTemperatures,
  type OverviewHistoryState,
} from '../utils/overviewHistory';
import {
  applyHistoricalTransitions,
  projectBoxHistory,
  projectRecordedMovements,
} from '../utils/boxHistory';
import BiologicalTrendChart from './BiologicalTrendChart';
import ChartWindowControls from './ChartWindowControls';
import PageLoader, { InlineChartLoader } from './PageLoader';

import { useTemperatureHistory } from '../hooks/useTemperatureHistory';
import TemperatureHistoryStatus from './TemperatureHistoryStatus';
import { useHistoricalTemperatures } from '../hooks/useHistoricalTemperatures';
import {
  loadHistoricalTemperatures,
  weeklyTrendTemperatures,
} from '../utils/historicalTemperature';
import HistoricalTemperatureStatus from './HistoricalTemperatureStatus';
import { useTemperatureChartActivation } from '../hooks/useTemperatureChartActivation';
import { loadTemperatureHistory } from '../utils/temperatureHistory';
import { useTemperatureSetpoints } from '../hooks/useTemperatureSetpoints';
import {
  loadTemperatureSetpoints,
  setpointTrendTemperatures,
} from '../utils/setpointTemperature';

import { createTemperatureLoadQueue } from '../utils/temperatureLoadQueue';
import OverviewPlanningPage, {
  followOverviewLink,
  OverviewBoxLink,
} from './OverviewPlanningPage';
import OverviewFilterBar, {
  OverviewSearchField,
  OverviewGroupField,
  OverviewSortField,
  type OverviewSortOrder,
} from './OverviewFilterBar';
import OverviewPlanningPrint from './OverviewPlanningPrint';
import type { SaveOverviewWeekday } from './OverviewWeekdayBadge';
import { formatWeekdayName } from '../utils/weekday';
import { memberSpeciesPath } from '../utils/memberSpecies';
import {
  compareWeeklyRecording,
  groupOverviewEntries,
  matchesOverviewFocus,
  type OverviewFocusFilter,
  type OverviewGrouping,
} from './overviewPlanning';

const OVERVIEW_CHART_BATCH_SIZE = 48;

type OverviewTemperatureLoaders = {
  daily: typeof loadTemperatureHistory;
  historical: typeof loadHistoricalTemperatures;
  setpoints: typeof loadTemperatureSetpoints;
};

type OverviewEntry = {
  box: OverviewBox;
  latestDate: string;
  zoneName: string;
  searchText: string;
};

function hasOverviewTemperatureSeries(
  series: OverviewChartBatchResponse['temperatures_by_zone'],
  zoneId: number,
) {
  return Object.keys(series).includes(String(zoneId));
}

export default function OverviewView({
  loadHistory,
  loadChartBatch,
  overview,
  isLoading,
  language,
  onSelectBox,
  onOpenZone,
  onQuickSavePlanning,
  institutionName = '',
  onOpenSpecies,
  awaitingPlanningRefresh = false,
  t,
}: {
  loadHistory: (boxId: number) => Promise<BoxDetail>;
  loadChartBatch?: (
    boxIds: number[],
    signal: AbortSignal,
    knownZoneIds: number[],
    referenceDate: string,
  ) => Promise<OverviewChartBatchResponse>;
  overview: OverviewResponse | null;
  isLoading: boolean;
  language: Language;
  onSelectBox: (id: number) => void;
  onOpenZone: (zoneId: number) => void;
  onQuickSavePlanning?: SaveOverviewWeekday;
  institutionName?: string;
  onOpenSpecies: (speciesId: number) => void;
  awaitingPlanningRefresh?: boolean;
  t: Translator;
}) {
  const [speciesFilter, setSpeciesFilter] = useState('');
  const [grouping, setGrouping] = useState<OverviewGrouping>('weekday');
  const [sortOrder, setSortOrder] = useState<OverviewSortOrder>('oldest');
  const [focusFilter, setFocusFilter] = useState<OverviewFocusFilter>('all');
  const [query, setQuery] = useState('');
  const [isEditingPlanning, setIsEditingPlanning] = useState(false);
  const [visibleCount, setVisibleCount] = useState(12);
  const [chartDataById, setChartDataById] = useState<
    Record<number, OverviewChartBatchBox>
  >({});
  const [chartErrors, setChartErrors] = useState<Record<number, boolean>>({});
  const [temperaturesByZone, setTemperaturesByZone] = useState<
    OverviewChartBatchResponse['temperatures_by_zone']
  >({});
  const cardElements = useRef(new Map<number, HTMLElement>());
  const chartDataRef = useRef(chartDataById);
  chartDataRef.current = chartDataById;
  const temperaturesByZoneRef = useRef(temperaturesByZone);
  temperaturesByZoneRef.current = temperaturesByZone;
  const schedulerRef = useRef<{
    controller: AbortController;
    retryQueue: number[][];
    priorityQueue: number[][];
    backgroundQueue: number[][];
    active: number;
    requiredZoneIds: number[];
    zoneIdsByBox: Map<number, number | null>;
    pump: () => void;
  } | null>(null);
  const temperatureLoaders = useMemo<OverviewTemperatureLoaders>(() => {
    // Share two slots across all cards and all temperature sources.
    const queue = createTemperatureLoadQueue(2);
    return {
      daily: (boxId, range, signal) =>
        queue.run(signal, () => loadTemperatureHistory(boxId, range, signal)),
      historical: (boxId, range, signal) =>
        queue.run(signal, () =>
          loadHistoricalTemperatures(boxId, range, signal),
        ),
      setpoints: (boxId, signal) =>
        queue.run(signal, () => loadTemperatureSetpoints(boxId, signal)),
    };
  }, []);
  const overviewBoxes = overview?.results;
  const noZoneLabel = t('noZone');
  const trackedEntries = useMemo<OverviewEntry[]>(
    () =>
      (overviewBoxes ?? []).map((box) => {
        const zoneName = box.thermal_zone?.name ?? noZoneLabel;

        return {
          box,
          latestDate:
            box.latest_biological_measurement_on ??
            box.measurements[box.measurements.length - 1]?.date ??
            '',
          zoneName,
          searchText: [
            box.global_code,
            box.species_name,
            box.strain_code,
            zoneName,
          ]
            .join(' ')
            .toLocaleLowerCase(),
        };
      }),
    [noZoneLabel, overviewBoxes],
  );
  const speciesOptions = useMemo(
    () =>
      Array.from(
        new Set(trackedEntries.map((entry) => entry.box.species_name)),
      ).sort(),
    [trackedEntries],
  );
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const filteredEntries = useMemo(
    () =>
      trackedEntries
        .filter((entry) => {
          if (!matchesOverviewFocus(entry.box, focusFilter)) return false;
          if (speciesFilter && entry.box.species_name !== speciesFilter)
            return false;
          return !normalizedQuery || entry.searchText.includes(normalizedQuery);
        })
        .sort(
          (first, second) =>
            compareWeeklyRecording(first.box, second.box) ||
            sortOverviewEntries(first, second, sortOrder),
        ),
    [focusFilter, normalizedQuery, sortOrder, speciesFilter, trackedEntries],
  );
  const referenceDate = overview?.planning.reference_date;
  const groups = useMemo(
    () =>
      groupOverviewEntries(filteredEntries, grouping, t, {
        referenceDate,
        showUnscheduledHeading: false,
      }),
    [filteredEntries, grouping, referenceDate, t],
  );
  const chartOrderIds = groups.flatMap((group) =>
    group.entries.map(({ box }) => box.id),
  );
  const chartOrderKey = chartOrderIds.join(',');
  const zoneIdsByBox = useMemo(
    () =>
      new Map(
        (overviewBoxes ?? []).map((box) => [
          box.id,
          box.thermal_zone?.id ?? null,
        ]),
      ),
    [overviewBoxes],
  );
  const chartZoneKey = Array.from(
    new Set(
      chartOrderIds.flatMap((id) => {
        const zoneId = zoneIdsByBox.get(id);
        return zoneId == null ? [] : [zoneId];
      }),
    ),
  )
    .sort((first, second) => first - second)
    .join(',');
  const chartQueueKey = JSON.stringify([
    focusFilter,
    grouping,
    normalizedQuery,
    sortOrder,
    speciesFilter,
    chartOrderKey,
  ]);
  const [initialVisibleCharts, setInitialVisibleCharts] = useState<{
    key: string;
    ids: number[];
  } | null>(null);

  const shownCount = Math.min(visibleCount, filteredEntries.length);
  let remaining = shownCount;
  const visibleGroups = groups.flatMap((group) => {
    if (!remaining) return [];
    const visibleEntries = group.entries.slice(0, remaining);
    remaining -= visibleEntries.length;
    return [{ ...group, visibleEntries }];
  });
  const toggleFocusFilter = (
    targetFilter: Exclude<OverviewFocusFilter, 'all'>,
  ) => {
    setFocusFilter((currentFilter) =>
      currentFilter === targetFilter ? 'all' : targetFilter,
    );
  };
  const hasCustomizedOverview = Boolean(
    focusFilter !== 'all' ||
      speciesFilter ||
      grouping !== 'weekday' ||
      normalizedQuery ||
      sortOrder !== 'oldest',
  );
  const resetOverview = () => {
    setFocusFilter('all');
    setSpeciesFilter('');
    setGrouping('weekday');
    setQuery('');
    setSortOrder('oldest');
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: Restart pagination when a filter changes.
  useEffect(() => {
    setVisibleCount(12);
  }, [focusFilter, grouping, normalizedQuery, sortOrder, speciesFilter]);

  useEffect(() => {
    if (!loadChartBatch || !chartOrderKey) return undefined;
    let disposed = false;
    let observer: IntersectionObserver | null = null;
    const visible = new Set<number>();
    const publish = (ids: number[]) => {
      if (disposed) return;
      setInitialVisibleCharts({ key: chartQueueKey, ids });
      observer?.disconnect();
      window.clearTimeout(fallbackTimer);
    };
    const fallbackTimer = window.setTimeout(() => {
      publish(
        visible.size
          ? chartOrderKey
              .split(',')
              .map(Number)
              .filter((id) => visible.has(id))
          : chartOrderKey.split(',').map(Number).slice(0, 25),
      );
    }, 120);
    const ids = chartOrderKey.split(',').map(Number).slice(0, shownCount);
    if (typeof IntersectionObserver === 'undefined') {
      publish(chartOrderKey.split(',').map(Number).slice(0, 25));
    } else {
      observer = new IntersectionObserver((entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const id = Number(
            (entry.target as HTMLElement).dataset.overviewBoxId,
          );
          if (Number.isInteger(id)) visible.add(id);
        }
        if (visible.size) {
          publish(
            chartOrderKey
              .split(',')
              .map(Number)
              .filter((id) => visible.has(id)),
          );
        }
      });
      for (const id of ids) {
        const element = cardElements.current.get(id);
        if (element) observer.observe(element);
      }
    }
    return () => {
      disposed = true;
      observer?.disconnect();
      window.clearTimeout(fallbackTimer);
    };
  }, [chartOrderKey, chartQueueKey, loadChartBatch, shownCount]);

  useEffect(() => {
    if (!loadChartBatch || !overview) return undefined;
    const visible = initialVisibleCharts;
    if (!visible || visible.key !== chartQueueKey) return undefined;
    const controller = new AbortController();
    const chartOrder = chartOrderKey
      ? chartOrderKey.split(',').map(Number)
      : [];
    const loaded = chartDataRef.current;
    const pendingIds = chartOrder.filter((id) => loaded[id] == null);
    const visibleSet = new Set(visible.ids);
    const priorityIds = pendingIds.filter((id) => visibleSet.has(id));
    const backgroundIds = pendingIds.filter((id) => !visibleSet.has(id));
    const chunks = (ids: number[]) =>
      Array.from(
        { length: Math.ceil(ids.length / OVERVIEW_CHART_BATCH_SIZE) },
        (_, index) =>
          ids.slice(
            index * OVERVIEW_CHART_BATCH_SIZE,
            (index + 1) * OVERVIEW_CHART_BATCH_SIZE,
          ),
      );
    const scheduler = {
      controller,
      retryQueue: [] as number[][],
      priorityQueue: chunks(priorityIds),
      backgroundQueue: chunks(backgroundIds),
      active: 0,
      requiredZoneIds: chartZoneKey ? chartZoneKey.split(',').map(Number) : [],
      zoneIdsByBox,
      pump: () => {},
    };
    schedulerRef.current = scheduler;
    scheduler.pump = () => {
      if (controller.signal.aborted || schedulerRef.current !== scheduler)
        return;
      while (scheduler.active < 2) {
        const allZoneSeriesLoaded = scheduler.requiredZoneIds.every((zoneId) =>
          hasOverviewTemperatureSeries(temperaturesByZoneRef.current, zoneId),
        );
        if (scheduler.active >= (allZoneSeriesLoaded ? 2 : 1)) return;
        const ids =
          scheduler.retryQueue.shift() ??
          scheduler.priorityQueue.shift() ??
          (scheduler.priorityQueue.length === 0 && scheduler.active === 0
            ? scheduler.backgroundQueue.shift()
            : undefined);
        if (!ids) return;
        const knownZoneIds = Array.from(
          new Set(
            ids
              .map((id) => scheduler.zoneIdsByBox.get(id))
              .filter(
                (zoneId): zoneId is number =>
                  zoneId != null &&
                  hasOverviewTemperatureSeries(
                    temperaturesByZoneRef.current,
                    zoneId,
                  ),
              ),
          ),
        );
        scheduler.active += 1;
        void loadChartBatch(
          ids,
          controller.signal,
          knownZoneIds,
          overview.history_end_date,
        )
          .then((batch) => {
            if (controller.signal.aborted || schedulerRef.current !== scheduler)
              return;
            if (
              batch.history_start_date !== overview.history_start_date ||
              batch.history_end_date !== overview.history_end_date
            ) {
              throw new Error(
                'Overview chart batch history bounds differ from planning.',
              );
            }
            const received = new Set(batch.results.map((box) => box.id));
            const nextChartData = { ...chartDataRef.current };
            for (const box of batch.results) nextChartData[box.id] = box;
            chartDataRef.current = nextChartData;
            setChartDataById(nextChartData);
            setChartErrors((current) => {
              const next = { ...current };
              ids.forEach((id) => {
                if (received.has(id)) delete next[id];
                else next[id] = true;
              });
              return next;
            });
            const nextTemperaturesByZone = {
              ...temperaturesByZoneRef.current,
              ...batch.temperatures_by_zone,
            };
            temperaturesByZoneRef.current = nextTemperaturesByZone;
            setTemperaturesByZone(nextTemperaturesByZone);
          })
          .catch(() => {
            if (controller.signal.aborted || schedulerRef.current !== scheduler)
              return;

            setChartErrors((current) => {
              const next = { ...current };
              ids.forEach((id) => {
                if (chartDataRef.current[id] == null) next[id] = true;
              });
              return next;
            });
          })
          .finally(() => {
            scheduler.active -= 1;
            scheduler.pump();
          });
      }
    };
    scheduler.pump();
    return () => {
      controller.abort();
      if (schedulerRef.current === scheduler) schedulerRef.current = null;
    };
  }, [
    chartQueueKey,
    chartOrderKey,
    chartZoneKey,
    initialVisibleCharts,
    loadChartBatch,
    overview,
    zoneIdsByBox,
  ]);

  function registerChartRetry(boxId: number) {
    const scheduler = schedulerRef.current;
    if (!scheduler || scheduler.controller.signal.aborted) return;
    setChartErrors((current) => ({ ...current, [boxId]: false }));
    scheduler.retryQueue.push([boxId]);
    scheduler.pump();
  }

  if (isLoading) {
    return <PageLoader variant="overview" label={t('overview')} />;
  }
  if (!overview) return null;

  const { counters } = overview.planning;
  const summaryActions = [
    {
      filter: 'to_record',
      label: t('overviewToRecord'),
      color: 'is-to-record',
    },
    { filter: 'done', label: t('overviewDone'), color: 'is-done' },
    { filter: 'anomalies', label: t('overviewAnomalies'), color: 'is-missed' },
  ] as const;

  function renderSpecies(box: OverviewBox) {
    const speciesId = box.species_id;
    return speciesId != null ? (
      <a
        className="entity-link box-species-name"
        href={memberSpeciesPath(speciesId)}
        onClick={(event) =>
          followOverviewLink(event, () => onOpenSpecies(speciesId))
        }
      >
        {box.species_name}
      </a>
    ) : (
      box.species_name
    );
  }
  const actions = onQuickSavePlanning ? (
    <div className="overview-page-actions">
      <button
        type="button"
        className="icon-button overview-print-action"
        aria-label={t('overviewPlanningPrint')}
        title={t('overviewPlanningPrint')}
        onClick={() => window.print()}
      >
        <Printer aria-hidden="true" />
      </button>
      <button
        type="button"
        className="overview-edit-action button-icon-label"
        aria-pressed={isEditingPlanning}
        disabled={awaitingPlanningRefresh}
        onClick={() => setIsEditingPlanning(!isEditingPlanning)}
      >
        <CalendarDays aria-hidden="true" />
        {t('overviewPlanningEdit')}
      </button>
    </div>
  ) : null;
  const print = onQuickSavePlanning ? (
    <OverviewPlanningPrint
      boxes={overview.results}
      institution={institutionName}
      t={t}
    />
  ) : null;

  return (
    <>
      <section className="overview-page overview-screen">
        <header className="overview-heading">
          <h1>{t('overview')}</h1>
          {actions}
        </header>
        {isEditingPlanning && onQuickSavePlanning ? (
          <OverviewPlanningPage
            boxes={overview.results}
            save={onQuickSavePlanning}
            awaitingRefresh={awaitingPlanningRefresh}
            onOpen={onSelectBox}
            speciesLabel={renderSpecies}
            t={t}
          />
        ) : (
          <>
            <header className="overview-intro overview-intro-priority">
              {/* biome-ignore lint/a11y/useSemanticElements: These navigation filters are not form fields. */}
              <div
                className="overview-summary-actions"
                role="group"
                aria-label={t('overviewFilters')}
              >
                {summaryActions.map(({ filter, label, color }) => (
                  <button
                    key={filter}
                    type="button"
                    aria-pressed={focusFilter === filter}
                    aria-label={`${label}: ${counters[filter]}`}
                    className={
                      focusFilter === filter ? `${color} is-active` : color
                    }
                    onClick={() => toggleFocusFilter(filter)}
                  >
                    <span>{label}</span>
                    <strong>{counters[filter]}</strong>
                  </button>
                ))}
              </div>
            </header>

            <OverviewFilterBar
              shown={shownCount}
              total={filteredEntries.length}
              onReset={hasCustomizedOverview ? resetOverview : undefined}
              t={t}
            >
              <OverviewSearchField query={query} onChange={setQuery} t={t} />
              <label>
                <span>{t('commonSpecies')}</span>
                <select
                  value={speciesFilter}
                  onChange={(event) => setSpeciesFilter(event.target.value)}
                >
                  <option value="">{t('overviewFilterAllSpecies')}</option>
                  {speciesOptions.map((speciesName) => (
                    <option key={speciesName} value={speciesName}>
                      {speciesName}
                    </option>
                  ))}
                </select>
              </label>
              <OverviewGroupField
                grouping={grouping}
                onChange={setGrouping}
                t={t}
              />
              <OverviewSortField
                sort={sortOrder}
                onChange={setSortOrder}
                t={t}
              />
            </OverviewFilterBar>

            {trackedEntries.length > 0 && filteredEntries.length > 0 ? (
              <div className="overview-list">
                {visibleGroups.map(
                  ({ id, heading, entries, visibleEntries }) => (
                    <div className="overview-box-list" key={id}>
                      {heading != null && (
                        <h2 className="overview-group-heading">
                          {heading}
                          {(grouping === 'weekday' ||
                            grouping === 'location') && (
                            <small
                              className="overview-group-progress"
                              title={t('overviewDone')}
                            >
                              <span className="sr-only">
                                {t('overviewDone')}{' '}
                              </span>
                              (
                              {
                                entries.filter(
                                  ({ box }) => box.recorded_current_week,
                                ).length
                              }
                              /{entries.length})
                            </small>
                          )}
                        </h2>
                      )}
                      {visibleEntries.map((entry) => (
                        <article
                          className={`overview-box-summary overview-box-summary-priority ${overviewCardTone(entry.box)}`}
                          data-overview-box-id={entry.box.id}
                          key={entry.box.id}
                          ref={(element) => {
                            if (element)
                              cardElements.current.set(entry.box.id, element);
                            else cardElements.current.delete(entry.box.id);
                          }}
                        >
                          <header>
                            <div className="overview-box-identity">
                              <OverviewBoxLink
                                box={entry.box}
                                onOpen={onSelectBox}
                              />
                              <span>{renderSpecies(entry.box)}</span>
                            </div>
                            <div className="overview-zone-context">
                              <small className="sr-only">
                                {overviewCardStatus(entry.box, t)}
                              </small>
                              {grouping === 'location' ? (
                                <small className="overview-zone-label">
                                  {entry.box.planned_weekday == null
                                    ? t('plannedWeekdayValueNone')
                                    : formatWeekdayName(
                                        entry.box.planned_weekday,
                                        getLanguageLocale(language),
                                      )}
                                </small>
                              ) : entry.box.thermal_zone ? (
                                <button
                                  type="button"
                                  className="overview-zone-button"
                                  onClick={() => {
                                    const zone = entry.box.thermal_zone;
                                    if (zone) onOpenZone(zone.id);
                                  }}
                                >
                                  {entry.zoneName}
                                </button>
                              ) : (
                                <small className="overview-zone-label">
                                  {entry.zoneName}
                                </small>
                              )}
                            </div>
                          </header>

                          {loadChartBatch &&
                          (!chartDataById[entry.box.id] ||
                            (entry.box.thermal_zone != null &&
                              !hasOverviewTemperatureSeries(
                                temperaturesByZone,
                                entry.box.thermal_zone.id,
                              ))) ? (
                            chartErrors[entry.box.id] ? (
                              <div
                                className="overview-chart-error"
                                role="alert"
                              >
                                <p>{t('overviewChartFailed')}</p>
                                <button
                                  type="button"
                                  className="secondary-button compact-button"
                                  onClick={() =>
                                    registerChartRetry(entry.box.id)
                                  }
                                >
                                  {t('overviewChartRetry')}
                                </button>
                              </div>
                            ) : (
                              <InlineChartLoader label={t('loading')} />
                            )
                          ) : (
                            <OverviewMiniChart
                              box={
                                chartDataById[entry.box.id]
                                  ? {
                                      ...entry.box,
                                      ...chartDataById[entry.box.id],
                                      temperatures: entry.box.thermal_zone
                                        ? (temperaturesByZone[
                                            String(entry.box.thermal_zone.id)
                                          ] ?? [])
                                        : [],
                                    }
                                  : entry.box
                              }
                              loadHistory={loadHistory}
                              temperatureLoaders={temperatureLoaders}
                              language={language}
                              t={t}
                            />
                          )}
                        </article>
                      ))}
                    </div>
                  ),
                )}
                {shownCount < filteredEntries.length ? (
                  <button
                    type="button"
                    className="overview-show-more"
                    onClick={() => setVisibleCount((count) => count + 12)}
                  >
                    {t('overviewShowMore')}
                  </button>
                ) : null}
              </div>
            ) : (
              <p className="muted compact-text">
                {trackedEntries.length
                  ? t('overviewEmpty')
                  : t('weeklyNoActiveBoxes')}
              </p>
            )}
          </>
        )}
      </section>
      {print}
    </>
  );
}

function overviewCardStatus(box: OverviewBox, t: Translator) {
  switch (overviewCardTone(box)) {
    case 'is-missed':
      return t('overviewAnomalies');
    case 'is-to-record':
      return t('overviewToRecord');
    case 'is-done':
      return t('overviewDone');
    default:
      return null;
  }
}

function overviewCardTone(box: OverviewBox) {
  if (box.missed_weeks.length > 0) return 'is-missed';
  if (box.weekly_status === 'due_today') return 'is-to-record';
  return box.weekly_status === 'recorded' ? 'is-done' : 'is-neutral';
}

function sortOverviewEntries(
  first: OverviewEntry,
  second: OverviewEntry,
  order: OverviewSortOrder,
) {
  const dateOrder = first.latestDate.localeCompare(second.latestDate);
  return (
    (order === 'oldest' ? dateOrder : -dateOrder) ||
    first.box.global_code.localeCompare(second.box.global_code)
  );
}

function OverviewMiniChart({
  box,
  loadHistory,
  temperatureLoaders,
  language,
  t,
}: {
  box: OverviewBox;
  loadHistory: (boxId: number) => Promise<BoxDetail>;
  temperatureLoaders: OverviewTemperatureLoaders;
  language: Language;
  t: Translator;
}) {
  const recentWindow = useMemo(
    () => overviewDefaultRange(new Date(`${box.history_end_date}T00:00:00`)),
    [box],
  );
  const earliestDate = box.earliest_biological_measurement_on;
  // The whole recorded history is the default view; the extent never shrinks below 3 months.
  const defaultWindow = useMemo(
    () => ({
      startDate:
        earliestDate && earliestDate < recentWindow.startDate
          ? earliestDate
          : recentWindow.startDate,
      endDate: recentWindow.endDate,
    }),
    [earliestDate, recentWindow],
  );
  const initialState = useMemo<OverviewHistoryState>(
    () => ({
      range: defaultWindow,
      measurements: box.measurements,
      locations: box.locations ?? [],
      movements: box.movements ?? [],
      temperatures: scopeOverviewTemperatures(box),
      complete: box.history_complete === true,
      loading: false,
      failedRange: null,
    }),
    [box, defaultWindow],
  );
  const [history, setHistory] = useState(initialState);
  const controller = useRef<ReturnType<typeof createOverviewHistory> | null>(
    null,
  );
  useEffect(() => {
    setHistory(initialState);
    const current = createOverviewHistory(
      initialState,
      box.history_start_date,
      () => loadHistory(box.id),
      setHistory,
    );
    controller.current = current;
    // The default range is the full history: load it at once if the payload was partial.
    void current.select(initialState.range);
    return () => {
      current.dispose();
      controller.current = null;
    };
  }, [box, initialState, loadHistory]);
  const orderedMeasurements = useMemo(
    () =>
      history.measurements
        .filter((point) => point.duplicate_of == null)
        .sort((left, right) => left.date.localeCompare(right.date)),
    [history.measurements],
  );
  const extentEnd = defaultWindow.endDate;
  const extentStart = defaultWindow.startDate;
  const { startDate, endDate } = history.range;
  const temperatureActivation = useTemperatureChartActivation(box.id);
  const temperatureBoxId = temperatureActivation.active ? box.id : undefined;
  const temperatureHistory = useTemperatureHistory(
    temperatureBoxId,
    startDate,
    endDate,
    box,
    temperatureLoaders.daily,
  );
  const historicalTemperatures = useHistoricalTemperatures(
    temperatureBoxId,
    startDate,
    endDate,
    box,
    temperatureLoaders.historical,
  );
  const setpointTemperatures = useTemperatureSetpoints(
    temperatureBoxId,
    box,
    temperatureLoaders.setpoints,
  );
  const dailyTemperatures = useMemo(() => {
    const points = new Map<
      string,
      | (typeof history.temperatures)[number]
      | (typeof temperatureHistory.points)[number]
    >();
    for (const point of history.temperatures)
      points.set(`${point.date}:${point.zone_id ?? ''}`, point);
    for (const point of temperatureHistory.points)
      points.set(`${point.date}:${point.zone_id}`, point);
    return Array.from(points.values());
  }, [history.temperatures, temperatureHistory.points]);
  const chartTemperatures = useMemo(
    () => [
      ...dailyTemperatures,
      ...weeklyTrendTemperatures(historicalTemperatures.points),
      ...setpointTrendTemperatures(setpointTemperatures.points),
    ],
    [
      dailyTemperatures,
      historicalTemperatures.points,
      setpointTemperatures.points,
    ],
  );

  const events = useMemo(
    () =>
      applyHistoricalTransitions(
        [
          ...projectRecordedMovements(history.movements, t),
          // Same projection as the box page, so deactivations look identical.
          ...projectBoxHistory(box.lifecycle_events ?? [], [], [], t).events,
        ],
        box.historical_transitions ?? [],
        t,
      ),
    [history.movements, box.lifecycle_events, box.historical_transitions, t],
  );
  const locations = history.locations.map((location) => ({
    id: location.id,
    zoneId: location.thermal_zone.id,
    name: location.thermal_zone.name,
    startsAt: location.starts_at,
    endsAt: location.ends_at,
    endDateUnknown: location.end_date_unknown,
  }));

  return (
    <div ref={temperatureActivation.ref} className="overview-mini-chart">
      <ChartWindowControls
        compact
        notifyUnchanged
        endDate={endDate}
        extentEnd={extentEnd}
        extentStart={extentStart}
        language={language}
        onChange={(nextStart, nextEnd) => {
          void controller.current?.select({
            startDate: nextStart,
            endDate: nextEnd,
          });
        }}
        startDate={startDate}
      />
      {history.loading ? (
        <p className="sr-only" role="status">
          {t('overviewHistoryLoading')}
        </p>
      ) : null}
      {history.failedRange ? (
        <div role="alert">
          <p>{t('overviewHistoryFailed')}</p>
          <button
            type="button"
            className="secondary-button compact-button"
            onClick={() => {
              if (history.failedRange)
                void controller.current?.select(history.failedRange);
            }}
          >
            {t('overviewHistoryRetry')}
          </button>
        </div>
      ) : null}
      <BiologicalTrendChart
        compact
        startDate={startDate}
        endDate={endDate}
        measurements={orderedMeasurements.map((point) => ({
          id: point.date,
          date: point.date,
          polypCount: point.polyp_count,
          ephyraeCount: point.ephyrae_count,
          salinity: point.salinity_psu,
          periodTemperature: point.period_temperature,
          environmentLocations:
            point.environment_locations === undefined &&
            point.environment_source_box != null
              ? []
              : (point.environment_locations?.map((location) => ({
                  id: location.id,
                  name: location.thermal_zone.name,
                  startsAt: location.starts_at,
                  endsAt: location.ends_at,
                  endDateUnknown: location.end_date_unknown,
                })) ?? null),
        }))}
        locations={locations}
        events={events}
        temperatures={chartTemperatures}
        temperatureStatus={
          <>
            <TemperatureHistoryStatus
              {...temperatureHistory}
              language={language}
            />
            <HistoricalTemperatureStatus
              {...historicalTemperatures}
              language={language}
            />
          </>
        }
        selectionScope={box.id}
        labels={{
          chartTitle: t('overviewChartTitle'),
          empty: t(
            !earliestDate && !orderedMeasurements.length
              ? 'overviewNoHistoryEver'
              : 'overviewNoHistory',
          ),
          ephyrae: t('ephyraeCountLabel'),
          location: language === 'fr' ? 'Emplacement' : 'Location',
          missingReading: t('chartMissingReading'),
          locationChange: t('locationPeriodChange'),
          locationChangeNote: t('locationPeriodChangeNote'),
          movement: t('movementEvent'),
          movements: t('movementLegend'),
          movementAtBoundaryNote: t('movementAtPeriodBoundaryNote'),
          polyps: t('polypCountLabel'),
          salinity: 'PSU',
          temperature: t('temperature'),
          dailyTemperature: t('temperature'),
          temperatureLocale: language,
          temperatureSincePreviousRecord: t('temperatureSincePreviousRecord'),
          temperatureMultipleSources: t('temperatureMultipleSources'),
          temperatureCombinedSources: t('temperatureCombinedSources'),
          temperatureHistoricalSource: t('temperatureHistoricalSource'),
          historicalTemperature: t('temperature'),
          historicalWeek: t('historicalTemperatureWeek'),
          historicalPeriod: t('historicalTemperaturePeriod'),
          sourceLocation: t('recordedOriginalLocation'),
          temperatureOutsideScale: t('temperatureOutsideScale'),
        }}
      />
    </div>
  );
}
