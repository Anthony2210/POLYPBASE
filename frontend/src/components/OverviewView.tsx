import { CalendarDays, Printer } from 'lucide-react';
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { getLanguageLocale, type Language, type Translator } from '../i18n';

import type {
  BoxDetail,
  OverviewBox,
  OverviewChartBatchBox,
  OverviewChartBatchResponse,
  OverviewResponse,
  OverviewTemperaturePoint,
} from '../types';
import {
  createOverviewHistory,
  overviewDefaultRange,
  scopeOverviewBatchTemperatures,
  scopeOverviewTemperatures,
  type OverviewHistoryState,
  type OverviewRange,
} from '../utils/overviewHistory';
import {
  applyHistoricalTransitions,
  projectBoxHistory,
  projectRecordedMovements,
} from '../utils/boxHistory';
import BiologicalTrendChart from './BiologicalTrendChart';
import ChartWindowControls from './ChartWindowControls';
import PageLoader, { InlineChartLoader } from './PageLoader';

import { weeklyTrendTemperatures } from '../utils/historicalTemperature';
import { setpointTrendTemperatures } from '../utils/setpointTemperature';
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
import type { OverviewPlanningWrites } from '../utils/overviewPlanningWrites';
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
const OVERVIEW_KNOWN_ZONE_LIMIT = 256;

type OverviewChartData = OverviewChartBatchBox & {
  temperatures: OverviewTemperaturePoint[];
  history_complete: boolean;
};

type OverviewEntry = {
  box: OverviewBox;
  latestDate: string;
  zoneName: string;
  searchText: string;
};

export default function OverviewView({
  loadHistory,
  loadChartBatch,
  overview,
  isLoading,
  language,
  onSelectBox,
  onOpenZone,
  onQuickSavePlanning,
  planningWrites = {},
  institutionName = '',
  onOpenSpecies,
  defaultGrouping = 'weekday',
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
  planningWrites?: OverviewPlanningWrites;
  institutionName?: string;
  onOpenSpecies: (speciesId: number) => void;
  defaultGrouping?: OverviewGrouping;
  t: Translator;
}) {
  const [speciesFilter, setSpeciesFilter] = useState('');
  const [manualGrouping, setManualGrouping] = useState<OverviewGrouping | null>(
    null,
  );
  const grouping = manualGrouping ?? defaultGrouping;
  const [sortOrder, setSortOrder] = useState<OverviewSortOrder>('oldest');
  const [focusFilter, setFocusFilter] = useState<OverviewFocusFilter>('all');
  const [query, setQuery] = useState('');
  const [isEditingPlanning, setIsEditingPlanning] = useState(false);
  const [visibleCount, setVisibleCount] = useState(12);
  const [chartDataById, setChartDataById] = useState<
    Record<number, OverviewChartData>
  >({});
  const [chartErrors, setChartErrors] = useState<Record<number, boolean>>({});
  const cardElements = useRef(new Map<number, HTMLElement>());
  const chartDataRef = useRef(chartDataById);
  const temperaturesByZoneRef = useRef<
    OverviewChartBatchResponse['temperatures_by_zone']
  >({});

  const schedulerRef = useRef<{
    controller: AbortController;
    retryQueue: number[][];
    priorityQueue: number[][];
    backgroundQueue: number[][];
    active: boolean;
    pump: () => void;
  } | null>(null);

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
      grouping !== defaultGrouping ||
      normalizedQuery ||
      sortOrder !== 'oldest',
  );
  const resetOverview = () => {
    setFocusFilter('all');
    setSpeciesFilter('');
    setManualGrouping(null);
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
      active: false,
      pump: () => {},
    };
    schedulerRef.current = scheduler;
    scheduler.pump = () => {
      if (
        controller.signal.aborted ||
        schedulerRef.current !== scheduler ||
        scheduler.active
      )
        return;
      const ids =
        scheduler.retryQueue.shift() ??
        scheduler.priorityQueue.shift() ??
        scheduler.backgroundQueue.shift();
      if (!ids) return;
      // Planning knows only the current zones; any unresolved batch can add historical zones.
      // Beyond 256 zones on a page, omitted IDs may be recomputed, not lost.
      const knownZoneIds = Object.keys(temperaturesByZoneRef.current)
        .slice(-OVERVIEW_KNOWN_ZONE_LIMIT)
        .map(Number);
      scheduler.active = true;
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
          const seriesByZone = {
            ...temperaturesByZoneRef.current,
            ...batch.temperatures_by_zone,
          };
          const requested = new Set(ids);
          const nextChartData = { ...chartDataRef.current };
          for (const box of batch.results) {
            if (
              !requested.has(box.id) ||
              !Array.isArray(box.temperature_periods) ||
              !Array.isArray(box.historical_temperatures) ||
              !Array.isArray(box.temperature_setpoints)
            )
              continue;
            const temperatures = scopeOverviewBatchTemperatures(
              box.temperature_periods,
              seriesByZone,
            );
            if (temperatures === null) continue;
            nextChartData[box.id] = {
              ...box,
              temperatures,
              history_complete: batch.complete_history,
            };
          }
          temperaturesByZoneRef.current = seriesByZone;
          chartDataRef.current = nextChartData;
          setChartDataById(nextChartData);
          setChartErrors((current) => {
            const next = { ...current };
            ids.forEach((id) => {
              if (nextChartData[id]) delete next[id];
              else next[id] = true;
            });
            return next;
          });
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
          scheduler.active = false;
          scheduler.pump();
        });
    };
    scheduler.pump();
    return () => {
      controller.abort();
      if (schedulerRef.current === scheduler) schedulerRef.current = null;
    };
  }, [
    chartQueueKey,
    chartOrderKey,
    initialVisibleCharts,
    loadChartBatch,
    overview,
  ]);

  function registerChartRetry(boxId: number) {
    const scheduler = schedulerRef.current;
    if (!scheduler || scheduler.controller.signal.aborted) return;
    setChartErrors((current) => ({ ...current, [boxId]: false }));
    scheduler.retryQueue.push([boxId]);
    scheduler.pump();
  }

  if (!overview) {
    return isLoading ? (
      <PageLoader variant="overview" label={t('overview')} />
    ) : null;
  }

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
  function renderChart(box: OverviewBox) {
    const chartData = chartDataById[box.id];
    return (
      <MemoizedOverviewMiniChart
        box={box}
        chartData={chartData}
        chartPending={Boolean(loadChartBatch) && !chartData}
        onRetryChart={
          chartErrors[box.id] ? () => registerChartRetry(box.id) : undefined
        }
        loadHistory={loadHistory}
        language={language}
        t={t}
      />
    );
  }

  const actions = onQuickSavePlanning ? (
    <div className="overview-page-actions">
      <button
        type="button"
        className="icon-button overview-print-action"
        aria-label={t('print')}
        title={t('print')}
        onClick={() => window.print()}
      >
        <Printer aria-hidden="true" />
      </button>
      <button
        type="button"
        className="overview-edit-action button-icon-label"
        aria-pressed={isEditingPlanning}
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
            planningWrites={planningWrites}
            defaultGrouping={defaultGrouping}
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
                onChange={setManualGrouping}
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

                          {renderChart(entry.box)}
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
  chartData,
  chartPending = false,
  onRetryChart,
  loadHistory,
  language,
  t,
}: {
  box: OverviewBox;
  chartData?: OverviewChartData;
  chartPending?: boolean;
  onRetryChart?: () => void;
  loadHistory: (boxId: number) => Promise<BoxDetail>;
  language: Language;
  t: Translator;
}) {
  const recentWindow = useMemo(
    () => overviewDefaultRange(new Date(`${box.history_end_date}T00:00:00`)),
    [box.history_end_date],
  );
  const earliestDate = chartData
    ? chartData.earliest_biological_measurement_on
    : box.earliest_biological_measurement_on;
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
  const [pendingRange, setPendingRange] = useState<OverviewRange | null>(null);
  const requestedRange = pendingRange ?? defaultWindow;
  const complete = chartData?.history_complete ?? box.history_complete === true;
  const initialState = useMemo<OverviewHistoryState>(
    () => ({
      range:
        chartPending ||
        complete ||
        requestedRange.startDate >= box.history_start_date
          ? requestedRange
          : defaultWindow,
      measurements: chartData?.measurements ?? box.measurements,
      locations: chartData?.locations ?? box.locations ?? [],
      movements: chartData?.movements ?? box.movements ?? [],
      temperatures: chartData?.temperatures ?? scopeOverviewTemperatures(box),
      complete,
      loading: false,
      failedRange: null,
    }),
    [box, chartData, chartPending, complete, defaultWindow, requestedRange],
  );
  const [published, setPublished] = useState<{
    source: OverviewHistoryState;
    history: OverviewHistoryState;
  } | null>(null);
  // Render the complete batch immediately, not the controller state from the placeholder.
  const history =
    published?.source === initialState ? published.history : initialState;
  const controller = useRef<ReturnType<typeof createOverviewHistory> | null>(
    null,
  );
  useEffect(() => {
    if (chartPending) return;
    const current = createOverviewHistory(
      initialState,
      box.history_start_date,
      () => loadHistory(box.id),
      (history) => setPublished({ source: initialState, history }),
    );
    controller.current = current;
    if (
      !initialState.complete &&
      requestedRange.startDate < box.history_start_date
    ) {
      void current.select(requestedRange);
    }
    return () => {
      current.dispose();
      controller.current = null;
    };
  }, [box, chartPending, initialState, loadHistory, requestedRange]);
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
  const chartTemperatures = useMemo(
    () =>
      chartData
        ? [
            ...chartData.temperatures,
            ...weeklyTrendTemperatures(chartData.historical_temperatures),
            ...setpointTrendTemperatures(chartData.temperature_setpoints),
          ]
        : history.temperatures,
    [chartData, history.temperatures],
  );
  const lifecycleEvents = chartData?.lifecycle_events ?? box.lifecycle_events;
  const historicalTransitions =
    chartData?.historical_transitions ?? box.historical_transitions;

  const events = useMemo(
    () =>
      applyHistoricalTransitions(
        [
          ...projectRecordedMovements(history.movements, t),
          // Same projection as the box page, so deactivations look identical.
          ...projectBoxHistory(lifecycleEvents ?? [], [], [], t).events,
        ],
        historicalTransitions ?? [],
        t,
      ),
    [history.movements, lifecycleEvents, historicalTransitions, t],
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
    <div className="overview-mini-chart">
      <ChartWindowControls
        compact
        notifyUnchanged
        endDate={endDate}
        extentEnd={extentEnd}
        extentStart={extentStart}
        language={language}
        onChange={(nextStart, nextEnd) => {
          const range = { startDate: nextStart, endDate: nextEnd };
          if (chartPending) {
            setPendingRange((current) =>
              current?.startDate === nextStart && current.endDate === nextEnd
                ? current
                : range,
            );
          } else {
            void controller.current?.select(range);
          }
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
        placeholder={
          chartPending ? (
            onRetryChart ? (
              <div className="overview-chart-error" role="alert">
                <p>{t('overviewChartFailed')}</p>
                <button
                  type="button"
                  className="secondary-button compact-button"
                  onClick={onRetryChart}
                >
                  {t('commonRetry')}
                </button>
              </div>
            ) : (
              <InlineChartLoader label={t('overviewChartLoading')} />
            )
          ) : undefined
        }
        startDate={startDate}
        endDate={endDate}
        measurements={orderedMeasurements.map((point) => ({
          id: point.date,
          date: point.date,
          polypCount: point.polyp_count,
          polypCountEstimated: point.polyp_count_estimated,
          ephyraeCount: point.ephyrae_count,
          ephyraeCountEstimated: point.ephyrae_count_estimated,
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
        selectionScope={box.id}
        labels={{
          chartTitle: t('overviewChartTitle'),
          empty: t(
            !earliestDate && !orderedMeasurements.length
              ? 'overviewNoHistoryEver'
              : 'overviewNoHistory',
          ),
          ephyrae: t('ephyraeCountLabel'),
          estimated: t('measurementEstimation'),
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

const MemoizedOverviewMiniChart = memo(OverviewMiniChart);
