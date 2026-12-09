import { useEffect, useMemo, useRef, useState } from 'react';
import type { Language, Translator } from '../i18n';

import type { BoxDetail, OverviewBox, OverviewResponse } from '../types';
import { memberSpeciesPath } from '../utils/memberSpecies';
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
import PageLoader from './PageLoader';
import PolypbaseIcon from './PolypbaseIcon';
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
import {
  groupOverviewEntries,
  matchesOverviewFocus,
  overviewStatusLabel,
  type OverviewFocusFilter,
  type OverviewGrouping,
} from './overviewPlanning';

type OverviewTemperatureLoaders = {
  daily: typeof loadTemperatureHistory;
  historical: typeof loadHistoricalTemperatures;
  setpoints: typeof loadTemperatureSetpoints;
};

type OverviewSortOrder = 'oldest' | 'newest';
type ZoneKey = number | 'no-location';
type OverviewEntry = {
  box: OverviewBox;
  latestDate: string;
  zoneKey: ZoneKey;
  zoneName: string;
  searchText: string;
};

type OverviewZoneSummary = {
  zoneKey: ZoneKey;
  zoneName: string;
  total: number;
  done: number;
  toRecord: number;
};

export default function OverviewView({
  loadHistory,
  overview,
  isLoading,
  language,
  onSelectBox,
  onOpenZone,
  onOpenSpecies,
  t,
}: {
  loadHistory: (boxId: number) => Promise<BoxDetail>;
  overview: OverviewResponse | null;
  isLoading: boolean;
  language: Language;
  onSelectBox: (id: number) => void;
  onOpenZone: (zoneId: number) => void;
  onOpenSpecies: (speciesId: number) => void;
  t: Translator;
}) {
  const [speciesFilter, setSpeciesFilter] = useState('');
  const [zoneFilter, setZoneFilter] = useState<ZoneKey | null>(null);
  const [grouping, setGrouping] = useState<OverviewGrouping>('weekday');
  const [sortOrder, setSortOrder] = useState<OverviewSortOrder>('oldest');
  const [focusFilter, setFocusFilter] = useState<OverviewFocusFilter>('all');
  const [query, setQuery] = useState('');
  const [visibleCount, setVisibleCount] = useState(12);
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
          latestDate: box.measurements[box.measurements.length - 1]?.date ?? '',
          zoneKey: box.thermal_zone?.id ?? 'no-location',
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
          if (zoneFilter != null && entry.zoneKey !== zoneFilter) return false;
          return !normalizedQuery || entry.searchText.includes(normalizedQuery);
        })
        .sort((first, second) => sortOverviewEntries(first, second, sortOrder)),
    [
      focusFilter,
      normalizedQuery,
      sortOrder,
      speciesFilter,
      trackedEntries,
      zoneFilter,
    ],
  );
  const groups = useMemo(
    () => groupOverviewEntries(filteredEntries, grouping, t),
    [filteredEntries, grouping, t],
  );
  const shownCount = Math.min(visibleCount, filteredEntries.length);
  let remaining = shownCount;
  const visibleGroups = groups.flatMap((group) => {
    if (!remaining) return [];
    const entries = group.entries.slice(0, remaining);
    remaining -= entries.length;
    return [{ ...group, entries }];
  });
  const zoneSummaries = useMemo(
    () => buildOverviewZoneSummaries(trackedEntries),
    [trackedEntries],
  );
  const toggleFocusFilter = (
    targetFilter: Exclude<OverviewFocusFilter, 'all'>,
  ) => {
    setFocusFilter((currentFilter) =>
      currentFilter === targetFilter ? 'all' : targetFilter,
    );
  };
  const toggleZoneFilter = (targetZone: ZoneKey) => {
    setZoneFilter((current) => (current === targetZone ? null : targetZone));
  };
  const hasCustomizedOverview = Boolean(
    focusFilter !== 'all' ||
      speciesFilter ||
      zoneFilter != null ||
      grouping !== 'weekday' ||
      normalizedQuery ||
      sortOrder !== 'oldest',
  );
  const resetOverview = () => {
    setFocusFilter('all');
    setSpeciesFilter('');
    setZoneFilter(null);
    setGrouping('weekday');
    setQuery('');
    setSortOrder('oldest');
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: Restart pagination when a filter changes.
  useEffect(() => {
    setVisibleCount(12);
  }, [
    focusFilter,
    grouping,
    normalizedQuery,
    sortOrder,
    speciesFilter,
    zoneFilter,
  ]);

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

  return (
    <section className="overview-page">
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
              className={focusFilter === filter ? `${color} is-active` : color}
              onClick={() => toggleFocusFilter(filter)}
            >
              <span>{label}</span>
              <strong>{counters[filter]}</strong>
            </button>
          ))}
        </div>
      </header>

      {zoneSummaries.length ? (
        <section
          className="overview-zone-progress"
          aria-label={t('overviewByZone')}
        >
          <header>
            <h2>{t('overviewByZone')}</h2>
          </header>
          <div
            className="overview-zone-progress-list"
            data-layout={
              zoneSummaries.length > 5 ? 'many' : zoneSummaries.length
            }
          >
            {zoneSummaries.map((summary) => {
              const isZoneActive = zoneFilter === summary.zoneKey;

              return (
                <button
                  type="button"
                  key={summary.zoneKey}
                  aria-pressed={isZoneActive}
                  className={`overview-zone-progress-card ${summary.toRecord ? 'is-to-record' : ''} ${isZoneActive ? 'is-active' : ''}`}
                  onClick={() => toggleZoneFilter(summary.zoneKey)}
                >
                  <span className="overview-zone-progress-copy">
                    <strong>{summary.zoneName}</strong>
                    {summary.toRecord > 0 ? (
                      <small>
                        {summary.toRecord} {t('overviewZoneRemaining')}
                      </small>
                    ) : summary.done === summary.total ? (
                      <small>{t('overviewZoneUpToDate')}</small>
                    ) : null}
                  </span>
                  <em className="overview-zone-progress-count">
                    <strong>{summary.done}</strong>
                    <span>/{summary.total}</span>
                  </em>
                </button>
              );
            })}
          </div>
        </section>
      ) : null}

      <section
        className="overview-filters overview-filters-priority"
        aria-label={t('overviewFilters')}
      >
        <header className="overview-filters-header">
          <div>
            <strong>{t('overviewRefineList')}</strong>
            <span>
              <b>{shownCount}</b>/{filteredEntries.length}{' '}
              {t('overviewShowing')}
            </span>
          </div>
          {hasCustomizedOverview ? (
            <button type="button" onClick={resetOverview}>
              <span className="button-icon-label">
                <PolypbaseIcon name="reset-filter" size={15} />
                {t('overviewResetFilters')}
              </span>
            </button>
          ) : null}
        </header>
        <div className="overview-filter-fields">
          <label>
            <span>{t('commonBoxSearch')}</span>
            <input
              type="search"
              placeholder={t('overviewSearchPlaceholder')}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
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
          <label>
            <span>{t('overviewGroupBy')}</span>
            <select
              value={grouping}
              onChange={(event) =>
                setGrouping(event.target.value as OverviewGrouping)
              }
            >
              <option value="weekday">{t('overviewByWeekday')}</option>
              <option value="location">{t('overviewByZone')}</option>
              <option value="species">{t('overviewBySpecies')}</option>
              <option value="none">{t('overviewNoGrouping')}</option>
            </select>
          </label>
          <div className="overview-sort-control">
            <span>{t('overviewSort')}</span>
            <div className="overview-sort-buttons">
              <button
                type="button"
                className={sortOrder === 'oldest' ? 'is-active' : ''}
                onClick={() => setSortOrder('oldest')}
              >
                {t('overviewSortOldest')}
              </button>
              <button
                type="button"
                className={sortOrder === 'newest' ? 'is-active' : ''}
                onClick={() => setSortOrder('newest')}
              >
                {t('overviewSortNewest')}
              </button>
            </div>
          </div>
        </div>
      </section>

      {trackedEntries.length > 0 && filteredEntries.length > 0 ? (
        <div className="overview-list">
          {visibleGroups.map(({ id, heading, entries }) => (
            <div className="overview-box-list" key={id}>
              {heading != null && (
                <h2 className="overview-group-heading">{heading}</h2>
              )}
              {entries.map((entry) => (
                <article
                  className={`overview-box-summary overview-box-summary-priority ${overviewCardTone(entry.box)}`}
                  key={entry.box.id}
                >
                  <header>
                    <div className="overview-weekly-status">
                      <strong>{overviewStatusLabel(entry.box, t)}</strong>
                      {entry.box.missed_weeks.length > 0 && (
                        <small>
                          {t('overviewMissedWeeks').replace(
                            '{weeks}',
                            entry.box.missed_weeks.join(', '),
                          )}
                        </small>
                      )}
                    </div>
                    <div className="overview-box-identity">
                      <button
                        type="button"
                        className="overview-box-code"
                        onClick={() => onSelectBox(entry.box.id)}
                      >
                        <strong>{entry.box.global_code}</strong>
                      </button>
                      {entry.box.species_id != null ? (
                        // Same shared class as the box links in Administration > Inventaire.
                        <a
                          className="box-tracking-preview-link"
                          href={memberSpeciesPath(entry.box.species_id)}
                          onClick={(event) => {
                            if (
                              event.button !== 0 ||
                              event.ctrlKey ||
                              event.metaKey ||
                              event.shiftKey ||
                              event.altKey
                            )
                              return;
                            event.preventDefault();
                            onOpenSpecies(entry.box.species_id as number);
                          }}
                        >
                          {entry.box.species_name}
                        </a>
                      ) : (
                        <span>{entry.box.species_name}</span>
                      )}
                    </div>
                    <div className="overview-zone-context">
                      {entry.box.thermal_zone ? (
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

                  <OverviewMiniChart
                    box={entry.box}
                    loadHistory={loadHistory}
                    temperatureLoaders={temperatureLoaders}
                    language={language}
                    t={t}
                  />
                </article>
              ))}
            </div>
          ))}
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
    </section>
  );
}

function overviewCardTone(box: OverviewBox) {
  if (box.weekly_status === 'missed') return 'is-missed';
  if (box.weekly_status === 'due_today') return 'is-to-record';
  return box.recorded_current_week ? 'is-done' : 'is-neutral';
}

function buildOverviewZoneSummaries(entries: OverviewEntry[]) {
  const summaries = new Map<ZoneKey, OverviewZoneSummary>();

  entries.forEach(({ box, zoneKey, zoneName }) => {
    const summary = summaries.get(zoneKey) ?? {
      zoneKey,
      zoneName,
      total: 0,
      done: 0,
      toRecord: 0,
    };
    summary.total += 1;
    if (box.recorded_current_week) summary.done += 1;
    if (box.weekly_status === 'due_today') summary.toRecord += 1;
    summaries.set(zoneKey, summary);
  });

  return Array.from(summaries.values()).sort(
    (first, second) =>
      getOverviewZoneTemperature(first.zoneName) -
        getOverviewZoneTemperature(second.zoneName) ||
      first.zoneName.localeCompare(second.zoneName),
  );
}

function getOverviewZoneTemperature(zoneName: string) {
  const temperatureMatch = zoneName.match(/-?\d+(?:[.,]\d+)?/);
  if (!temperatureMatch) return Number.POSITIVE_INFINITY;

  const temperature = Number.parseFloat(temperatureMatch[0].replace(',', '.'));
  return Number.isFinite(temperature) ? temperature : Number.POSITIVE_INFINITY;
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
  const chartTemperatures = useMemo(
    () => [
      ...temperatureHistory.points,
      ...weeklyTrendTemperatures(historicalTemperatures.points),
      ...setpointTrendTemperatures(setpointTemperatures.points),
    ],
    [
      temperatureHistory.points,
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
