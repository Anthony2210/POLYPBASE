import styles from './BoxTrackingChart.module.css';
import { useMemo, useState } from 'react';

import type {
  BiologicalMeasurement,
  BoxLocation,
  BoxLineage,
  BoxMovement,
  BoxTemperaturePoint,
} from '../types';
import { createTranslator, type Language } from '../i18n';
import {
  buildChartWindow,
  getLatestChartWindowOffset,
  parseChartDate,
  toChartDateString,
} from '../utils/chartWindow';
import BiologicalTrendChart, {
  isChartEventInRange,
  type TrendEvent,
  type TrendLocation,
  type TrendPolypState,
  type TrendSubcultureInfo,
} from './BiologicalTrendChart';
import {
  getBiologicalTimelineLabels,
  prepareBiologicalChartData,
  type BiologicalTimelineEntry,
} from '../utils/biologicalTimeline';
import ChartWindowControls from './ChartWindowControls';
import { useTemperatureHistory } from '../hooks/useTemperatureHistory';
import TemperatureHistoryStatus from './TemperatureHistoryStatus';
import HistoricalTemperatureStatus from './HistoricalTemperatureStatus';
import { useHistoricalTemperatures } from '../hooks/useHistoricalTemperatures';
import { weeklyTrendTemperatures } from '../utils/historicalTemperature';
import { useTemperatureSetpoints } from '../hooks/useTemperatureSetpoints';
import { setpointTrendTemperatures } from '../utils/setpointTemperature';
import { useBoxHistory, type BoxHistoryState } from '../hooks/useBoxHistory';
import { projectBoxHistory } from '../utils/boxHistory';
import BoxHistoryStatus from './BoxHistoryStatus';

export type BoxTrackingChartLabels = {
  chartEmpty: string;
  chartTitle: string;

  historyEnteredBy: string;
  recordObservation: string;
  ephyraeFull: string;
  missingReading: string;
  polyps: string;
  estimated?: string;
  salinityFull: string;
  subcultureEvent?: string;
  allocatedPolyps?: string;
  parentBox?: string;
  childBoxes?: string;
};

type LifecycleEvent = {
  id: string;
  date: string;
  type: 'movement' | 'subculture';
  title: string;
  detail: string;
  instant?: string;
  subcultureEventId?: number;
  subculture?: TrendSubcultureInfo;
};

export default function BoxTrackingChart({
  compact = false,
  boxId,
  history: suppliedHistory,
  initialWindowOffset,
  biologicalTimeline,
  events,
  labels,
  language,
  locations,
  measurements,

  temperatures = [],
  historicalTemperatureRefreshKey,
}: {
  compact?: boolean;
  boxId?: number;
  history?: BoxHistoryState;
  initialWindowOffset?: number;
  biologicalTimeline?: readonly BiologicalTimelineEntry[];
  events: LifecycleEvent[];
  labels: BoxTrackingChartLabels;
  language: Language;
  locations: BoxLocation[];
  measurements: BiologicalMeasurement[];
  temperatures?: BoxTemperaturePoint[];
  historicalTemperatureRefreshKey?: unknown;
}) {
  const loadedHistory = useBoxHistory(
    suppliedHistory ? undefined : boxId,
    historicalTemperatureRefreshKey ?? measurements,
  );
  const history = suppliedHistory ?? loadedHistory;
  const historyProjection = useMemo(
    () =>
      projectBoxHistory(
        history.events,
        locations,
        [
          ...measurements.map((point) => point.measured_on),
          ...(biologicalTimeline ?? []).map((point) => point.effective_date),
        ],
        createTranslator(language),
        history.historicalTransitions,
      ),
    [
      history.events,
      history.historicalTransitions,
      locations,
      measurements,
      biologicalTimeline,
      language,
    ],
  );
  const timelineLabels = useMemo(
    () => getBiologicalTimelineLabels(createTranslator(language)),
    [language],
  );
  const biologicalData = useMemo(
    () =>
      prepareBiologicalChartData(measurements, biologicalTimeline, {
        polyps: labels.polyps,
        subcultureEvent:
          labels.subcultureEvent ?? timelineLabels.subcultureEvent,
        allocatedPolyps:
          labels.allocatedPolyps ?? timelineLabels.allocatedPolyps,
        parentBox: labels.parentBox ?? timelineLabels.parentBox,
        childBoxes: labels.childBoxes ?? timelineLabels.childBoxes,
      }),
    [biologicalTimeline, labels, measurements, timelineLabels],
  );
  const chartEvents = useMemo(() => {
    const timelineEventIds = new Set(
      biologicalData.events.map((event) => event.subcultureEventId),
    );
    const legacyEvents: TrendEvent[] = events
      .filter(
        (event) =>
          event.type === 'subculture' &&
          (event.subcultureEventId == null ||
            !timelineEventIds.has(event.subcultureEventId)),
      )
      .map((event) => ({ ...event, kind: event.type }));
    return [
      ...legacyEvents,
      ...biologicalData.events,
      ...historyProjection.events,
    ];
  }, [biologicalData.events, events, historyProjection]);

  const boxKey = `${boxId ?? ''}:${measurements[0]?.id ?? ''}:${locations[0]?.id ?? ''}:${events[0]?.id ?? ''}:${biologicalData.polypStates[0]?.id ?? ''}`;
  const chartSourceDates = useMemo(
    () =>
      getSharedChartSourceDates(
        measurements,
        locations,
        chartEvents,
        biologicalData.polypStates,
      ),
    [biologicalData.polypStates, chartEvents, locations, measurements],
  );
  const defaultWindowOffset = useMemo(
    () =>
      initialWindowOffset ??
      getLatestChartWindowOffset(
        chartSourceDates,
        [
          ...measurements.map((measurement) => measurement.measured_on),
          ...biologicalData.polypStates.map((point) => point.date),
        ],
        6,
      ),
    [
      biologicalData.polypStates,
      chartSourceDates,
      initialWindowOffset,
      measurements,
    ],
  );
  const defaultWindow = useMemo(
    () => buildChartWindow(chartSourceDates, defaultWindowOffset, 6),
    [chartSourceDates, defaultWindowOffset],
  );
  const latestWindow = useMemo(
    () => buildChartWindow(chartSourceDates, 0, 6),
    [chartSourceDates],
  );
  const earliestDate = useMemo(
    () =>
      chartSourceDates
        .filter((date) => !Number.isNaN(parseChartDate(date).getTime()))
        .map((date) => date.slice(0, 10))
        .sort()[0],
    [chartSourceDates],
  );
  let extentStart = earliestDate ?? defaultWindow.startDate;
  const extentEnd = latestWindow.endDate;
  if (extentStart >= extentEnd) {
    const previousDay = parseChartDate(extentEnd);
    previousDay.setDate(previousDay.getDate() - 1);
    extentStart = toChartDateString(previousDay);
  }
  const [selectedWindow, setSelectedWindow] = useState({
    boxKey,
    startDate: defaultWindow.startDate,
    endDate: defaultWindow.endDate,
  });
  const currentWindow =
    selectedWindow.boxKey === boxKey ? selectedWindow : defaultWindow;
  const endDate =
    currentWindow.endDate <= extentStart
      ? extentEnd
      : // biome-ignore lint/complexity/useMathMinMax: ISO dates sort lexically and cannot be passed to Math.min.
        currentWindow.endDate > extentEnd
        ? extentEnd
        : currentWindow.endDate;
  const startDate =
    currentWindow.startDate < extentStart
      ? extentStart
      : currentWindow.startDate >= endDate
        ? extentStart
        : currentWindow.startDate;
  const temperatureHistory = useTemperatureHistory(
    boxId,
    startDate,
    endDate,
    locations,
  );
  // App publishes a new Box projection after mutations and guarded refreshes, including identity
  // corrections whose counts and dates did not change. Never retain pre-correction evidence.
  const historicalRefreshScope = useMemo(
    () => ({ historicalTemperatureRefreshKey, measurements, locations }),
    [historicalTemperatureRefreshKey, measurements, locations],
  );
  const historicalTemperatures = useHistoricalTemperatures(
    boxId,
    extentStart,
    extentEnd,
    historicalRefreshScope,
  );
  // Week-only observations stay distinct from the current zone readings they are plotted with.
  const weeklyTemperatures = useMemo(
    () => weeklyTrendTemperatures(historicalTemperatures.points),
    [historicalTemperatures.points],
  );
  // The setpoint fill is display-only: the server marks every week
  // `zone_setpoint` so it can never be mistaken for a measurement.
  const setpointTemperatures = useTemperatureSetpoints(
    boxId,
    historicalRefreshScope,
  );
  const setpointWeeks = useMemo(
    () => setpointTrendTemperatures(setpointTemperatures.points),
    [setpointTemperatures.points],
  );
  const chartTemperatures = useMemo(
    () =>
      boxId == null
        ? temperatures
        : [
            ...temperatureHistory.points,
            ...weeklyTemperatures,
            ...setpointWeeks,
          ],
    [
      boxId,
      temperatureHistory.points,
      temperatures,
      weeklyTemperatures,
      setpointWeeks,
    ],
  );
  const preparedData = useMemo(
    () => ({
      ...prepareSharedChartData(
        biologicalData,
        locations,
        chartEvents,
        startDate,
        endDate,
      ),
      locations: historyProjection.locations,
    }),
    [
      biologicalData,
      chartEvents,
      locations,
      historyProjection,
      startDate,
      endDate,
    ],
  );

  return (
    <div
      className={`measurement-chart ${styles.root}`}
      data-chart-reading-scope
    >
      <ChartWindowControls
        compact={compact}
        endDate={endDate}
        extentEnd={extentEnd}
        extentStart={extentStart}
        language={language}
        onChange={(nextStart, nextEnd) =>
          setSelectedWindow({ boxKey, startDate: nextStart, endDate: nextEnd })
        }
        startDate={startDate}
        title={compact ? undefined : labels.chartTitle}
      />

      <BoxHistoryStatus
        history={history}
        language={language}
        showPartial={false}
        showLoading={false}
      />
      <div className="chart-window-viewport">
        <div className="chart-window-content">
          <BiologicalTrendChart
            compact={compact}
            startDate={preparedData.startDate}
            endDate={preparedData.endDate}
            measurements={preparedData.measurements}
            temperatures={chartTemperatures}
            temperatureStatus={
              boxId != null ? (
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
              ) : undefined
            }
            polypStates={preparedData.polypStates}
            locations={preparedData.locations}
            events={preparedData.events}
            loadedEvents={chartEvents}
            selectionScope={boxId}
            labels={{
              chartTitle: labels.chartTitle,
              empty: labels.chartEmpty,
              enteredBy: labels.historyEnteredBy,
              initialObservedBy: createTranslator(language)(
                'historyInitialObservedBy',
              ),
              initialMeasurement: createTranslator(language)(
                'historyInitialMeasurement',
              ),
              estimated: createTranslator(language)('measurementEstimation'),
              historicalUser: createTranslator(language)('historicalUser'),
              ephyrae: labels.ephyraeFull,
              location: language === 'fr' ? 'Emplacement' : 'Location',
              sourceLocation: createTranslator(language)(
                'recordedOriginalLocation',
              ),
              locationChange: createTranslator(language)(
                'locationPeriodChange',
              ),
              locationChangeNote: createTranslator(language)(
                'locationPeriodChangeNote',
              ),
              missingReading: labels.missingReading,
              movement: createTranslator(language)('movementEvent'),
              movements: createTranslator(language)('movementLegend'),
              movementAtBoundaryNote: createTranslator(language)(
                'movementAtPeriodBoundaryNote',
              ),
              observation: labels.recordObservation,
              polyps: labels.polyps,
              salinity: labels.salinityFull,
              temperature: createTranslator(language)('temperature'),
              dailyTemperature: createTranslator(language)('temperature'),
              temperatureLocale: language,
              temperatureSincePreviousRecord: createTranslator(language)(
                'temperatureSincePreviousRecord',
              ),
              temperatureMultipleSources: createTranslator(language)(
                'temperatureMultipleSources',
              ),
              temperatureCombinedSources: createTranslator(language)(
                'temperatureCombinedSources',
              ),
              temperatureHistoricalSource: createTranslator(language)(
                'temperatureHistoricalSource',
              ),
              historicalTemperature: createTranslator(language)('temperature'),
              historicalWeek: createTranslator(language)(
                'historicalTemperatureWeek',
              ),
              historicalPeriod: createTranslator(language)(
                'historicalTemperaturePeriod',
              ),
              temperatureOutsideScale: createTranslator(language)(
                'temperatureOutsideScale',
              ),
              subculture:
                labels.subcultureEvent ?? timelineLabels.subcultureEvent,
              polypsCount: createTranslator(language)(
                'subcultureAvailablePolyps',
              ),
              ephyraeCount: createTranslator(language)('chartEphyraeCount'),
              movementOn: createTranslator(language)('chartMovementOn'),
              subcultureOn: createTranslator(language)('chartSubcultureOn'),
              subcultureRange: createTranslator(language)(
                'chartSubcultureRange',
              ),
              subcultureDaughter: createTranslator(language)(
                'chartSubcultureDaughter',
              ),
              subcultureDaughterUnknown: createTranslator(language)(
                'chartSubcultureDaughterUnknown',
              ),
              subcultureFromParent: createTranslator(language)(
                'auditInlineSubculture',
              ),
              deactivationOn: createTranslator(language)('chartDeactivationOn'),
              reactivationOn: createTranslator(language)('chartReactivationOn'),
              historicalMovement: createTranslator(language)(
                'historyHistoricalMovement',
              ),
              unknownCount: createTranslator(language)('familyCountUnknown'),
            }}
          />
        </div>
      </div>
    </div>
  );
}

function prepareSharedChartData(
  biologicalData: ReturnType<typeof prepareBiologicalChartData>,
  locations: BoxLocation[],
  events: TrendEvent[],
  startText: string,
  endText: string,
) {
  const sharedMeasurements = biologicalData.measurements;
  const sharedLocations: TrendLocation[] = locations.map((location) => ({
    id: location.id,
    zoneId: location.thermal_zone.id,
    name: location.thermal_zone.name,
    startsAt: location.starts_at,
    endsAt: location.ends_at,
    endDateUnknown: location.end_date_unknown,
  }));
  // Keep semantic temperature and inactive-period evidence beyond the viewport.
  // BiologicalTrendChart geometry alone decides which markers are visible.
  const sharedEvents = events.filter(
    (event) =>
      event.temperatureStep ||
      event.kind === 'deactivation' ||
      event.kind === 'reactivation' ||
      (event.intervalEnd
        ? (event.intervalStart ?? event.date) <= endText &&
          event.intervalEnd >= startText
        : isChartEventInRange(event.instant ?? event.date, startText, endText)),
  );

  return {
    startDate: startText,
    endDate: endText,
    measurements: sharedMeasurements,
    polypStates: biologicalData.polypStates,
    locations: sharedLocations,
    events: sharedEvents,
  };
}

function getSharedChartSourceDates(
  measurements: BiologicalMeasurement[],
  locations: BoxLocation[],
  events: TrendEvent[],
  polypStates: TrendPolypState[] = [],
) {
  const measurementDates = measurements.map(
    (measurement) => measurement.measured_on,
  );
  const eventDates = events.flatMap((event) => [
    event.intervalStart ?? event.date,
    event.intervalEnd ?? event.date,
  ]);
  const locationDates = locations
    .flatMap((location) => [
      location.starts_at.slice(0, 10),
      location.ends_at?.slice(0, 10),
    ])
    .filter(Boolean) as string[];

  return [
    ...measurementDates,
    ...polypStates.map((point) => point.date),
    ...eventDates,
    ...locationDates,
  ];
}

export function buildLifecycleEvents(
  lineage: BoxLineage,
  movements: BoxMovement[],
  labels: { movementEvent: string; subcultureEvent: string },
) {
  const events = new Map<string, LifecycleEvent>();

  movements.forEach((movement) => {
    const date = movement.moved_at;
    events.set(`move-${movement.id}`, {
      id: `move-${movement.id}`,
      date,
      type: 'movement',
      instant: movement.moved_at,
      title: labels.movementEvent,
      detail: [movement.from_thermal_zone?.name, movement.to_thermal_zone?.name]
        .filter(Boolean)
        .join(' -> '),
    });
  });

  lineage.parents.forEach((relation) => {
    if (!relation.event) return;
    events.set(`subculture-parent-${relation.event.id}`, {
      id: `subculture-parent-${relation.event.id}`,
      subcultureEventId: relation.event.id,
      date: relation.event.event_date,
      type: 'subculture',
      title: labels.subcultureEvent,
      detail: relation.box.global_code,
      subculture: {
        before: null,
        after: null,
        daughters: [],
        parentCode: relation.box.global_code,
      },
    });
  });

  lineage.children.forEach((relation) => {
    if (!relation.event) return;
    const eventKey = `subculture-child-${relation.event.id}`;
    const previous = events.get(eventKey);
    const daughters = [
      ...(previous?.subculture?.daughters ?? []),
      { code: relation.box.global_code, allocatedPolyps: null },
    ];
    events.set(eventKey, {
      id: eventKey,
      subcultureEventId: relation.event.id,
      date: relation.event.event_date,
      type: 'subculture',
      title: labels.subcultureEvent,
      detail: previous
        ? `${previous.detail}, ${relation.box.global_code}`
        : relation.box.global_code,
      subculture: {
        before: null,
        after: null,
        daughters,
      },
    });
  });

  return [...events.values()].sort((left, right) =>
    left.date.localeCompare(right.date),
  );
}
