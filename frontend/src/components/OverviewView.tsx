import { CalendarDays, Printer } from 'lucide-react';
import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { getLanguageLocale, type Language, type Translator } from '../i18n';

import type {
  BoxDetail,
  OverviewBox,
  OverviewChartBatchResponse,
  OverviewResponse,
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
import GroupHeading, { GroupHeadingCount } from './GroupHeading';
import PageLoader, { InlineChartLoader } from './PageLoader';

import { weeklyTrendTemperatures } from '../utils/historicalTemperature';
import {
  OverviewMemory,
  type OverviewChartData,
} from '../utils/overviewMemory';
import { overviewChartLabels } from '../utils/overviewChartLabels';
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
import styles from './OverviewView.module.css';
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
  memory: providedMemory,
  active = true,
  cycle = 1,
  planningStatus = 'fresh',
  refreshPlanning,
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
  memory?: OverviewMemory;
  active?: boolean;
  cycle?: number;
  planningStatus?: 'checking' | 'fresh' | 'failed';
  refreshPlanning?: () => void;
  t: Translator;
}) {
  const [localMemory] = useState(() => new OverviewMemory());
  const memory = providedMemory ?? localMemory;
  const [speciesFilter, setSpeciesFilter] = useState(memory.view.species);
  const [manualGrouping, setManualGrouping] = useState(memory.view.grouping);
  const grouping = manualGrouping ?? defaultGrouping;
  const [sortOrder, setSortOrder] = useState(memory.view.sort);
  const [focusFilter, setFocusFilter] = useState(memory.view.focus);
  const [query, setQuery] = useState(memory.view.query);
  const [isEditingPlanning, setIsEditingPlanning] = useState(
    memory.view.editing,
  );
  const [visibleCount, setVisibleCount] = useState(memory.view.shown);
  const [, publishCharts] = useState(0);
  const chartErrors = useRef(new Set<number>());
  const drawn = useRef(new Set(memory.near));
  const cardElements = useRef(new Map<number, HTMLElement>());
  const zoneSeries = useRef<{
    cycle: number;
    values: OverviewChartBatchResponse['temperatures_by_zone'];
  }>({ cycle, values: {} });
  const retryChart = useRef<(id: number) => void>(() => {});
  const [printRequested, setPrintRequested] = useState(false);
  const ready = overview != null;

  useLayoutEffect(() => {
    Object.assign(memory.view, {
      species: speciesFilter,
      grouping: manualGrouping,
      sort: sortOrder,
      focus: focusFilter,
      query,
      editing: isEditingPlanning,
      shown: visibleCount,
    });
  }, [
    focusFilter,
    isEditingPlanning,
    manualGrouping,
    memory,
    query,
    sortOrder,
    speciesFilter,
    visibleCount,
  ]);

  useLayoutEffect(() => {
    if (!active || !ready || !providedMemory) return;
    if (memory.view.scroll) window.scrollTo(0, memory.view.scroll);
    const remember = () => {
      memory.view.scroll = window.scrollY;
    };
    window.addEventListener('scroll', remember, { passive: true });
    return () => window.removeEventListener('scroll', remember);
  }, [active, memory, providedMemory, ready]);

  useEffect(() => {
    if (!printRequested || (active && planningStatus === 'checking')) return;
    setPrintRequested(false);
    if (active && planningStatus === 'fresh') window.print();
  }, [active, planningStatus, printRequested]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Restore the viewport anchor only after publishing a new planning snapshot.
  useLayoutEffect(() => {
    const anchor = memory.anchor;
    if (!anchor) return;
    memory.anchor = null;
    const card = cardElements.current.get(Number(anchor.id));
    if (!card || window.scrollY === 0) return;
    const difference = card.getBoundingClientRect().top - anchor.top;
    if (Math.abs(difference) >= 1) window.scrollBy(0, difference);
  }, [memory, overview]);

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
  const filterKey = JSON.stringify([
    focusFilter,
    grouping,
    normalizedQuery,
    sortOrder,
    speciesFilter,
  ]);
  const previousFilter = useRef(filterKey);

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

  useEffect(() => {
    if (filterKey !== previousFilter.current) {
      previousFilter.current = filterKey;
      setVisibleCount(12);
    }
  }, [filterKey]);

  const start = overview?.history_start_date;
  const end = overview?.history_end_date;
  // biome-ignore lint/correctness/useExhaustiveDependencies: Observe the committed cards again when filtering, sorting, editing or expanding changes them.
  useEffect(() => {
    chartErrors.current.clear();
    if (!active || !loadChartBatch || !start || !end || isEditingPlanning)
      return;
    const controller = new AbortController();
    const { signal } = controller;
    const errors = chartErrors.current;
    const near = new Set<number>();
    if (zoneSeries.current.cycle !== cycle)
      zoneSeries.current = { cycle, values: {} };
    const temperatures = zoneSeries.current;
    let frame: number | undefined;
    let busy = false;
    const publish = () => publishCharts((value) => value + 1);
    const pump = () => {
      if (busy || signal.aborted || planningStatus !== 'fresh') return;
      const ids = [...near]
        .filter(
          (id) => !errors.has(id) && memory.charts.get(id)?.cycle !== cycle,
        )
        .slice(0, OVERVIEW_CHART_BATCH_SIZE);
      if (!ids.length) return;
      busy = true;
      const known = Object.keys(temperatures.values).map(Number);
      void loadChartBatch(ids, signal, known, end)
        .then((batch) => {
          if (signal.aborted) return;
          if (
            batch.history_start_date !== start ||
            batch.history_end_date !== end
          )
            throw new Error(
              'Overview chart batch history bounds differ from planning.',
            );
          const series = {
            ...temperatures.values,
            ...batch.temperatures_by_zone,
          };
          const requested = new Set(ids);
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
              series,
            );
            if (temperatures === null) continue;
            memory.put(
              {
                ...box,
                temperatures,
                history_complete: batch.complete_history,
              },
              cycle,
              near,
            );
          }
          temperatures.values = Object.fromEntries(
            Object.entries(series).slice(-OVERVIEW_KNOWN_ZONE_LIMIT),
          );
          for (const id of ids) {
            if (near.has(id) && memory.charts.get(id)?.cycle !== cycle)
              errors.add(id);
          }
          publish();
        })
        .catch(() => {
          if (signal.aborted) return;
          for (const id of ids) if (near.has(id)) errors.add(id);
          publish();
        })
        .finally(() => {
          busy = false;
          pump();
        });
    };
    const schedule = () => {
      if (frame == null)
        frame = requestAnimationFrame(() => {
          frame = undefined;
          pump();
        });
    };
    retryChart.current = (id) => {
      errors.delete(id);
      near.add(id);
      publish();
      schedule();
    };
    const observer =
      typeof IntersectionObserver === 'undefined'
        ? null
        : new IntersectionObserver(
            (entries) => {
              if (signal.aborted) return;
              for (const entry of entries) {
                const target = entry.target as HTMLElement;
                const id = Number(target.dataset.overviewBoxId);
                if (entry.isIntersecting) near.add(id);
                else {
                  near.delete(id);
                  if (drawn.current.has(id)) {
                    const height = target
                      .querySelector('[data-overview-chart]')
                      ?.getBoundingClientRect().height;
                    if (height) memory.rememberHeight(id, height);
                  }
                }
              }
              const changed =
                drawn.current.size !== near.size ||
                [...near].some((id) => !drawn.current.has(id));
              drawn.current = new Set(near);
              memory.near = drawn.current;
              memory.trim(near);
              if (changed) publish();
              schedule();
            },
            { rootMargin: '400px 0px' },
          );
    for (const [id, element] of cardElements.current) {
      if (observer) observer.observe(element);
      else near.add(id);
    }
    if (!observer) {
      memory.near = new Set(near);
      for (const id of near) drawn.current.add(id);
      schedule();
    }
    return () => {
      controller.abort();
      observer?.disconnect();
      if (frame != null) cancelAnimationFrame(frame);
      memory.trim(new Set());
      retryChart.current = () => {};
    };
  }, [
    active,
    cycle,
    end,
    filterKey,
    isEditingPlanning,
    loadChartBatch,
    memory,
    overviewBoxes,
    planningStatus,
    shownCount,
    start,
  ]);

  if (!overview) {
    if (planningStatus === 'failed')
      return (
        <div role="alert">
          <p>{t('overviewRefreshFailed')}</p>
          <button
            type="button"
            className="secondary-button"
            onClick={refreshPlanning}
          >
            {t('commonRetry')}
          </button>
        </div>
      );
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
    if (loadChartBatch && shownCount > 24 && !drawn.current.has(box.id)) {
      return (
        <div
          className={styles.chartSpacer}
          style={{
            blockSize: memory.chartHeights.get(box.id) ?? memory.chartHeight,
          }}
          aria-hidden="true"
        />
      );
    }
    const entry = drawn.current.has(box.id)
      ? memory.charts.get(box.id)
      : undefined;
    const chartData = entry?.data;
    const stale = Boolean(
      entry && (entry.cycle !== cycle || planningStatus !== 'fresh'),
    );
    const failed =
      chartErrors.current.has(box.id) && planningStatus === 'fresh';
    const pending = Boolean(loadChartBatch) && !chartData;
    return (
      <div
        className={styles.chartWrapper}
        data-overview-chart={stale ? 'stale' : pending ? 'pending' : 'fresh'}
      >
        {stale && (
          <div className={styles.freshness}>
            <span>
              {t(failed ? 'overviewRefreshFailed' : 'overviewRefreshPending')}
            </span>
            {failed && (
              <button
                type="button"
                className="secondary-button compact-button"
                onClick={() => retryChart.current(box.id)}
              >
                {t('commonRetry')}
              </button>
            )}
          </div>
        )}
        <MemoizedOverviewMiniChart
          box={box}
          chartData={chartData}
          chartPending={pending}
          onRetryChart={
            pending && failed ? () => retryChart.current(box.id) : undefined
          }
          loadHistory={loadHistory}
          language={language}
          t={t}
        />
      </div>
    );
  }

  const actions = onQuickSavePlanning ? (
    <div className="overview-page-actions">
      <button
        type="button"
        className="icon-button overview-print-action"
        aria-label={t('print')}
        title={t('print')}
        disabled={printRequested || planningStatus === 'checking'}
        onClick={() => {
          if (!refreshPlanning) window.print();
          else {
            setPrintRequested(true);
            refreshPlanning();
          }
        }}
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
  const print =
    active && onQuickSavePlanning && planningStatus === 'fresh' ? (
      <OverviewPlanningPrint
        boxes={overview.results}
        institution={institutionName}
        t={t}
      />
    ) : null;

  return (
    <>
      <section
        className={`overview-page overview-screen ${styles.root}`}
        data-overview-planning={planningStatus}
      >
        <header className="page-heading overview-heading">
          <h1>{t('overview')}</h1>
          {planningStatus !== 'fresh' && (
            <div className={styles.freshness}>
              <span role="status">
                {t(
                  planningStatus === 'failed'
                    ? 'overviewRefreshFailed'
                    : 'overviewRefreshPending',
                )}
              </span>
              {planningStatus === 'failed' && (
                <button
                  type="button"
                  className="secondary-button compact-button"
                  onClick={refreshPlanning}
                >
                  {t('commonRetry')}
                </button>
              )}
            </div>
          )}
          {actions}
        </header>
        {isEditingPlanning && onQuickSavePlanning ? (
          <OverviewPlanningPage
            boxes={overview.results}
            save={onQuickSavePlanning}
            planningWrites={planningWrites}
            memory={memory.editor}
            defaultGrouping={defaultGrouping}
            onOpen={onSelectBox}
            speciesLabel={renderSpecies}
            t={t}
          />
        ) : (
          <>
            <header>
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
                        <GroupHeading>
                          {heading}
                          {(grouping === 'weekday' ||
                            grouping === 'location') && (
                            <GroupHeadingCount title={t('overviewDone')}>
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
                            </GroupHeadingCount>
                          )}
                        </GroupHeading>
                      )}
                      {visibleEntries.map((entry) => (
                        <article
                          className={`overview-box-summary ${overviewCardTone(entry.box)}`}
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
  const selectedRange = useRef<OverviewRange | null>(null);
  const complete = chartData?.history_complete ?? box.history_complete === true;
  const initialState = useMemo<OverviewHistoryState>(
    () => ({
      range:
        chartPending ||
        complete ||
        requestedRange.startDate >= box.history_start_date
          ? ((complete ? selectedRange.current : null) ?? requestedRange)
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
          // Use the box page projection for lifecycle audits.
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
    <div className={styles.miniChart} data-chart-reading-scope>
      <ChartWindowControls
        compact
        notifyUnchanged
        endDate={endDate}
        extentEnd={extentEnd}
        extentStart={extentStart}
        language={language}
        onChange={(nextStart, nextEnd) => {
          const range = { startDate: nextStart, endDate: nextEnd };
          if (complete) selectedRange.current = range;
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
        fitContent
        placeholder={
          chartPending ? (
            onRetryChart ? (
              <div className={styles.chartError} role="alert">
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
        keepReadingOnWindowChange={chartData != null}
        labels={overviewChartLabels(
          t,
          language,
          t(
            !earliestDate && !orderedMeasurements.length
              ? 'overviewNoHistoryEver'
              : 'overviewNoHistory',
          ),
        )}
      />
    </div>
  );
}

const MemoizedOverviewMiniChart = memo(OverviewMiniChart);
