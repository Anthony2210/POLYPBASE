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
import { useBoxHistory, type BoxHistoryState } from '../hooks/useBoxHistory';
import { projectBoxHistory } from '../utils/boxHistory';
import BoxHistoryStatus from './BoxHistoryStatus';

export type BoxTrackingChartLabels = {
  chartEmpty: string;
  chartTitle: string;
  historyButton?: string;
  historyEnteredBy: string;
  historyObservation: string;
  ephyraeFull: string;
  missingReading: string;
  polyps: string;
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
  onOpenHistory,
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
  onOpenHistory?: () => void;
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
  const timelineKey = useMemo(
    () =>
      [
        boxId ?? '',
        measurements.length,
        measurements[0]?.measured_on,
        measurements[measurements.length - 1]?.measured_on,
        locations.length,
        events.length,
        biologicalTimeline
          ?.map(
            (entry) => `${entry.kind}:${entry.id}:${entry.polyp_count_after}`,
          )
          .join(','),
      ].join('-'),
    [biologicalTimeline, boxId, events.length, locations.length, measurements],
  );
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
      : earlierDate(currentWindow.endDate, extentEnd);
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
  const chartTemperatures = useMemo(
    () =>
      boxId == null
        ? temperatures
        : [...temperatureHistory.points, ...weeklyTemperatures],
    [boxId, temperatureHistory.points, temperatures, weeklyTemperatures],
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
    <div className="measurement-chart">
      <ChartWindowControls
        compact={compact}
        action={
          onOpenHistory ? (
            <button
              type="button"
              className="secondary-button compact-button"
              onClick={onOpenHistory}
            >
              {labels.historyButton}
            </button>
          ) : undefined
        }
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
            selectionScope={timelineKey}
            labels={{
              chartTitle: labels.chartTitle,
              closeDetail:
                language === 'fr' ? 'Fermer le détail' : 'Close details',
              empty: labels.chartEmpty,
              enteredBy: labels.historyEnteredBy,
              initialCount: createTranslator(language)(
                'historyInitialMeasurement',
              ),
              initialObservedBy: createTranslator(language)(
                'historyInitialObservedBy',
              ),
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
              movementAtBoundaryNote: createTranslator(language)(
                'movementAtPeriodBoundaryNote',
              ),
              observation: labels.historyObservation,
              polyps: labels.polyps,
              salinity: labels.salinityFull,
              temperature: createTranslator(language)('temperature'),
              dailyTemperature: createTranslator(language)(
                'dailyTemperatureAggregate',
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
              selectReading:
                language === 'fr'
                  ? 'Sélectionnez un point du graphique pour afficher le relevé.'
                  : 'Select a chart point to display the reading.',
              selectedReading:
                language === 'fr' ? 'Relevé sélectionné' : 'Selected reading',
              subculture:
                labels.subcultureEvent ?? timelineLabels.subcultureEvent,
            }}
          />
        </div>
      </div>
    </div>
  );
}

function earlierDate(a: string, b: string): string {
  if (a > b) return b;
  return a;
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
      detail: movement.from_thermal_zone
        ? `${movement.from_thermal_zone.name} -> ${movement.to_thermal_zone.name}`
        : movement.to_thermal_zone.name,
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
    });
  });

  lineage.children.forEach((relation) => {
    if (!relation.event) return;
    const eventKey = `subculture-child-${relation.event.id}`;
    const previous = events.get(eventKey);
    events.set(eventKey, {
      id: eventKey,
      subcultureEventId: relation.event.id,
      date: relation.event.event_date,
      type: 'subculture',
      title: labels.subcultureEvent,
      detail: previous
        ? `${previous.detail}, ${relation.box.global_code}`
        : relation.box.global_code,
    });
  });

  return [...events.values()].sort((left, right) =>
    left.date.localeCompare(right.date),
  );
}
