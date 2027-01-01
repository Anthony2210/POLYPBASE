import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { scaleLinear, scaleTime } from 'd3-scale';
import { line } from 'd3-shape';

import { formatDisplayDate } from '../utils/dateFormat';
import { createOneDecimalFormatter } from '../utils/environmentFormat';
import {
  formatReadableUserIdentity,
  type ReadableUserIdentity,
} from '../utils/userIdentity';
import {
  chartBiologicalValues,
  findNearestChartItem,
  formatPeriodTemperature,
  resolveChartDetail,
  watchChartReadingLabel,
  splitMeasurementsOnGaps,
  toggleChartSeries,
  type ChartHitCandidate,
  type FormattedPeriodTemperature,
} from '../utils/chartBiology';
import type {
  RecordPeriodTemperature,
  TemperatureDisplayBounds,
} from '../types';
import {
  bridgesToManualValue,
  resolveTemperatureGeometry,
  temperatureSpanPath,
} from '../utils/temperatureGeometry';
import {
  findChartLocationAtDate,
  findSourceChartLocationAtDate,
  resolveChartLocationPeriods,
  type ChartLocation,
} from '../utils/chartLocations';
import styles from './BiologicalTrendChart.module.css';
import palette from './ProbeSeriesPalette.module.css';

export type TrendMeasurement = {
  id: number | string;
  date: string;
  timelineOrder?: number;
  polypCount: number;
  polypCountEstimated?: boolean | null;
  ephyraeCount: number;
  ephyraeCountEstimated?: boolean | null;
  salinity?: string | number | null;
  enteredBy?: string | null;
  user_identity?: ReadableUserIdentity | null;
  note?: string | null;
  environmentLocations?: readonly ChartLocation[] | null;
  // Server-computed period temperature of the record; null without data.
  periodTemperature?: RecordPeriodTemperature | null;
  // Explicit Box-creation initial measurement (server origin), never inferred from its date.
  isInitial?: boolean;
};

export type TrendSubcultureDaughter = {
  code: string;
  allocatedPolyps: number | null;
};

export type TrendSubcultureInfo = {
  before: number | null;
  after: number | null;
  daughters: TrendSubcultureDaughter[];
  parentCode?: string | null;
  allocatedPolyps?: number | null;
};

export type TrendPolypState = {
  id: number | string;
  kind: 'subculture' | 'subculture_initialization';
  date: string;
  timelineOrder?: number;
  polypCount: number;
  polypCountBefore?: number | null;
  polypCountEstimated?: boolean | null;
  ephyraeCount?: null;
  ephyraeCountEstimated?: boolean | null;
  title: string;
  detailLines?: Array<{ label: string; value: string }>;
  subculture?: TrendSubcultureInfo;
  enteredBy?: string | null;
  user_identity?: ReadableUserIdentity | null;
  note?: string | null;
};

export type TrendTemperature = TemperatureDisplayBounds & {
  date: string;
  average_temperature_c: number;
  // Daily extremes of the same aggregate; null or absent when unknown, never zero.
  min_temperature_c?: number | null;
  max_temperature_c?: number | null;
  zone_id?: number;
  zone_name?: string;
  computed_from_probes?: boolean;
  // Server flag: on or after the zone's first probe-derived day (outage era).
  probe_started?: boolean;
  source_kind?: string;
  // Week-only observation: `date` positions the marker and is never displayed as a day.
  // `id` is a reading id or a server setpoint key; synthetic setpoint weeks never
  // collide with reading ids.
  week?: {
    id: number | string;
    year: number;
    number: number;
    start: string;
    end: string;
    valueText: string;
  };
};
export type TrendPoint = TrendMeasurement | TrendPolypState;
export type TrendLocation = ChartLocation;
export type TrendSeriesVisibility = {
  polyps: boolean;
  ephyrae: boolean;
  temperature: boolean;
  movements: boolean;
};

export function getTrendPointId(point: TrendPoint) {
  return 'kind' in point
    ? `biological-${point.kind}-${point.id}`
    : `measurement-${point.id}`;
}

export type TrendEvent = {
  id: number | string;
  date: string;
  title: string;
  detail?: string;
  detailLines?: Array<{ label: string; value: string }>;
  // 'movement' is a persisted BoxMovement; 'location_change' is a derived location period boundary.
  // 'historical_movement' is a location change reconstructed from historical temperatures.
  kind?:
    | 'movement'
    | 'subculture'
    | 'location_change'
    | 'historical_reconstruction'
    | 'historical_movement'
    | 'deactivation'
    | 'reactivation';
  // Historical weekly readings around this movement: the plotted temperature changes at the marker.
  temperatureStep?: { fromReadingId: number; toReadingId: number };
  intervalStart?: string;
  intervalEnd?: string;
  temporalLabel?: string;
  // A date-only marker can still carry an exact boundary for temperature coverage.
  displayDateOnly?: boolean;
  // Full timestamp, used for exact coincidence checks and event identification.
  instant?: string;
  // Structured subculture data for the reading label and curve bridge.
  subculture?: TrendSubcultureInfo;
};

function isMovementMarker(event: TrendEvent) {
  return (
    event.kind === 'movement' ||
    event.kind === 'historical_movement' ||
    event.kind === 'historical_reconstruction'
  );
}

export type TrendLabels = {
  chartTitle: string;
  empty: string;
  ephyrae: string;
  enteredBy?: string;
  // Observer label of the initial measurement; other readings keep enteredBy.
  initialObservedBy?: string;
  // Type label of the bonus initial count; other readings keep the polyps label.
  initialMeasurement?: string;
  estimated?: string;
  historicalUser?: string;
  location: string;
  sourceLocation?: string;
  locationChange: string;
  locationChangeNote?: string;
  missingReading: string;
  movement: string;
  movements: string;
  movementAtBoundaryNote?: string;
  observation?: string;
  polyps: string;
  salinity?: string;
  temperature?: string;
  temperatureOutsideScale?: string;

  dailyTemperature?: string;
  temperatureLocale?: string;
  // Temperature of the period between the previous record and this record.
  temperatureSincePreviousRecord?: string;
  temperatureMultipleSources?: string;
  temperatureCombinedSources?: string;
  temperatureHistoricalSource?: string;
  historicalTemperature?: string;
  historicalWeek?: string;
  historicalPeriod?: string;
  subculture?: string;
  polypsCount?: string;
  ephyraeCount?: string;
  movementOn?: string;
  subcultureOn?: string;
  subcultureRange?: string;
  subcultureDaughter?: string;
  subcultureDaughterUnknown?: string;
  subcultureFromParent?: string;
  deactivationOn?: string;
  reactivationOn?: string;
  historicalMovement?: string;
  unknownCount?: string;
};

type ReadingMetric =
  | {
      kind: 'polyps' | 'ephyrae' | 'salinity' | 'temperature';
      value: string;
      template?: string;
      prefix?: string;
      unit?: string;
      range?: string | null;
    }
  | {
      kind: 'subculture-range';
      before: string;
      after: string;
      template: string;
    };

type ActiveDetail = {
  date?: string;
  id: string;
  x: number;
  left: number;

  top: number;
  title: string;
  // Screen readers still get the exact event time; it is not shown in the visible tooltip.
  accessibleTitle?: string;
  metrics?: ReadingMetric[];
  secondary?: string;
  note?: string;
  screenReaderNotes?: string[];
  lines: DetailLine[];
  hasEstimate?: boolean;
};

type DetailLine = {
  kind:
    | 'ephyrae'
    | 'location'
    | 'note'
    | 'polyps'
    | 'salinity'
    | 'user'
    | 'allocation'
    | 'temperature';
  label: string;
  value: string;
  // Parenthesized min–max range shown at a smaller size after the value.
  range?: string | null;
};

type LocationBand = {
  endDate: string;
  startsAt: string;
  id: number | string;
  name: string;
  startDate: string;
  width: number;
  x1: number;
};

type TimeTick = {
  date: string;
  label: string;
  x: number;
};

const VALUE_AXIS_TICK_COUNT = 4;
/** Smallest count axis top, so small or all-zero counts keep whole-number ticks. */
export const MIN_COUNT_AXIS_MAX = 4;
const DAY_MS = 86_400_000;
// Touch target of a pickable subculture diamond, and the row offset used when
// two diamonds are closer than one target.
const PICK_TARGET_WIDTH = 22;
const PICK_LANE_OFFSET = 20;
const SUBCULTURE_LANE_HEIGHT = 24;
export const TEMPERATURE_CLIP_BLEED = 4;
const TEMPERATURE_MARKER_RADIUS = 3;
export const BIOLOGICAL_TEMPERATURE_DOMAIN = [0, 40] as const;
export const BIOLOGICAL_TEMPERATURE_TICKS = [
  0, 5, 10, 15, 20, 25, 30, 35, 40,
] as const;

function temperaturePointId(point: TrendTemperature) {
  if (point.week) return `temperature-week-${point.week.id}`;
  const source =
    point.source_kind && point.source_kind !== 'daily_aggregate'
      ? `${point.source_kind}-`
      : '';
  return `temperature-${source}${point.zone_id ?? point.zone_name ?? ''}-${point.date}`;
}

function isTemperatureInScale(point: TrendTemperature) {
  return (
    point.average_temperature_c >= BIOLOGICAL_TEMPERATURE_DOMAIN[0] &&
    point.average_temperature_c <= BIOLOGICAL_TEMPERATURE_DOMAIN[1]
  );
}

function isTemperatureInRange(
  point: TrendTemperature,
  startDate: string,
  endDate: string,
) {
  return point.week
    ? point.week.start <= endDate && point.week.end >= startDate
    : point.date >= startDate && point.date <= endDate;
}

function clampChartDate(date: string, start: string, end: string) {
  // Compare ISO date strings lexically; numeric coercion does not preserve dates.
  if (date < start) return start;
  if (date > end) return end;
  return date;
}

function isDailyTemperature(point: TrendTemperature) {
  return (
    !point.week &&
    (point.source_kind == null || point.source_kind === 'daily_aggregate')
  );
}

// The input is in display order. These are visual connectors, never extra samples.
type TemperatureConnectionPoint = {
  from: TrendTemperature;
  to: TrendTemperature;
  // Server movement step between two historical readings (already an x position).
  stepX?: number;
  // Zone-change step: the movement instant, positioned by the renderer.
  stepDate?: string;
  // Joins a manual value across days without data: no min/max band.
  bridge?: boolean;
};

export type LifecycleGap = { start: number; end: number };

export function resolveLifecycleGaps(
  locations: readonly TrendLocation[],
  events: readonly TrendEvent[],
): LifecycleGap[] {
  const instant = (value: string) =>
    new Date(value.length === 10 ? `${value}T00:00:00` : value).getTime();
  const orderedLocations = [...locations].sort(
    (a, b) => instant(a.startsAt) - instant(b.startsAt),
  );
  const periods = orderedLocations
    .map((location, index) => ({
      start: instant(location.startsAt),
      // Unknown ends do not establish gaps or erase a later explicitly closed period.
      end: location.endDateUnknown
        ? orderedLocations[index + 1]
          ? instant(orderedLocations[index + 1].startsAt)
          : Infinity
        : location.endsAt
          ? instant(location.endsAt)
          : Infinity,
    }))
    .filter(
      (period) => Number.isFinite(period.start) && period.end >= period.start,
    )
    .sort((a, b) => a.start - b.start);
  const covered: LifecycleGap[] = [];
  for (const period of periods) {
    const previous = covered[covered.length - 1];
    if (previous && period.start <= previous.end)
      previous.end = Math.max(previous.end, period.end);
    else covered.push({ ...period });
  }
  const gaps = covered
    .filter((period) => Number.isFinite(period.end))
    .map((period) => ({
      start: period.end,
      end: covered.find((next) => next.start > period.end)?.start ?? Infinity,
    }));
  // A later stay only bounds a gap when dated reactivation evidence exists.
  for (const stopped of events.filter(
    (event) => event.kind === 'deactivation',
  )) {
    const start = instant(stopped.instant ?? stopped.date);
    const reactivation = Math.min(
      ...events
        .filter((event) => event.kind === 'reactivation')
        .map((event) => instant(event.instant ?? event.date))
        .filter((time) => time >= start),
    );
    const nextLocation = periods.find((period) => period.start >= start)?.start;
    const end = Number.isFinite(reactivation)
      ? Math.min(reactivation, nextLocation ?? Infinity)
      : Infinity;
    if (Number.isFinite(start) && end > start) gaps.push({ start, end });
  }
  return gaps;
}

export function buildTemperatureConnections(
  points: readonly TrendTemperature[],
  steps: ReadonlyMap<string, number> = new Map(),
  locations: readonly TrendLocation[] = [],
  events: readonly TrendEvent[] = [],
) {
  const instant = (value: string) =>
    new Date(value.length === 10 ? `${value}T00:00:00` : value).getTime();
  const gaps = resolveLifecycleGaps(locations, events);
  // A step can only rise where a recorded occupancy opens or a movement marker
  // stands; both are known instants, never a plotted sample's position.
  const moveInstants = [
    ...locations.map((location) => location.startsAt),
    ...events
      .filter(
        (event) =>
          event.kind === 'movement' ||
          event.kind === 'location_change' ||
          event.kind === 'historical_movement',
      )
      .map((event) => event.instant ?? event.date),
  ].sort();
  return points.slice(1).flatMap<TemperatureConnectionPoint>((to, index) => {
    const from = points[index];
    // Like the probe curves, never draw across a period without data: a day
    // covered by neither reading (its own day, or its whole ISO week) breaks the
    // line, unless it reaches a manual value within one stay before probes.
    const bridge =
      calendarDayNumber(to.week?.start ?? to.date) -
        calendarDayNumber(from.week?.end ?? from.date) >
      1;
    if (bridge && !bridgesToManualValue(from, to, locations, events)) return [];
    // Date-only and weekly samples cannot establish an instant within a gap day.
    const start = instant(from.week?.start ?? from.date);
    const endDate = to.week?.end ?? to.date;
    const end =
      endDate.length === 10
        ? addDays(new Date(`${endDate}T00:00:00`), 1).getTime()
        : instant(endDate);
    if (gaps.some((gap) => gap.start < end && gap.end > start)) return [];
    // A movement between two historical readings: keep the origin value up to its marker.
    const stepX =
      from.week && to.week
        ? steps.get(`${from.week.id}:${to.week.id}`)
        : undefined;
    if (stepX != null) return [{ from, to, stepX, bridge }];

    // The temperature series is a step line: within one location it holds each
    // value horizontally and rises at the next reading; a move between different
    // zones rises at the movement date itself, never as a same-location line.
    const zoneChange =
      from.zone_id != null && to.zone_id != null && from.zone_id !== to.zone_id;
    const stepDate = zoneChange
      ? lastMoveInstant(moveInstants, from.date, to.date)
      : undefined;
    return [{ from, to, stepDate, bridge }];
  });
}

// The latest movement marker or recorded location opening between two readings
// carries the vertical of a zone change; without one it rises at the next point.
// A move on the earlier reading's own day still steps at its marker, never later.
function lastMoveInstant(
  instants: readonly string[],
  fromDay: string,
  toDay: string,
) {
  for (let index = instants.length - 1; index >= 0; index -= 1) {
    const day = instants[index].slice(0, 10);
    if (day >= fromDay && day <= toDay) return instants[index];
  }
  return toDay;
}

function calendarDayNumber(value: string) {
  const [year, month, day] = value.slice(0, 10).split('-').map(Number);
  return Date.UTC(year, month - 1, day) / DAY_MS;
}

type TemperatureConnection = ReturnType<
  typeof buildTemperatureConnections
>[number];

/**
 * Light min/max band of the probe charts, between two comparable daily
 * aggregates only. A day without both extremes leaves its side of the band open.
 */
export function buildTemperatureBand(
  connections: readonly TemperatureConnection[],
  x: (date: string) => number,
  y: (value: number) => number,
) {
  const known = (value: number | null | undefined): value is number =>
    typeof value === 'number' && Number.isFinite(value);
  return connections
    .map(({ from, to, stepX, stepDate }) => {
      if (stepX != null || stepDate != null) return '';
      const { min_temperature_c: fromMin, max_temperature_c: fromMax } = from;
      const { min_temperature_c: toMin, max_temperature_c: toMax } = to;
      if (!known(fromMin) || !known(fromMax) || !known(toMin) || !known(toMax))
        return '';
      return (
        `M${x(from.date)},${y(fromMax)}L${x(to.date)},${y(toMax)}` +
        `L${x(to.date)},${y(toMin)}L${x(from.date)},${y(fromMin)}Z`
      );
    })
    .join('');
}

/** Top of the count axis: follows the largest plotted count, with 0 kept as the real baseline. */
export function countAxisMaximum(counts: Iterable<number | null | undefined>) {
  let maximum = 0;
  for (const count of counts) {
    if (typeof count === 'number' && Number.isFinite(count) && count > maximum)
      maximum = count;
  }
  return scaleLinear()
    .domain([0, Math.max(maximum, MIN_COUNT_AXIS_MAX)])
    .nice(VALUE_AXIS_TICK_COUNT)
    .domain()[1];
}

export default function BiologicalTrendChart({
  compact = false,
  endDate,
  fitContent = false,
  events = [],
  labels,
  loadedEvents = events,
  locations = [],
  measurements,
  placeholder,
  polypStates = [],
  selectionScope,
  keepReadingOnWindowChange = false,
  startDate,
  temperatures = [],
  temperatureStatus,
  series,
  countMaximum,
  height,
  temperatureTickStep,
  pickedEventId,
  onPickEvent,
  onActiveEventChange,
}: {
  compact?: boolean;
  endDate: string;
  fitContent?: boolean;
  events?: TrendEvent[];
  labels: TrendLabels;
  // Supply the full history if the caller prefilters events for plot geometry.
  loadedEvents?: readonly TrendEvent[];
  locations?: TrendLocation[];
  measurements: TrendMeasurement[];
  placeholder?: ReactNode;
  polypStates?: TrendPolypState[];
  selectionScope?: number | string;
  keepReadingOnWindowChange?: boolean;
  startDate: string;
  temperatures?: TrendTemperature[];
  temperatureStatus?: ReactNode;
  // Visibility owned by the caller, which then draws the legend itself.
  series?: TrendSeriesVisibility;
  // Largest count of the caller's shared scale, so several charts align.
  countMaximum?: number;
  // Height of the drawing in SVG units, instead of the layout's default.
  height?: number;
  // Only temperature ticks that are multiples of this step are labelled.
  temperatureTickStep?: number;
  // Subculture marker shown as selected, by TrendEvent id.
  pickedEventId?: string;
  // A click, Enter, or Space on a subculture diamond (not on its line).
  onPickEvent?: (eventId: string) => void;
  // The event whose detail is shown on hover or focus, or null.
  onActiveEventChange?: (eventId: string | null) => void;
}) {
  const [hoveredDetail, setHoveredDetail] = useState<ActiveDetail | null>(null);
  const [focusedDetail, setFocusedDetail] = useState<ActiveDetail | null>(null);
  const [pointerIsTouch, setPointerIsTouch] = useState(false);
  const chartId = useId();
  const canvasRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const eventMarkerRefs = useRef(new Map<string, SVGGElement>());
  // A touch on a pickable diamond selects it: its emulated hover must not
  // open a tooltip under the finger, which would receive the click instead.
  const pickTouchRef = useRef(false);
  const touchGestureRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    sliding: boolean;
  } | null>(null);

  const [ownSeries, setVisibleSeries] = useState({
    polyps: true,
    ephyrae: true,
  });
  const [ownMovementsVisible, setMovementsVisible] = useState(true);
  const [ownTemperatureVisible, setTemperatureVisible] = useState(true);
  const visibleSeries = series ?? ownSeries;
  const movementsVisible = series ? series.movements : ownMovementsVisible;
  const temperatureVisible = series
    ? series.temperature
    : ownTemperatureVisible;

  const [canvasSize, setCanvasSize] = useState({ width: 0, responsive: false });
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const media = window.matchMedia(
      '(max-width: 1023px), (max-width: 1180px) and (pointer: coarse)',
    );
    function updateSize(width: number) {
      setCanvasSize((current) =>
        current.width === width && current.responsive === media.matches
          ? current
          : { width, responsive: media.matches },
      );
    }
    function measure() {
      if (!canvas) return;
      const style = getComputedStyle(canvas);
      updateSize(
        canvas.clientWidth -
          parseFloat(style.paddingLeft) -
          parseFloat(style.paddingRight),
      );
    }
    measure();
    const observer = new ResizeObserver(([entry]) => {
      if (entry.contentRect.width > 0) updateSize(entry.contentRect.width);
    });
    observer.observe(canvas);
    media.addEventListener('change', measure);
    return () => {
      observer.disconnect();
      media.removeEventListener('change', measure);
    };
  }, []);
  const temperatureEnabled = labels.temperature != null;
  const responsive = canvasSize.responsive;
  const responsiveWidth =
    responsive && canvasSize.width > 0 ? canvasSize.width : 0;
  const layout = useMemo(() => {
    const base = resolveChartLayout(compact, responsiveWidth, responsive);
    return height == null ? base : { ...base, countHeight: height };
  }, [compact, responsiveWidth, responsive, height]);
  const geometry = useMemo(
    () =>
      buildGeometry(
        measurements,
        locations,
        events,
        startDate,
        endDate,
        compact,
        layout,
        polypStates,
        temperatures,
        temperatureEnabled,
        countMaximum,
        onPickEvent != null,
      ),
    [
      countMaximum,
      compact,
      endDate,
      events,
      locations,
      measurements,
      onPickEvent,
      polypStates,
      temperatures,
      temperatureEnabled,
      startDate,
      layout,
    ],
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: A new box scope resets interaction state even though the reset does not read the scope.
  useEffect(() => {
    setHoveredDetail(null);
    setFocusedDetail(null);
    setPointerIsTouch(false);
    setVisibleSeries({ polyps: true, ephyrae: true });
    setMovementsVisible(true);
    setTemperatureVisible(true);
  }, [selectionScope]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Clear transient details on window changes, not on reading refreshes.
  useEffect(() => {
    if (keepReadingOnWindowChange) return;
    setHoveredDetail(null);
    setFocusedDetail(null);
  }, [startDate, endDate, keepReadingOnWindowChange]);

  // A completed tap dismisses a touch reading; the pointer down that starts a
  // page scroll must leave it available for repositioning.
  useEffect(() => {
    if (!pointerIsTouch) return undefined;
    const doc = canvasRef.current?.ownerDocument;
    if (!doc) return undefined;
    let outsidePress: { id: number; x: number; y: number } | null = null;
    function isOutside(target: EventTarget | null) {
      return (
        target instanceof Node &&
        !svgRef.current?.contains(target) &&
        !tooltipRef.current?.contains(target)
      );
    }
    function dismiss() {
      setHoveredDetail(null);
      setFocusedDetail(null);
      setPointerIsTouch(false);
    }
    function startOutsidePress(event: PointerEvent) {
      outsidePress =
        event.button === 0 && isOutside(event.target)
          ? { id: event.pointerId, x: event.clientX, y: event.clientY }
          : null;
    }
    function endOutsidePress(event: PointerEvent) {
      if (outsidePress?.id !== event.pointerId) return;
      const { x, y } = outsidePress;
      outsidePress = null;
      if (
        isOutside(event.target) &&
        Math.hypot(event.clientX - x, event.clientY - y) < 6
      )
        dismiss();
    }
    function cancelOutsidePress() {
      outsidePress = null;
    }
    function hideOnOutsideClick(event: Event) {
      if (isOutside(event.target)) dismiss();
    }
    doc.addEventListener('pointerdown', startOutsidePress, true);
    doc.addEventListener('pointerup', endOutsidePress, true);
    doc.addEventListener('pointercancel', cancelOutsidePress, true);
    doc.addEventListener('click', hideOnOutsideClick, true);
    return () => {
      doc.removeEventListener('pointerdown', startOutsidePress, true);
      doc.removeEventListener('pointerup', endOutsidePress, true);
      doc.removeEventListener('pointercancel', cancelOutsidePress, true);
      doc.removeEventListener('click', hideOnOutsideClick, true);
    };
  }, [pointerIsTouch]);

  function clearDetailTransients() {
    setHoveredDetail(null);
    setFocusedDetail(null);
  }

  function toggleMovementVisibility() {
    setMovementsVisible((current) => !current);
    const keepNonMovementDetail = (detail: ActiveDetail | null) =>
      detail != null &&
      events.some(
        (event) => isMovementMarker(event) && detail.id === `event-${event.id}`,
      )
        ? null
        : detail;
    setHoveredDetail(keepNonMovementDetail);
    setFocusedDetail(keepNonMovementDetail);
  }

  function handleDetailKey(event: KeyboardEvent<SVGGElement>) {
    if (event.key === 'Escape') {
      event.preventDefault();
      clearDetailTransients();
    }
  }

  function stopBackgroundDismiss(event: MouseEvent<SVGGElement>) {
    // Keep a tap on a control from dismissing the detail it just revealed.
    event.stopPropagation();
  }

  const {
    countHeight,
    countLine,
    countTicks,
    end,
    eventPoints,
    hasSecondPickLane,
    maxCount,
    measurementSegments,
    pickLanes,
    polypSegments,
    subcultureBridges,
    subcultureLaneHeight,
    padding,
    plotHeight,
    plotTop,
    plottedMeasurements,
    start,
    timeTicks,
    width,
    xPosition,
    yCount,
    plottedTemperatures,
    resolvedTemperatureGeometry,
    xInstant,
    temperatureTicks,
    yTemperature,
  } = geometry;
  const readingCopy = useMemo(() => resolveReadingCopy(labels), [labels]);
  const eventDetails = eventPoints
    .filter(
      ({ event }) =>
        event.kind !== 'location_change' &&
        (movementsVisible || !isMovementMarker(event)),
    )
    .map(({ event, x }) => {
      const isDerived = event.kind === 'location_change';
      const eventTitle = isDerived
        ? labels.locationChange
        : event.title || labels.movement;
      const detail = buildEventReadingDetail(
        event,
        x,
        width,
        plotTop,
        eventTitle,
        labels,
        readingCopy,
      );
      return { event, x, detail, isDerived, eventTitle };
    });
  // Every marker stays its own SVG control; only the first label at a shared position is drawn.
  const labelledEventIds = new Set<string>();
  const labelledX = new Set<number>();
  for (const { x, detail } of eventDetails) {
    if (labelledX.has(x)) continue;
    labelledX.add(x);
    labelledEventIds.add(detail.id);
  }
  const visiblePoints = plottedMeasurements.filter(
    (point) => visibleSeries.polyps || !('kind' in point),
  );
  const pointHitAreas = buildMeasurementHitAreas(
    visiblePoints.map((point) => xPosition(point.date)),
    padding.left,
    width - padding.right,
    layout.responsive,
  );
  // The chain covers every loaded record, including those outside the window:
  // a plotted record's previous record can sit before the visible range.
  const plottedReadingDetails = visiblePoints.map((measurement) => {
    const x = xPosition(measurement.date);
    const topY = Math.min(
      visibleSeries.polyps ? yCount(measurement.polypCount) : Infinity,
      visibleSeries.ephyrae && measurement.ephyraeCount != null
        ? yCount(measurement.ephyraeCount)
        : Infinity,
    );
    const detail = buildMeasurementReadingDetail(
      measurement,
      x,
      width,
      Number.isFinite(topY) ? topY : yCount(measurement.polypCount),
      labels,
      locations,
      readingCopy,
    );
    return { detail, measurement, x };
  });
  const dailyTemperatureFormat = useMemo(
    () => createOneDecimalFormatter(labels.temperatureLocale),
    [labels.temperatureLocale],
  );
  const rawTemperatureDetails = plottedTemperatures.map((point) => {
    const anchor = resolvedTemperatureGeometry?.anchors.get(point);
    const x =
      anchor == null
        ? xPosition(point.date)
        : Math.max(
            padding.left,
            Math.min(width - padding.right, xInstant(anchor)),
          );
    const outsideScale = !isTemperatureInScale(point);
    const y = yTemperature(point.average_temperature_c);
    const daily = isDailyTemperature(point);
    const temperatureLabel = daily
      ? (labels.dailyTemperature ?? labels.temperature)
      : labels.temperature;
    const { min_temperature_c: min, max_temperature_c: max } = point;
    const temperatureRange =
      daily &&
      min != null &&
      max != null &&
      Number.isFinite(min) &&
      Number.isFinite(max)
        ? `(${dailyTemperatureFormat.format(Math.min(min, max))} – ${dailyTemperatureFormat.format(Math.max(min, max))} °C)`
        : null;
    const temperatureValue = daily
      ? `${dailyTemperatureFormat.format(point.average_temperature_c)} °C`
      : (point.week?.valueText ?? String(point.average_temperature_c));
    const weekPeriodText = point.week
      ? `${labels.historicalPeriod ? `${labels.historicalPeriod} ` : ''}${formatDisplayDate(point.week.start)} - ${formatDisplayDate(point.week.end)}`
      : undefined;
    const detail: ActiveDetail = {
      id: temperaturePointId(point),
      date: point.date,
      x,
      left: (x / width) * 100,
      top: y,
      title: point.week
        ? `${labels.historicalWeek ?? ''} ${point.week.number}, ${point.week.year}`.trim()
        : formatDisplayDate(point.date),
      metrics: [
        {
          kind: 'temperature',
          value: daily ? temperatureValue : `${temperatureValue} °C`,
          range: temperatureRange,
        },
      ],
      secondary:
        [
          weekPeriodText,
          outsideScale ? labels.temperatureOutsideScale : undefined,
        ]
          .filter(Boolean)
          .join(', ') || undefined,
      screenReaderNotes: [
        daily ? temperatureLabel : `${temperatureLabel} (°C)`,
      ].filter((value): value is string => Boolean(value)),
      lines: [
        {
          kind: 'temperature',
          label: daily ? (temperatureLabel ?? '') : `${temperatureLabel} (°C)`,
          value: temperatureValue,
          range: temperatureRange,
        },
        ...(point.week
          ? [
              {
                kind: 'note' as const,
                label: labels.historicalPeriod ?? '',
                value: `${formatDisplayDate(point.week.start)} - ${formatDisplayDate(point.week.end)}`,
              },
            ]
          : []),
        ...(outsideScale && labels.temperatureOutsideScale
          ? [
              {
                kind: 'note' as const,
                // biome-ignore lint/style/noNonNullAssertion: Temperature details are only shown when the temperature label is configured.
                label: labels.temperature!,
                value: labels.temperatureOutsideScale,
              },
            ]
          : []),
      ],
    };
    const accessibleLabel = [
      detail.title,
      `${temperatureLabel}: ${temperatureValue}${
        daily ? (temperatureRange ? ` ${temperatureRange}` : '') : ' °C'
      }`,
      outsideScale ? labels.temperatureOutsideScale : undefined,
    ]
      .filter(Boolean)
      .join(', ');
    return {
      point,
      detail,
      x,
      y,
      outsideScale,
      accessibleLabel,
      temperatureValue,
      temperatureRange,
    };
  });
  // Share only the presentation of one daily and one historical point at the
  // same original anchor and exact value. A weekly anchor is not an observed day.
  // Match before clipping so a narrowed window cannot manufacture a coincidence.
  type TemperatureDetail = (typeof rawTemperatureDetails)[number];
  const originalWeekDates = new Map<number | string, string>();
  for (const { week, date } of temperatures) {
    if (week) originalWeekDates.set(week.id, date);
  }
  const temperatureGroups = new Map<
    string,
    { daily: TemperatureDetail[]; historical: TemperatureDetail[] }
  >();
  for (const item of rawTemperatureDetails) {
    const { point } = item;
    if (
      !point.week &&
      (!isDailyTemperature(point) || point.computed_from_probes === false)
    )
      continue;
    const originalDate = point.week
      ? originalWeekDates.get(point.week.id)
      : point.date;
    const key = `${originalDate}:${point.average_temperature_c}`;
    const group = temperatureGroups.get(key) ?? { daily: [], historical: [] };
    (point.week ? group.historical : group.daily).push(item);
    temperatureGroups.set(key, group);
  }
  const sharedHistoricalDetails = new Map<string, TemperatureDetail>();
  for (const { daily, historical } of temperatureGroups.values()) {
    if (daily.length === 1 && historical.length === 1) {
      sharedHistoricalDetails.set(daily[0].detail.id, historical[0]);
    }
  }
  const sharedIds = new Set(
    [...sharedHistoricalDetails.values()].map(({ detail }) => detail.id),
  );
  const allTemperatureDetails = rawTemperatureDetails
    .filter(({ detail }) => !sharedIds.has(detail.id))
    .map((item) => {
      const historical = sharedHistoricalDetails.get(item.detail.id);
      if (!historical) return { ...item, observations: [item] };
      const extraLines = [
        {
          kind: 'note' as const,
          label: labels.temperatureMultipleSources ?? '',
          value: labels.temperatureCombinedSources ?? '',
        },
        {
          kind: 'note' as const,
          label: labels.temperatureHistoricalSource ?? '',
          value: historical.detail.title,
        },
        ...historical.detail.lines.filter(
          (line) =>
            line.kind === 'note' &&
            line.label === (labels.historicalPeriod ?? ''),
        ),
      ];
      return {
        ...item,
        observations: [item, historical],
        detail: {
          ...item.detail,
          secondary: [
            item.detail.secondary,
            ...extraLines.map((line) =>
              line.label ? `${line.label} ${line.value}` : line.value,
            ),
          ]
            .filter(Boolean)
            .join(', '),
          screenReaderNotes: [
            ...(item.detail.screenReaderNotes ?? []),
            ...extraLines.map((line) =>
              line.label ? `${line.label}: ${line.value}` : line.value,
            ),
          ],
          lines: [...item.detail.lines, ...extraLines],
        },
      };
    });
  const temperatureDetails = temperatureVisible ? allTemperatureDetails : [];
  // Shared interactions never change the plotted series.
  const temperatureSteps = new Map<string, number>();
  // Semantic owners survive zoom even when their markers are outside the viewport.
  for (const event of events) {
    if (event.temperatureStep)
      temperatureSteps.set(
        `${event.temperatureStep.fromReadingId}:${event.temperatureStep.toReadingId}`,
        xPosition(event.instant ?? event.date),
      );
  }
  const temperatureConnections = buildTemperatureConnections(
    temperatureVisible && !resolvedTemperatureGeometry
      ? plottedTemperatures
      : [],
    temperatureSteps,
    locations,
    events,
  );
  const spanPath =
    temperatureVisible && resolvedTemperatureGeometry
      ? temperatureSpanPath(
          resolvedTemperatureGeometry.spans,
          xInstant,
          yTemperature,
        )
      : '';
  const temperatureBand = buildTemperatureBand(
    temperatureVisible && resolvedTemperatureGeometry
      ? resolvedTemperatureGeometry.connections.filter(
          ({ from, to, bridge }) =>
            from.zone_id === to.zone_id && !from.week && !to.week && !bridge,
        )
      : temperatureConnections.filter(({ bridge }) => !bridge),
    xPosition,
    yTemperature,
  );
  // A day joined to no neighbour keeps a small dot, as a single probe reading does.
  const connectedTemperatures =
    resolvedTemperatureGeometry?.connected ??
    new Set(temperatureConnections.flatMap(({ from, to }) => [from, to]));
  const temperatureCountByPosition = new Map<string, number>();
  for (const { x, y } of temperatureDetails) {
    const key = `${x}:${y}`;
    temperatureCountByPosition.set(
      key,
      (temperatureCountByPosition.get(key) ?? 0) + 1,
    );
  }
  const overlappingTemperatures = temperatureDetails.filter(
    ({ x, y }) => (temperatureCountByPosition.get(`${x}:${y}`) ?? 0) > 1,
  );
  const liveDetail = (detail: ActiveDetail | null) =>
    detail == null
      ? null
      : ([
          ...plottedReadingDetails,
          ...eventDetails,
          ...(temperatureEnabled ? temperatureDetails : []),
        ].find((item) => item.detail.id === detail.id)?.detail ?? null);
  // The picked diamond already shows its selection: its detail would cover
  // the curves it highlights, whether reached by mouse, touch or keyboard.
  const pickedDetailId =
    onPickEvent != null && pickedEventId != null
      ? `event-${pickedEventId}`
      : null;
  const unlessPicked = (detail: ActiveDetail | null) =>
    detail != null && detail.id === pickedDetailId ? null : detail;
  const focusReading = unlessPicked(liveDetail(focusedDetail));
  const pointerReading = unlessPicked(liveDetail(hoveredDetail));
  const visibleDetail = pointerIsTouch
    ? resolveChartDetail(pointerReading, focusReading)
    : resolveChartDetail(focusReading, pointerReading);
  const hasVisibleDetail = visibleDetail != null;
  useEffect(() => {
    if (!hasVisibleDetail) return;
    const view = canvasRef.current?.ownerDocument.defaultView;
    function dismiss(event: globalThis.KeyboardEvent) {
      if (event.key !== 'Escape') return;
      setHoveredDetail(null);
      setFocusedDetail(null);
    }
    view?.addEventListener('keydown', dismiss);
    return () => view?.removeEventListener('keydown', dismiss);
  }, [hasVisibleDetail]);
  const activeEventId =
    visibleDetail?.id.startsWith('event-') === true
      ? visibleDetail.id.slice('event-'.length)
      : null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: Report changes of the shown event only, not of the callback identity.
  useEffect(() => {
    onActiveEventChange?.(activeEventId);
  }, [activeEventId]);
  const hasTemperatureOverflow = temperatureDetails.some(
    ({ outsideScale }) => outsideScale,
  );
  const hitCandidates: ChartHitCandidate<ActiveDetail>[] = [
    ...plottedReadingDetails.map(({ detail, measurement, x }) => {
      const ys: number[] = [];
      if (visibleSeries.polyps) ys.push(yCount(measurement.polypCount));
      if (visibleSeries.ephyrae && measurement.ephyraeCount != null)
        ys.push(yCount(measurement.ephyraeCount));
      return { item: detail, x, ys, kind: 'record' as const };
    }),
    ...eventDetails.map(({ event, x, detail }) => ({
      item: detail,
      x,
      ys:
        event.kind === 'subculture'
          ? [
              padding.top +
                (pickLanes.get(String(event.id)) ?? 0) * PICK_LANE_OFFSET +
                6,
            ]
          : [],
      kind:
        event.kind === 'subculture' ? ('diamond' as const) : ('event' as const),
    })),
    ...(temperatureEnabled
      ? temperatureDetails.map(({ detail, x, y }) => ({
          item: detail,
          x,
          ys: [y],
          kind: 'temperature' as const,
        }))
      : []),
  ];

  function pointerToSvg(
    svg: SVGSVGElement,
    clientX: number,
    clientY: number,
  ): { x: number; y: number } | null {
    const matrix = svg.getScreenCTM();
    if (matrix) {
      try {
        const point = svg.createSVGPoint();
        point.x = clientX;
        point.y = clientY;
        const local = point.matrixTransform(matrix.inverse());
        return { x: local.x, y: local.y };
      } catch {
        // Fallback when CTM cannot be inverted.
      }
    }
    const bounds = svg.getBoundingClientRect();
    if (bounds.width <= 0 || bounds.height <= 0) return null;
    return {
      x: ((clientX - bounds.left) / bounds.width) * width,
      y: ((clientY - bounds.top) / bounds.height) * countHeight,
    };
  }

  function resolvePointerDetail(
    svg: SVGSVGElement,
    clientX: number,
    clientY: number,
    target: EventTarget | null,
  ): ActiveDetail | null {
    if (target instanceof Element) {
      const eventNode = target.closest<SVGGElement>('.bio-trend-event');
      const eventDetailId = eventNode?.dataset.detailId;
      if (eventDetailId) {
        return (
          eventDetails.find(({ detail }) => detail.id === eventDetailId)
            ?.detail ?? null
        );
      }
    }
    const coords = pointerToSvg(svg, clientX, clientY);
    if (!coords) return null;
    if (
      coords.x < padding.left - 8 ||
      coords.x > width - padding.right + 8 ||
      coords.y < 0 ||
      coords.y > countHeight - padding.bottom + 8
    ) {
      return null;
    }
    return findNearestChartItem(coords, hitCandidates, { plotTop });
  }

  function handleSvgPointerDown(event: ReactPointerEvent<SVGSVGElement>) {
    const isTouch =
      event.pointerType === 'touch' || event.pointerType === 'pen';
    setPointerIsTouch(isTouch);
    if (!isTouch) return;
    setFocusedDetail(null);
    if (!pointerIsTouch) setHoveredDetail(null);
    if (
      event.target instanceof Element &&
      event.target.closest('.bio-trend-event-pick') != null
    ) {
      setHoveredDetail(null);
      pickTouchRef.current = true;
      touchGestureRef.current = null;
      return;
    }
    touchGestureRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      sliding: false,
    };
  }

  function handleSvgPointerMove(event: ReactPointerEvent<SVGSVGElement>) {
    if (event.pointerType === 'mouse') {
      setPointerIsTouch(false);
      const next = resolvePointerDetail(
        event.currentTarget,
        event.clientX,
        event.clientY,
        event.target instanceof Element &&
          event.target.closest('.bio-trend-event.is-subculture')
          ? event.target
          : null,
      );
      setHoveredDetail((current) =>
        current?.id === next?.id ? current : next,
      );
      return;
    }
    const gesture = touchGestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    const dx = Math.abs(event.clientX - gesture.startX);
    const dy = Math.abs(event.clientY - gesture.startY);
    if (!gesture.sliding) {
      if (dy > dx && dy >= 6) return;
      if (dx >= 6 && dx >= dy) gesture.sliding = true;
    }
    if (gesture.sliding) {
      const next = resolvePointerDetail(
        event.currentTarget,
        event.clientX,
        event.clientY,
        null,
      );
      if (next)
        setHoveredDetail((current) =>
          current?.id === next.id ? current : next,
        );
    }
  }

  function handleSvgPointerUp(event: ReactPointerEvent<SVGSVGElement>) {
    const gesture = touchGestureRef.current;
    touchGestureRef.current = null;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    if (gesture.sliding) return;
    const next = resolvePointerDetail(
      event.currentTarget,
      event.clientX,
      event.clientY,
      event.target,
    );
    if (next) {
      setHoveredDetail(next);
    } else {
      setHoveredDetail(null);
      setPointerIsTouch(false);
    }
  }

  function handleSvgPointerCancel(event: ReactPointerEvent<SVGSVGElement>) {
    if (touchGestureRef.current?.pointerId === event.pointerId) {
      touchGestureRef.current = null;
    }
  }

  function handleControlMouseLeave(event?: MouseEvent<SVGGElement>) {
    if (pointerIsTouch) return;
    const related = event?.relatedTarget;
    if (
      typeof Node !== 'undefined' &&
      related instanceof Node &&
      svgRef.current?.contains(related)
    )
      return;
    setHoveredDetail(null);
  }
  function handleMeasurementKey(
    event: KeyboardEvent<SVGGElement>,
    measurementIndex: number,
    series: 'measurement' | 'temperature' = 'measurement',
  ) {
    const details =
      series === 'temperature' ? temperatureDetails : plottedReadingDetails;
    if (event.key === 'Escape') {
      event.preventDefault();
      clearDetailTransients();
      return;
    }

    const targetIndex =
      event.key === 'ArrowLeft'
        ? measurementIndex - 1
        : event.key === 'ArrowRight'
          ? measurementIndex + 1
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? details.length - 1
              : null;
    if (targetIndex == null) return;

    event.preventDefault();
    const nextIndex = Math.max(0, Math.min(details.length - 1, targetIndex));
    const nextReading = details[nextIndex];
    if (!nextReading) return;
    event.currentTarget.ownerSVGElement
      ?.querySelector<SVGGElement>(`[data-${series}-index="${nextIndex}"]`)
      ?.focus();
  }

  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    const svg = svgRef.current;
    const panel = tooltipRef.current;
    if (!visibleDetail || !canvas || !svg || !panel) return;

    return watchChartReadingLabel(canvas, svg, panel, {
      x: visibleDetail.x,
      plotTop: plotTop - subcultureLaneHeight,
      axisBottom: countHeight,
    });
  });

  const readingLabelNode = visibleDetail ? (
    // biome-ignore lint/a11y/useSemanticElements: This named group contains reading details, not a set of form fields.
    <div
      id={`${chartId}-event-detail`}
      ref={tooltipRef}
      className={`bio-trend-tooltip ${styles.root}${compact ? ' is-compact' : ''}`}
      role="group"
      aria-label={visibleDetail.accessibleTitle ?? visibleDetail.title}
    >
      <div className="bio-trend-reading-primary">
        <strong className="bio-trend-reading-title">
          {visibleDetail.title}
        </strong>
        {visibleDetail.metrics?.map((metric, index) => (
          <span
            // biome-ignore lint/suspicious/noArrayIndexKey: Metrics are ordered display slots for a single reading.
            key={`${metric.kind}-${index}`}
            className={`bio-trend-reading-metric is-${metric.kind === 'subculture-range' ? 'polyps' : metric.kind}`}
          >
            {renderReadingMetric(metric)}
          </span>
        ))}
        {visibleDetail.hasEstimate && labels.estimated ? (
          <small className="bio-trend-reading-estimate">
            * {labels.estimated}
          </small>
        ) : null}
      </div>
      {!compact && visibleDetail.secondary ? (
        <div className="bio-trend-reading-secondary">
          {visibleDetail.secondary}
        </div>
      ) : null}
      {!compact && visibleDetail.note ? (
        <div className="bio-trend-reading-note">{visibleDetail.note}</div>
      ) : null}
      {compact && (visibleDetail.secondary || visibleDetail.note) ? (
        <span className="sr-only">
          {[visibleDetail.secondary, visibleDetail.note]
            .filter(Boolean)
            .join('. ')}
        </span>
      ) : null}
      {visibleDetail.screenReaderNotes?.length ? (
        <span className="sr-only">
          {visibleDetail.screenReaderNotes.join('. ')}
        </span>
      ) : null}
    </div>
  ) : null;
  const portalTarget =
    typeof document !== 'undefined' && document.body
      ? (canvasRef.current?.closest('[aria-modal="true"]') ?? document.body)
      : null;

  return (
    <div
      className={`bio-trend ${styles.root} ${palette.root}${compact ? ' is-compact' : ''}${compact && fitContent ? ` ${styles.fitContent}` : ''}${layout.responsive ? ' is-responsive' : ''}`}
    >
      <div ref={canvasRef} className="bio-trend-canvas">
        {/* biome-ignore lint/a11y/useSemanticElements: The SVG groups the named plot controls; a fieldset cannot replace the SVG root. */}
        <svg
          ref={svgRef}
          className={`bio-trend-svg${subcultureLaneHeight ? ' has-subculture-lane' : ''}`}
          viewBox={`0 0 ${width} ${countHeight}`}
          role="group"
          aria-label={labels.chartTitle}
          aria-hidden={placeholder ? true : undefined}
          onPointerDown={handleSvgPointerDown}
          onPointerMove={handleSvgPointerMove}
          onPointerUp={handleSvgPointerUp}
          onPointerCancel={handleSvgPointerCancel}
          onPointerLeave={(pointerEvent) => {
            if (pointerEvent.pointerType === 'mouse' && !pointerIsTouch)
              setHoveredDetail(null);
          }}
          onClick={() => {
            if (!pointerIsTouch) setHoveredDetail(null);
          }}
        >
          <defs>
            <clipPath id={`${chartId}-temperature-plot`}>
              {/* Clip time only: a reading on an axis bound keeps its full stroke. */}
              <rect
                x={padding.left}
                y={plotTop - TEMPERATURE_CLIP_BLEED}
                width={width - padding.right - padding.left}
                height={plotHeight + 2 * TEMPERATURE_CLIP_BLEED}
              />
            </clipPath>
          </defs>
          {temperatureEnabled ? (
            <g
              className="bio-trend-temperature-axis"
              aria-label={`${labels.temperature} (°C)`}
            >
              <line
                className="bio-trend-axis"
                x1={width - padding.right}
                x2={width - padding.right}
                y1={plotTop}
                y2={countHeight - padding.bottom}
              />
              {(temperatureTickStep
                ? temperatureTicks.filter(
                    (value) => value % temperatureTickStep === 0,
                  )
                : temperatureTicks
              ).map((value) => (
                <text
                  className="bio-trend-value-label"
                  key={value}
                  x={width - padding.right + 8}
                  y={yTemperature(value) + 4}
                >
                  {value} °C
                </text>
              ))}
            </g>
          ) : null}

          {timeTicks.map((tick) => (
            <g key={tick.date} className="bio-trend-time-tick">
              <line
                x1={tick.x}
                x2={tick.x}
                y1={plotTop}
                y2={countHeight - padding.bottom}
              />
              <text x={tick.x} y={countHeight - 9} textAnchor="middle">
                {tick.label}
              </text>
            </g>
          ))}

          {countTicks
            .filter((value) => value > 0 && value < maxCount)
            .map((value) => (
              <line
                key={value}
                className="bio-trend-grid"
                x1={padding.left}
                y1={yCount(value)}
                x2={width - padding.right}
                y2={yCount(value)}
              />
            ))}
          <line
            className="bio-trend-axis"
            x1={padding.left}
            y1={countHeight - padding.bottom}
            x2={width - padding.right}
            y2={countHeight - padding.bottom}
          />
          <line
            className="bio-trend-axis"
            x1={padding.left}
            y1={plotTop}
            x2={padding.left}
            y2={countHeight - padding.bottom}
          />

          {visibleDetail ? (
            <line
              className="bio-trend-reading-guide"
              x1={visibleDetail.x}
              x2={visibleDetail.x}
              y1={plotTop}
              y2={countHeight - padding.bottom}
            />
          ) : null}

          {visibleSeries.polyps &&
            polypSegments.map((segment) => (
              <path
                key={`polyps-${getTrendPointId(segment[0])}`}
                className="bio-trend-line is-polyps"
                d={countLine((point) => point.polypCount)(segment) ?? ''}
              />
            ))}
          {visibleSeries.polyps &&
            subcultureBridges.map((bridge) => (
              <line
                key={`subculture-bridge-${bridge.id}`}
                className="bio-trend-subculture-bridge"
                x1={xPosition(bridge.from.date)}
                y1={yCount(bridge.from.polypCount)}
                x2={xPosition(bridge.to.date)}
                y2={yCount(bridge.to.polypCount)}
              />
            ))}
          {visibleSeries.ephyrae &&
            measurementSegments.map((segment) => (
              <path
                key={`ephyrae-${getTrendPointId(segment[0])}`}
                className="bio-trend-line is-ephyrae"
                d={countLine((point) => point.ephyraeCount)(segment) ?? ''}
              />
            ))}

          {temperatureEnabled && temperatureBand ? (
            <path
              className="probe-series-band bio-trend-temperature-band"
              clipPath={`url(#${chartId}-temperature-plot)`}
              d={temperatureBand}
            />
          ) : null}
          {temperatureEnabled && spanPath ? (
            <path
              className="bio-trend-line is-temperature"
              clipPath={`url(#${chartId}-temperature-plot)`}
              d={spanPath}
            />
          ) : null}
          {temperatureEnabled &&
            !resolvedTemperatureGeometry &&
            temperatureConnections.map((connection, index) => {
              const { from, to } = connection;
              // Server movement steps and zone-change steps rise at the same
              // kind of instant: the movement marker itself.
              const stepX =
                connection.stepX ??
                (connection.stepDate != null
                  ? xPosition(connection.stepDate)
                  : undefined);
              const previous = temperatureConnections[index - 1],
                next = temperatureConnections[index + 1];
              const previousStep =
                previous?.to === from
                  ? (previous.stepX ??
                    (previous.stepDate != null
                      ? xPosition(previous.stepDate)
                      : undefined))
                  : undefined;
              const nextStep =
                next?.from === to
                  ? (next.stepX ??
                    (next.stepDate != null
                      ? xPosition(next.stepDate)
                      : undefined))
                  : undefined;
              const fromX = Math.max(
                xPosition(from.date),
                previousStep ?? -Infinity,
              );
              const toX = Math.min(xPosition(to.date), nextStep ?? Infinity);
              const fromY = yTemperature(from.average_temperature_c),
                toY = yTemperature(to.average_temperature_c);
              // Weekly anchors are conventional, not observed instants. Extend the
              // connector to its owner and bound neighboring connectors there too,
              // without moving samples or drawing a backwards scientific sequence.
              if (
                (stepX == null && fromX > toX) ||
                (stepX != null &&
                  ((previousStep != null && previousStep > stepX) ||
                    (nextStep != null && nextStep < stepX)))
              )
                return null;
              // A step line: each value holds horizontally, then rises at the
              // next reading, or at the movement date between two zones.
              const d =
                stepX == null
                  ? `M${fromX},${fromY}H${toX}V${toY}`
                  : `M${Math.min(fromX, stepX)},${fromY}H${stepX}V${toY}H${Math.max(toX, stepX)}`;
              return (
                <path
                  // biome-ignore lint/suspicious/noArrayIndexKey: Connectors are stateless drawing segments; coincident samples can share endpoint IDs.
                  key={index}
                  className="bio-trend-line is-temperature"
                  clipPath={`url(#${chartId}-temperature-plot)`}
                  d={d}
                />
              );
            })}

          {plottedReadingDetails.map(
            ({ detail, measurement, x }, measurementIndex) => {
              const isSelected = visibleDetail?.id === detail.id;
              return (
                // biome-ignore lint/a11y/useSemanticElements: HTML buttons cannot wrap these keyboard-operable SVG plot marks.
                <g
                  key={getTrendPointId(measurement)}
                  className={`bio-trend-measurement${'kind' in measurement ? ' is-subculture' : ''}${isSelected ? ' is-selected' : ''}`}
                  data-measurement-index={measurementIndex}
                  role="button"
                  tabIndex={0}
                  aria-label={`${detail.title}, ${detail.lines
                    .map(
                      (item) =>
                        `${item.label}: ${item.value}${item.range ? ` ${item.range}` : ''}`,
                    )
                    .join(', ')}`}
                  onClick={(clickEvent) => stopBackgroundDismiss(clickEvent)}
                  onMouseEnter={() => setHoveredDetail(detail)}
                  onMouseLeave={handleControlMouseLeave}
                  onFocus={() => setFocusedDetail(detail)}
                  onBlur={() => setFocusedDetail(null)}
                  onKeyDown={(keyEvent) =>
                    handleMeasurementKey(keyEvent, measurementIndex)
                  }
                >
                  {visibleSeries.polyps ? (
                    <circle
                      className={`bio-trend-dot is-polyps${visibleSeries.ephyrae && measurement.ephyraeCount != null && measurement.polypCount === measurement.ephyraeCount ? ' is-overlapping' : ''}`}
                      cx={x}
                      cy={yCount(measurement.polypCount)}
                      r={
                        measurement.polypCount === 0
                          ? layout.zeroRadius
                          : layout.pointRadius
                      }
                    />
                  ) : null}
                  {visibleSeries.ephyrae &&
                  measurement.ephyraeCount != null &&
                  layout.responsive ? (
                    <path
                      className="bio-trend-dot is-ephyrae"
                      d={buildDiamondPath(
                        x,
                        yCount(measurement.ephyraeCount),
                        isSelected
                          ? 4.6
                          : measurement.ephyraeCount === 0
                            ? layout.zeroRadius
                            : layout.pointRadius,
                      )}
                    />
                  ) : visibleSeries.ephyrae &&
                    measurement.ephyraeCount != null ? (
                    <circle
                      className={`bio-trend-dot is-ephyrae${measurement.ephyraeCount === 0 ? ' is-zero' : ''}${visibleSeries.polyps && measurement.polypCount === measurement.ephyraeCount ? ' is-overlapping' : ''}`}
                      cx={x}
                      cy={yCount(measurement.ephyraeCount)}
                      r={measurement.ephyraeCount === 0 ? 2.8 : 2.15}
                    />
                  ) : null}
                  <rect
                    className="bio-trend-hit-area"
                    x={pointHitAreas[measurementIndex].left}
                    y={plotTop}
                    width={pointHitAreas[measurementIndex].width}
                    height={plotHeight}
                  />
                </g>
              );
            },
          )}

          {/* Event targets must paint above full-height record targets at the same date. */}
          {eventDetails.map(({ event, x, detail, isDerived, eventTitle }) => {
            const isSubculture = event.kind === 'subculture';
            const isPickable = isSubculture && onPickEvent != null;
            const isSelected = visibleDetail?.id === detail.id;
            const description = detail.lines.length
              ? detail.lines
                  .map(({ label, value }) =>
                    label ? `${label}: ${value}` : value,
                  )
                  .join('. ')
              : detail.secondary;
            const pickOffset =
              (pickLanes.get(String(event.id)) ?? 0) * PICK_LANE_OFFSET;
            return (
              // biome-ignore lint/a11y/useSemanticElements: Keep the keyboard-operable event control in the SVG coordinate and focus order.
              <g
                key={event.id}
                ref={(marker) => {
                  if (marker) eventMarkerRefs.current.set(detail.id, marker);
                  else eventMarkerRefs.current.delete(detail.id);
                }}
                data-detail-id={detail.id}
                className={`bio-trend-event is-${isDerived ? 'location-change' : (event.kind ?? 'movement')}${isPickable && pickedEventId === String(event.id) ? ' is-picked' : ''}${isSelected ? ' is-selected' : ''}`}
                role="button"
                tabIndex={0}
                aria-label={detail.accessibleTitle ?? detail.title}
                aria-describedby={
                  description
                    ? `${chartId}-${detail.id}-description`
                    : undefined
                }
                aria-pressed={
                  isPickable ? pickedEventId === String(event.id) : undefined
                }
                transform={`translate(${x} ${isSubculture ? padding.top : plotTop})`}
                onPointerDown={(pointerEvent) => {
                  pickTouchRef.current =
                    isPickable &&
                    pointerEvent.pointerType !== 'mouse' &&
                    pointerEvent.target instanceof Element &&
                    pointerEvent.target.closest('.bio-trend-event-pick') !=
                      null;
                }}
                onClick={(clickEvent) => {
                  stopBackgroundDismiss(clickEvent);
                  pickTouchRef.current = false;
                  if (
                    isPickable &&
                    clickEvent.target instanceof Element &&
                    clickEvent.target.closest('.bio-trend-event-pick')
                  )
                    onPickEvent?.(String(event.id));
                }}
                onKeyDown={(keyEvent) => {
                  if (
                    isPickable &&
                    (keyEvent.key === 'Enter' || keyEvent.key === ' ')
                  ) {
                    keyEvent.preventDefault();
                    onPickEvent?.(String(event.id));
                    return;
                  }
                  handleDetailKey(keyEvent);
                }}
                onMouseEnter={() => {
                  if (!pickTouchRef.current) setHoveredDetail(detail);
                }}
                onMouseLeave={handleControlMouseLeave}
                onFocus={() => setFocusedDetail(detail)}
                onBlur={() => setFocusedDetail(null)}
              >
                {description ? (
                  <desc id={`${chartId}-${detail.id}-description`}>
                    {description}
                  </desc>
                ) : null}
                {!isSubculture ? (
                  <line
                    className="bio-trend-event-hit-area"
                    x1={0}
                    y1={0}
                    x2={0}
                    y2={plotHeight}
                  />
                ) : null}
                {event.intervalEnd ? (
                  <rect
                    className="bio-trend-event-interval"
                    pointerEvents="none"
                    x={
                      xPosition(
                        // biome-ignore lint/complexity/useMathMinMax: ISO dates are ordered as strings, not numbers.
                        (event.intervalStart ?? event.date) < start
                          ? start
                          : (event.intervalStart ?? event.date),
                      ) - x
                    }
                    y={0}
                    width={Math.max(
                      2,
                      xPosition(
                        // biome-ignore lint/complexity/useMathMinMax: ISO dates are ordered as strings, not numbers.
                        event.intervalEnd > end ? end : event.intervalEnd,
                      ) -
                        xPosition(
                          // biome-ignore lint/complexity/useMathMinMax: ISO dates are ordered as strings, not numbers.
                          (event.intervalStart ?? event.date) < start
                            ? start
                            : (event.intervalStart ?? event.date),
                        ),
                    )}
                    height={plotHeight}
                  />
                ) : null}
                {!isSubculture ? (
                  <line
                    className="bio-trend-event-line"
                    x1={0}
                    y1={0}
                    x2={0}
                    y2={plotHeight}
                  />
                ) : null}
                {isSubculture ? (
                  <path
                    d="M0 0 L6 6 L0 12 L-6 6 Z"
                    transform={
                      pickOffset ? `translate(0 ${pickOffset})` : undefined
                    }
                  />
                ) : null}
                {isSubculture ? (
                  // Touch-sized target around the diamond in the lane above the plot;
                  // two rows never overlap in Parente.
                  <rect
                    className={
                      isPickable
                        ? 'bio-trend-event-pick'
                        : 'bio-trend-event-hit-area'
                    }
                    x={-PICK_TARGET_WIDTH / 2}
                    y={hasSecondPickLane ? pickOffset - 4 : -6}
                    width={PICK_TARGET_WIDTH}
                    height={hasSecondPickLane ? PICK_LANE_OFFSET : 28}
                  />
                ) : null}
                {!isSubculture && labelledEventIds.has(detail.id) ? (
                  <text
                    className="bio-trend-event-label"
                    x={-plotHeight / 2}
                    y={-8}
                    textAnchor="middle"
                    transform="rotate(-90)"
                  >
                    {eventTitle.toLocaleUpperCase('fr-FR')}
                  </text>
                ) : null}
              </g>
            );
          })}

          {temperatureEnabled &&
            temperatureDetails.map(
              ({ detail, x, y, accessibleLabel, observations }, index) => (
                // biome-ignore lint/a11y/useSemanticElements: This SVG control keeps the reading, hit area, and keyboard focus together.
                <g
                  key={detail.id}
                  className={`bio-trend-temperature-point${visibleDetail?.id === detail.id ? ' is-selected' : ''}`}
                  role="button"
                  tabIndex={0}
                  data-temperature-index={index}
                  aria-describedby={
                    visibleDetail?.id === detail.id
                      ? `${chartId}-event-detail`
                      : undefined
                  }
                  aria-label={accessibleLabel}
                  onMouseEnter={() => setHoveredDetail(detail)}
                  onMouseLeave={handleControlMouseLeave}
                  onFocus={() => setFocusedDetail(detail)}
                  onBlur={() => setFocusedDetail(null)}
                  onClick={(event) => stopBackgroundDismiss(event)}
                  onKeyDown={(event) =>
                    handleMeasurementKey(event, index, 'temperature')
                  }
                >
                  {observations.map(
                    ({ point, detail: observationDetail, x, y }) => (
                      <g key={observationDetail.id}>
                        {point.week || observations.length === 1 ? (
                          // Week-only readings follow the probe-curve style: one
                          // dot at a shared anchor, and a visible dot only when
                          // isolated, a real zero, hovered, or focused.
                          <circle
                            className={`bio-trend-temperature-marker${connectedTemperatures.has(point) ? '' : ' is-isolated'}${point.average_temperature_c === 0 ? ' is-zero' : ''}`}
                            cx={x}
                            cy={y}
                            r={TEMPERATURE_MARKER_RADIUS}
                          />
                        ) : null}
                      </g>
                    ),
                  )}
                  <circle
                    className="bio-trend-temperature-hit"
                    cx={x}
                    cy={y}
                    r={layout.responsive ? 12 : 8}
                  />
                </g>
              ),
            )}

          {!plottedReadingDetails.length && !plottedTemperatures.length ? (
            <text
              className="bio-trend-empty"
              x={width / 2}
              y={plotTop + plotHeight / 2}
            >
              {labels.empty}
            </text>
          ) : null}

          <text
            className="bio-trend-label"
            x={padding.left}
            y={countHeight - 9}
          >
            {formatDisplayDate(start)}
          </text>
          <text
            className="bio-trend-label is-end"
            x={width - padding.right}
            y={countHeight - 9}
          >
            {formatDisplayDate(end)}
          </text>
          {countTicks.map((value) => (
            <text
              key={value}
              className="bio-trend-y-label bio-trend-value-label"
              x={padding.left - 8}
              y={yCount(value) + 4}
            >
              {value}
            </text>
          ))}
        </svg>
        {placeholder}
      </div>

      {readingLabelNode
        ? portalTarget
          ? createPortal(readingLabelNode, portalTarget)
          : readingLabelNode
        : null}

      {series == null ? (
        <>
          {/* biome-ignore lint/a11y/useSemanticElements: These are chart visibility controls, not a fieldset in a form. */}
          <div
            className="bio-trend-legend bio-trend-legend--footer"
            aria-hidden={placeholder ? true : undefined}
            role="group"
            aria-label={labels.chartTitle}
          >
            <button
              type="button"
              className={`is-polyps${visibleSeries.polyps ? '' : ' is-hidden'}`}
              aria-pressed={visibleSeries.polyps}
              onClick={() =>
                setVisibleSeries((current) =>
                  toggleChartSeries(current, 'polyps'),
                )
              }
            >
              {labels.polyps}
            </button>
            <button
              type="button"
              className={`is-ephyrae${visibleSeries.ephyrae ? '' : ' is-hidden'}`}
              aria-pressed={visibleSeries.ephyrae}
              onClick={() =>
                setVisibleSeries((current) =>
                  toggleChartSeries(current, 'ephyrae'),
                )
              }
            >
              {labels.ephyrae}
            </button>
            {placeholder || loadedEvents.some(isMovementMarker) ? (
              <button
                type="button"
                className={`is-movements${movementsVisible ? '' : ' is-hidden'}`}
                aria-pressed={movementsVisible}
                onClick={toggleMovementVisibility}
              >
                {labels.movements}
              </button>
            ) : null}
            {temperatureEnabled ? (
              <button
                type="button"
                className={`is-temperature${temperatureVisible ? '' : ' is-hidden'}`}
                aria-pressed={temperatureVisible}
                onClick={() => {
                  setTemperatureVisible((current) => !current);
                  const keepOtherSeries = (current: ActiveDetail | null) =>
                    current?.id.startsWith('temperature-') ? null : current;
                  setHoveredDetail(keepOtherSeries);
                  setFocusedDetail(keepOtherSeries);
                }}
              >
                {labels.temperature} (°C)
              </button>
            ) : null}

            {(polypStates.length > 0 ||
              loadedEvents.some((event) => event.kind === 'subculture')) &&
            labels.subculture ? (
              <span className="is-subculture">
                <svg
                  className="bio-trend-legend-diamond"
                  viewBox="0 0 12 12"
                  aria-hidden="true"
                >
                  <path d="M6 1L11 6L6 11L1 6Z" />
                </svg>
                {labels.subculture}
              </span>
            ) : null}
            {temperatureEnabled ? (
              <div className="bio-trend-series-feedback">
                {temperatureStatus}
                {hasTemperatureOverflow ? (
                  <span className="bio-trend-temperature-overflow-note">
                    {labels.temperatureOutsideScale}
                  </span>
                ) : null}
              </div>
            ) : null}
          </div>
        </>
      ) : null}
      {temperatureEnabled && overlappingTemperatures.length > 0 ? (
        // biome-ignore lint/a11y/useSemanticElements: These buttons select plotted readings, not form values.
        <div
          className="bio-trend-event-list"
          role="group"
          aria-label={labels.temperature}
        >
          {overlappingTemperatures.map(
            ({
              detail,
              point,
              accessibleLabel,
              temperatureValue,
              temperatureRange,
            }) => (
              <button
                key={detail.id}
                type="button"
                className="bio-trend-event-choice is-temperature"
                aria-label={
                  isDailyTemperature(point) ? accessibleLabel : undefined
                }
                onClick={() => setHoveredDetail(detail)}
                onFocus={() => setFocusedDetail(detail)}
                onBlur={() => setFocusedDetail(null)}
                onMouseEnter={() => setHoveredDetail(detail)}
                onMouseLeave={() => setHoveredDetail(null)}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    event.preventDefault();
                    clearDetailTransients();
                  }
                }}
              >
                <span>
                  {detail.title} —{' '}
                  {isDailyTemperature(point) ? (
                    <>
                      {temperatureValue}
                      {temperatureRange ? (
                        <small className="chart-temperature-range">
                          {' '}
                          {temperatureRange}
                        </small>
                      ) : null}
                    </>
                  ) : (
                    `${temperatureValue} °C`
                  )}
                </span>
                <small>
                  {point.week ? labels.historicalTemperature : point.zone_name}
                </small>
              </button>
            ),
          )}
        </div>
      ) : null}
    </div>
  );
}

function fillReadingTemplate(template: string, values: Record<string, string>) {
  return template.replace(/\{(\w+)\}/g, (_, key: string) => values[key] ?? '');
}

function resolveReadingCopy(labels: TrendLabels) {
  const isFr =
    labels.temperatureLocale?.startsWith('fr') ||
    labels.polyps.toLowerCase() === 'polypes';
  const polypsWord = labels.polyps.toLocaleLowerCase(
    labels.temperatureLocale || undefined,
  );
  const ephyraeWord = labels.ephyrae.toLocaleLowerCase(
    labels.temperatureLocale || undefined,
  );
  return {
    polypsCount: labels.polypsCount ?? `{count} ${polypsWord}`,
    ephyraeCount: labels.ephyraeCount ?? `{count} ${ephyraeWord}`,
    movementOn:
      labels.movementOn ??
      (isFr
        ? 'Déplacement du {date}'
        : `${labels.movement || 'Move'} on {date}`),
    subcultureOn:
      labels.subcultureOn ??
      (isFr
        ? 'Repiquage du {date}'
        : `${labels.subculture || 'Transplant'} on {date}`),
    subcultureRange:
      labels.subcultureRange ?? `{before} → {after} ${polypsWord}`,
    subcultureDaughter:
      labels.subcultureDaughter ??
      (isFr ? '{count} vers {code}' : '{count} to {code}'),
    subcultureDaughterUnknown:
      labels.subcultureDaughterUnknown ??
      (isFr ? 'Nombre inconnu vers {code}' : 'Unknown count to {code}'),
    subcultureFromParent:
      labels.subcultureFromParent ??
      (isFr ? 'Repiquage depuis {box}' : 'Transplant from {box}'),
    deactivationOn:
      labels.deactivationOn ??
      (isFr ? 'Désactivation du {date}' : 'Deactivation on {date}'),
    reactivationOn:
      labels.reactivationOn ??
      (isFr ? 'Réactivation du {date}' : 'Reactivation on {date}'),
    historicalMovement: labels.historicalMovement,
  };
}

function renderReadingTemplate(
  template: string,
  token: string,
  valueNode: ReactNode,
) {
  const index = template.indexOf(token);
  if (index === -1) return valueNode;
  const before = template.slice(0, index);
  const after = template.slice(index + token.length);
  return (
    <>
      {before ? <span className="bio-trend-reading-unit">{before}</span> : null}
      {valueNode}
      {after ? <span className="bio-trend-reading-unit">{after}</span> : null}
    </>
  );
}

function renderReadingMetric(metric: ReadingMetric) {
  if (metric.kind === 'subculture-range') {
    const beforeIndex = metric.template.indexOf('{before}');
    const afterIndex = metric.template.indexOf('{after}');
    if (beforeIndex !== -1 && afterIndex !== -1 && beforeIndex < afterIndex) {
      const start = metric.template.slice(0, beforeIndex);
      const middle = metric.template.slice(
        beforeIndex + '{before}'.length,
        afterIndex,
      );
      const end = metric.template.slice(afterIndex + '{after}'.length);
      return (
        <>
          {start ? (
            <span className="bio-trend-reading-unit">{start}</span>
          ) : null}
          <strong className="bio-trend-reading-value">{metric.before}</strong>
          {middle ? (
            <span className="bio-trend-reading-unit">{middle}</span>
          ) : null}
          <strong className="bio-trend-reading-value">{metric.after}</strong>
          {end ? <span className="bio-trend-reading-unit">{end}</span> : null}
        </>
      );
    }
    return (
      <>
        <strong className="bio-trend-reading-value">{metric.before}</strong>
        <span className="bio-trend-reading-unit"> → </span>
        <strong className="bio-trend-reading-value">{metric.after}</strong>
      </>
    );
  }
  const valueNode = (
    <strong className="bio-trend-reading-value">{metric.value}</strong>
  );
  if (metric.template) {
    return renderReadingTemplate(metric.template, '{count}', valueNode);
  }
  return (
    <>
      {metric.prefix ? (
        <span className="bio-trend-reading-unit">{metric.prefix} </span>
      ) : null}
      {valueNode}
      {metric.unit ? (
        <span className="bio-trend-reading-unit"> {metric.unit}</span>
      ) : null}
      {metric.range ? (
        <small className="chart-temperature-range"> {metric.range}</small>
      ) : null}
    </>
  );
}

function formatSubcultureSecondary(
  subculture: TrendSubcultureInfo | undefined,
  readingCopy: ReturnType<typeof resolveReadingCopy>,
  fallbackDetail?: string,
  fallbackLines?: ReadonlyArray<{ label: string; value: string }>,
) {
  if (subculture?.daughters.length) {
    return subculture.daughters
      .map((daughter) =>
        daughter.allocatedPolyps != null
          ? fillReadingTemplate(readingCopy.subcultureDaughter, {
              count: String(daughter.allocatedPolyps),
              code: daughter.code,
            })
          : fillReadingTemplate(readingCopy.subcultureDaughterUnknown, {
              code: daughter.code,
            }),
      )
      .join(', ');
  }
  if (subculture?.parentCode) {
    return fillReadingTemplate(readingCopy.subcultureFromParent, {
      box: subculture.parentCode,
    });
  }
  if (fallbackDetail) return fallbackDetail;
  if (fallbackLines?.length) {
    return fallbackLines
      .map((item) => (item.label ? `${item.label}: ${item.value}` : item.value))
      .join(', ');
  }
  return undefined;
}

function buildEventReadingDetail(
  event: TrendEvent,
  x: number,
  width: number,
  plotTop: number,
  eventTitle: string,
  labels: TrendLabels,
  readingCopy: ReturnType<typeof resolveReadingCopy>,
): ActiveDetail {
  const dateText = formatDisplayDate(event.date);
  const route = event.detail?.replace(/ -> /g, ' → ');
  const lines: DetailLine[] =
    event.detailLines?.map((item) => ({
      ...item,
      kind: 'allocation' as const,
    })) ??
    (route
      ? [
          {
            kind: 'location' as const,
            label: labels.location,
            value: route,
          },
        ]
      : []);
  const accessibleTitle = `${eventTitle} - ${formatEventDate(event)}`;

  if (event.kind === 'subculture') {
    const metrics: ReadingMetric[] = [];
    if (event.subculture?.before != null && event.subculture?.after != null) {
      metrics.push({
        kind: 'subculture-range',
        before: String(event.subculture.before),
        after: String(event.subculture.after),
        template: readingCopy.subcultureRange,
      });
    } else if (
      event.subculture?.parentCode &&
      event.subculture.allocatedPolyps != null
    ) {
      metrics.push({
        kind: 'polyps',
        value: String(event.subculture.allocatedPolyps),
        template: readingCopy.polypsCount,
      });
    }
    const secondary = formatSubcultureSecondary(
      event.subculture,
      readingCopy,
      route,
      event.detailLines,
    );
    return {
      id: `event-${event.id}`,
      date: event.date,
      x,
      left: (x / width) * 100,
      top: plotTop + 6,
      title: fillReadingTemplate(readingCopy.subcultureOn, { date: dateText }),
      accessibleTitle,
      metrics,
      secondary,
      lines,
    };
  }

  if (event.kind === 'deactivation') {
    return {
      id: `event-${event.id}`,
      date: event.date,
      x,
      left: (x / width) * 100,
      top: plotTop + 6,
      title: fillReadingTemplate(readingCopy.deactivationOn, {
        date: dateText,
      }),
      accessibleTitle,
      secondary: route,
      lines,
    };
  }

  if (event.kind === 'reactivation') {
    return {
      id: `event-${event.id}`,
      date: event.date,
      x,
      left: (x / width) * 100,
      top: plotTop + 6,
      title: fillReadingTemplate(readingCopy.reactivationOn, {
        date: dateText,
      }),
      accessibleTitle,
      secondary: route,
      lines,
    };
  }

  if (event.kind === 'historical_reconstruction') {
    return {
      id: `event-${event.id}`,
      date: event.date,
      x,
      left: (x / width) * 100,
      top: plotTop + 6,
      title: event.temporalLabel
        ? `${eventTitle}, ${event.temporalLabel}`
        : eventTitle,
      accessibleTitle,
      secondary: route,
      screenReaderNotes: event.detailLines?.map((item) =>
        item.label ? `${item.label}: ${item.value}` : item.value,
      ),
      lines,
    };
  }

  if (event.kind === 'historical_movement') {
    return {
      id: `event-${event.id}`,
      date: event.date,
      x,
      left: (x / width) * 100,
      top: plotTop + 6,
      title: `${readingCopy.historicalMovement ?? eventTitle}, ${event.temporalLabel ?? dateText}`,
      accessibleTitle,
      secondary: route,
      screenReaderNotes: event.temporalLabel
        ? [event.temporalLabel]
        : undefined,
      lines,
    };
  }

  return {
    id: `event-${event.id}`,
    date: event.date,
    x,
    left: (x / width) * 100,
    top: plotTop + 6,
    title: fillReadingTemplate(readingCopy.movementOn, { date: dateText }),
    accessibleTitle,
    secondary: route,
    lines,
  };
}

function buildMeasurementReadingDetail(
  measurement: TrendPoint,
  x: number,
  width: number,
  topY: number,
  labels: TrendLabels,
  locations: TrendLocation[],
  readingCopy: ReturnType<typeof resolveReadingCopy>,
): ActiveDetail {
  const periodTemperature =
    'kind' in measurement
      ? undefined
      : formatPeriodTemperature(
          measurement.periodTemperature,
          labels.temperatureLocale,
        );
  const lines = buildMeasurementDetailLines(
    measurement,
    labels,
    locations,
    undefined,
    periodTemperature,
  );
  const dateText = formatDisplayDate(measurement.date);
  const hasEstimate =
    measurement.polypCountEstimated === true ||
    (!('kind' in measurement) && measurement.ephyraeCountEstimated === true);

  if ('kind' in measurement) {
    const metrics: ReadingMetric[] = [];
    if (
      measurement.subculture?.before != null &&
      measurement.subculture?.after != null
    ) {
      metrics.push({
        kind: 'subculture-range',
        before: String(measurement.subculture.before),
        after: String(measurement.subculture.after),
        template: readingCopy.subcultureRange,
      });
    } else if (measurement.kind === 'subculture_initialization') {
      metrics.push({
        kind: 'polyps',
        value: `${measurement.polypCount}${measurement.polypCountEstimated === true ? '*' : ''}`,
        template: readingCopy.polypsCount,
      });
    }
    const secondary = formatSubcultureSecondary(
      measurement.subculture,
      readingCopy,
      undefined,
      measurement.detailLines,
    );
    return {
      id: getTrendPointId(measurement),
      date: measurement.date,
      x,
      left: (x / width) * 100,
      top: topY,
      title: fillReadingTemplate(readingCopy.subcultureOn, { date: dateText }),
      accessibleTitle: `${measurement.title} - ${dateText}`,
      metrics,
      secondary,
      note: measurement.note?.trim() || undefined,
      lines,
      hasEstimate,
    };
  }

  const metrics: ReadingMetric[] = [];
  const polypText = `${measurement.polypCount}${measurement.polypCountEstimated === true ? '*' : ''}`;
  if (measurement.isInitial && labels.initialMeasurement) {
    metrics.push({
      kind: 'polyps',
      prefix: labels.initialMeasurement,
      value: polypText,
    });
  } else {
    metrics.push({
      kind: 'polyps',
      value: polypText,
      template: readingCopy.polypsCount,
    });
  }
  if (measurement.ephyraeCount != null) {
    const ephyraeText = `${measurement.ephyraeCount}${measurement.ephyraeCountEstimated === true ? '*' : ''}`;
    metrics.push({
      kind: 'ephyrae',
      value: ephyraeText,
      template: readingCopy.ephyraeCount,
    });
  }
  const screenReaderNotes: string[] = [];
  if (periodTemperature) {
    metrics.push({
      kind: 'temperature',
      value: periodTemperature.value,
    });
    if (labels.temperatureSincePreviousRecord) {
      screenReaderNotes.push(
        `${labels.temperatureSincePreviousRecord}: ${periodTemperature.value}${periodTemperature.range ? ` ${periodTemperature.range}` : ''}`,
      );
    } else if (periodTemperature.range) {
      screenReaderNotes.push(periodTemperature.range);
    }
  }
  const salinityLine = lines.find((item) => item.kind === 'salinity');
  if (salinityLine) {
    metrics.push({
      kind: 'salinity',
      value: salinityLine.value,
      unit: 'PSU',
    });
  }
  const locationLine = lines.find((item) => item.kind === 'location');
  const userLine = lines.find((item) => item.kind === 'user');
  if (measurement.isInitial && labels.initialObservedBy && userLine) {
    screenReaderNotes.push(`${labels.initialObservedBy}: ${userLine.value}`);
  }
  const secondary = [locationLine?.value, userLine?.value]
    .filter(Boolean)
    .join(', ');

  return {
    id: getTrendPointId(measurement),
    date: measurement.date,
    x,
    left: (x / width) * 100,
    top: topY,
    title: dateText,
    metrics,
    secondary: secondary || undefined,
    note: measurement.note?.trim() || undefined,
    screenReaderNotes: screenReaderNotes.length ? screenReaderNotes : undefined,
    lines,
    hasEstimate,
  };
}

function buildMeasurementDetailLines(
  measurement: TrendPoint,
  labels: TrendLabels,
  locations: TrendLocation[],
  knownLocationName?: string,
  periodTemperature?: FormattedPeriodTemperature | null,
): DetailLine[] {
  const sourceLocations =
    'kind' in measurement ? null : measurement.environmentLocations;
  const locationName =
    sourceLocations != null
      ? findSourceChartLocationAtDate(sourceLocations, measurement.date)
      : (knownLocationName ??
        findChartLocationAtDate(locations, measurement.date));
  const lines: DetailLine[] =
    'kind' in measurement
      ? [
          {
            kind: 'polyps',
            label: labels.polyps,
            value: `${measurement.polypCount}${measurement.polypCountEstimated === true ? '*' : ''}`,
          },
          ...(measurement.detailLines ?? []).map((item) => ({
            ...item,
            kind: 'allocation' as const,
          })),
        ]
      : chartBiologicalValues(measurement, labels);

  // The bonus initial count is the first point: label its count line as the
  // initial count instead of an ordinary polyp reading.
  if (
    !('kind' in measurement) &&
    measurement.isInitial &&
    labels.initialMeasurement &&
    lines.length > 0
  ) {
    lines[0] = { ...lines[0], label: labels.initialMeasurement };
  }

  // The period temperature belongs to the record, never to a transplant event.
  if (periodTemperature && labels.temperatureSincePreviousRecord) {
    lines.push({
      kind: 'temperature',
      label: labels.temperatureSincePreviousRecord,
      value: periodTemperature.value,
      range: periodTemperature.range,
    });
  }

  if (locationName) {
    lines.push({
      kind: 'location',
      label:
        sourceLocations != null
          ? (labels.sourceLocation ?? labels.location)
          : labels.location,
      value: locationName,
    });
  }

  if (labels.enteredBy) {
    const userLabel =
      !('kind' in measurement) &&
      measurement.isInitial &&
      labels.initialObservedBy
        ? labels.initialObservedBy
        : labels.enteredBy;
    lines.push({
      kind: 'user',
      label: userLabel,
      value:
        formatReadableUserIdentity(measurement.user_identity) ||
        labels.historicalUser ||
        '—',
    });
  }

  if (labels.observation && measurement.note?.trim()) {
    lines.push({
      kind: 'note',
      label: labels.observation,
      value: measurement.note.trim(),
    });
  }

  return lines;
}

export function resolveChartLayout(
  compact: boolean,
  availableWidth = 0,
  responsive = false,
) {
  return {
    responsive,
    width:
      responsive && availableWidth > 0 ? availableWidth : compact ? 640 : 860,
    countHeight: compact ? 238 : 260,
    pointRadius: responsive ? 3 : 2.15,
    zeroRadius: responsive ? 3.4 : 2.8,
  };
}

export function buildDiamondPath(x: number, y: number, radius: number) {
  return `M${x} ${y - radius} L${x + radius} ${y} L${x} ${y + radius} L${x - radius} ${y} Z`;
}

export type SubcultureBridge = {
  id: string;
  from: TrendPoint;
  to: TrendPolypState;
};

/**
 * Split the solid polyp curve at lifecycle gaps and right before each parent
 * subculture after-point. Only when both counts around a subculture are known
 * (0 is a value) does a thin dashed bridge join the count before and after.
 */
export function buildPolypCurveGeometry(
  points: TrendPoint[],
  lifecycleGaps: readonly LifecycleGap[] = [],
): { segments: TrendPoint[][]; bridges: SubcultureBridge[] } {
  const segments: TrendPoint[][] = [];
  const bridges: SubcultureBridge[] = [];
  const instant = (date: string) =>
    new Date(`${date.slice(0, 10)}T00:00:00`).getTime();
  points.forEach((point, index) => {
    const previous = points[index - 1];
    const hasLifecycleGap =
      previous != null &&
      lifecycleGaps.some(
        (gap) =>
          gap.start < instant(point.date) && gap.end > instant(previous.date),
      );
    const isParentSubculture = 'kind' in point && point.kind === 'subculture';
    if (isParentSubculture) {
      const before = point.polypCountBefore ?? point.subculture?.before;
      if (
        before != null &&
        Number.isFinite(before) &&
        Number.isFinite(point.polypCount)
      ) {
        const snapshot = { ...point, polypCount: before };
        // The before snapshot is a curve endpoint, not an extra record control.
        if (
          previous &&
          !hasLifecycleGap &&
          (previous.date !== snapshot.date || previous.polypCount !== before)
        ) {
          segments[segments.length - 1].push(snapshot);
        }
        bridges.push({ id: getTrendPointId(point), from: snapshot, to: point });
      }
    }
    if (!previous || hasLifecycleGap || isParentSubculture) {
      segments.push([]);
    }
    segments[segments.length - 1].push(point);
  });
  return { segments, bridges };
}

export function splitTrendPointsOnGaps(
  points: TrendPoint[],
  lifecycleGaps: readonly LifecycleGap[] = [],
): TrendPoint[][] {
  return buildPolypCurveGeometry(points, lifecycleGaps).segments;
}

export function buildMeasurementHitAreas(
  positions: number[],
  left: number,
  right: number,
  responsive: boolean,
) {
  return positions.map((x, index) => {
    const firstTie = positions.indexOf(x);
    const lastTie = positions.lastIndexOf(x);
    if (firstTie !== lastTie) {
      const radius = responsive ? 22 : 13;
      const start = responsive
        ? Math.max(
            left,
            x - radius,
            firstTie > 0 ? (positions[firstTie - 1] + x) / 2 : left,
          )
        : x - radius;
      const end = responsive
        ? Math.min(
            right,
            x + radius,
            lastTie + 1 < positions.length
              ? (x + positions[lastTie + 1]) / 2
              : right,
          )
        : x + radius;
      const width = Math.max(0, end - start) / (lastTie - firstTie + 1);
      return { left: start + (index - firstTie) * width, width };
    }
    if (!responsive) return { left: x - 13, width: 26 };
    // Partition dense readings at their midpoints rather than letting later
    // hit rectangles cover earlier readings. Keyboard access also keeps ties reachable.
    const start = Math.max(
      left,
      x - 22,
      index > 0 ? (positions[index - 1] + x) / 2 : left,
    );
    const end = Math.min(
      right,
      x + 22,
      index + 1 < positions.length ? (x + positions[index + 1]) / 2 : right,
    );
    return { left: start, width: Math.max(0, end - start) };
  });
}

export function buildGeometry(
  measurements: TrendMeasurement[],
  locations: TrendLocation[],
  events: TrendEvent[],
  startDate: string,
  endDate: string,
  compact: boolean,
  layout = resolveChartLayout(compact),
  polypStates: TrendPolypState[] = [],
  temperatures: TrendTemperature[] = [],
  temperatureEnabled = true,
  countMaximum?: number,
  pickableSubcultures = false,
) {
  const { width } = layout;
  const visibleTemperatures = temperatures.filter(
    (point) =>
      isTemperatureInRange(point, startDate, endDate) &&
      Number.isFinite(point.average_temperature_c),
  );
  const resolvedTemperatureGeometry = resolveTemperatureGeometry(
    visibleTemperatures,
    locations,
    events,
    startDate,
    endDate,
  );
  const anchors = resolvedTemperatureGeometry?.anchors;
  const plottedTemperatures = anchors
    ? visibleTemperatures
        .filter((point) => anchors.has(point))
        .sort(
          (left, right) =>
            (anchors.get(left) ?? 0) - (anchors.get(right) ?? 0) ||
            temperaturePointId(left).localeCompare(temperaturePointId(right)),
        )
    : visibleTemperatures
        .map((point) =>
          point.week
            ? { ...point, date: clampChartDate(point.date, startDate, endDate) }
            : point,
        )
        .sort(
          (left, right) =>
            left.date.localeCompare(right.date) ||
            temperaturePointId(left).localeCompare(temperaturePointId(right)),
        );
  const padding = layout.responsive
    ? { top: 8, right: 12, bottom: 34, left: 44 }
    : compact
      ? { top: 6, right: 22, bottom: 34, left: 44 }
      : { top: 8, right: 26, bottom: 34, left: 44 };
  if (temperatureEnabled) padding.right = 62;
  const start = normalizeDate(startDate);
  const requestedEnd = normalizeDate(endDate);
  const end = requestedEnd <= start ? addDays(start, 1) : requestedEnd;
  const startText = toDateString(start);
  const endText = toDateString(end);
  const plottedMeasurements: TrendPoint[] = [...measurements, ...polypStates]
    .filter((point) => point.date >= startText && point.date <= endText)
    .sort(
      (left, right) =>
        left.date.localeCompare(right.date) ||
        (left.timelineOrder ?? 0) - (right.timelineOrder ?? 0),
    );
  const plottedEvents = [...events]
    .filter((event) =>
      event.intervalEnd
        ? (event.intervalStart ?? event.date) <= endText &&
          event.intervalEnd >= startText
        : isChartEventInRange(markerPosition(event), startText, endText),
    )
    .sort((left, right) => left.date.localeCompare(right.date));
  const xScale = scaleTime()
    .domain([start, end])
    .range([padding.left, width - padding.right]);
  const xPosition = (date: string) => xScale(normalizeDate(date));
  const xInstant = (time: number) => xScale(new Date(time));
  const measurementDates = [...measurements, ...polypStates]
    .map((measurement) => measurement.date)
    .sort();
  const latestMeasurementDate =
    measurementDates[measurementDates.length - 1] ?? '';
  const locationBands = buildLocationBands(
    locations,
    startText,
    endText,
    latestMeasurementDate,
    xPosition,
  );
  const subcultureDiamonds = plottedEvents.filter(
    (event) => event.kind === 'subculture',
  );
  // Pickable diamonds closer than one touch target alternate between two rows.
  const pickLanes = new Map<string, number>();
  if (pickableSubcultures) {
    const laneEnds = [-Infinity, -Infinity];
    for (const event of [...subcultureDiamonds].sort(
      (left, right) =>
        xPosition(markerPosition(left)) - xPosition(markerPosition(right)),
    )) {
      const x = xPosition(markerPosition(event));
      const lane =
        x - laneEnds[0] >= PICK_TARGET_WIDTH
          ? 0
          : x - laneEnds[1] >= PICK_TARGET_WIDTH
            ? 1
            : laneEnds[0] <= laneEnds[1]
              ? 0
              : 1;
      laneEnds[lane] = x;
      pickLanes.set(String(event.id), lane);
    }
  }
  const hasSecondPickLane = [...pickLanes.values()].includes(1);
  // Add a small lane above the plot only when the chart has a subculture diamond.
  const subcultureLaneHeight = subcultureDiamonds.length
    ? SUBCULTURE_LANE_HEIGHT + (hasSecondPickLane ? PICK_LANE_OFFSET : 0)
    : 0;
  const zoneBandHeight = 0;
  const zoneBandGap = 0;
  const plotTop =
    padding.top + subcultureLaneHeight + zoneBandHeight + zoneBandGap;
  const countHeight = layout.countHeight + subcultureLaneHeight;
  const plotHeight = countHeight - padding.bottom - plotTop;
  const chartAreaHeight = countHeight - padding.bottom - padding.top;
  const lifecycleGaps = resolveLifecycleGaps(locations, events);
  const { segments: polypSegments, bridges: subcultureBridges } =
    buildPolypCurveGeometry(plottedMeasurements, lifecycleGaps);
  const maxCount = countAxisMaximum(
    countMaximum == null
      ? [
          ...plottedMeasurements.flatMap((point) => [
            point.polypCount,
            point.ephyraeCount,
          ]),
          ...subcultureBridges.map(({ from }) => from.polypCount),
        ]
      : [countMaximum],
  );
  const yCount = scaleLinear()
    .domain([0, maxCount])
    .range([countHeight - padding.bottom, plotTop])
    .clamp(true);
  const countLine = (
    selector: (point: TrendPoint) => number | null | undefined,
  ) =>
    line<TrendPoint>()
      .defined((point) => selector(point) != null)
      .x((point) => xPosition(point.date))
      .y((point) => yCount(selector(point) ?? NaN));

  const temperatureDomain: [number, number] = [
    ...BIOLOGICAL_TEMPERATURE_DOMAIN,
  ];
  for (const point of plottedTemperatures) {
    temperatureDomain[0] = Math.min(
      temperatureDomain[0],
      point.average_temperature_c,
    );
    temperatureDomain[1] = Math.max(
      temperatureDomain[1],
      point.average_temperature_c,
    );
  }
  const yTemperature = scaleLinear()
    .domain(temperatureDomain)
    .range([countHeight - padding.bottom, plotTop]);
  const temperatureLine = line<TrendTemperature>()
    .x((point) => xPosition(point.date))
    .y((point) => yTemperature(point.average_temperature_c));
  // Counts are whole animals: never label a fractional tick.
  const countTicks = yCount
    .ticks(VALUE_AXIS_TICK_COUNT)
    .filter(Number.isInteger);
  const temperatureTicks =
    temperatureDomain[0] === 0 && temperatureDomain[1] === 40
      ? BIOLOGICAL_TEMPERATURE_TICKS
      : yTemperature.ticks(8);

  const timeTicks = buildTimeTicks(
    start,
    end,
    xPosition,
    padding,
    width,
    compact,
    layout.responsive,
  );
  const transitions = buildZoneTransitions(locationBands);
  // Persisted movements sit at their own date; they are never snapped to a period boundary.
  const explicitEventPoints = plottedEvents.map((event) => ({
    event,
    x: event.intervalEnd
      ? xPosition(clampChartDate(event.date, startText, endText))
      : resolvedTemperatureGeometry &&
          event.kind === 'movement' &&
          (event.instant ?? event.date).length > 10
        ? Math.max(
            padding.left,
            Math.min(
              width - padding.right,
              xInstant(Date.parse(event.instant ?? event.date)),
            ),
          )
        : xPosition(markerPosition(event)),
    coincidesWithBoundary:
      event.kind === 'movement' &&
      transitions.some((transition) =>
        isSameInstant(event.instant ?? event.date, transition.startsAt),
      ),
  }));
  // A derived boundary is dropped only when a persisted movement happened at the exact same instant.
  const generatedTransferPoints = transitions
    .filter(
      (transition) =>
        !explicitEventPoints.some(
          ({ event }) =>
            event.kind === 'movement' &&
            isSameInstant(event.instant ?? event.date, transition.startsAt),
        ),
    )
    .map(
      (
        transition,
      ): { event: TrendEvent; x: number; coincidesWithBoundary: boolean } => ({
        event: {
          id: `zone-transition-${transition.id}`,
          date: transition.date,
          ...(transition.startsAt.length > 10
            ? { instant: transition.startsAt }
            : {}),
          detail: `${transition.from} -> ${transition.to}`,
          kind: 'location_change' as const,
          title: '',
        },
        x: transition.x,
        coincidesWithBoundary: false,
      }),
    );

  return {
    countHeight,
    countLine,
    countTicks,
    chartAreaHeight,
    end: endText,
    eventPoints: [...explicitEventPoints, ...generatedTransferPoints].sort(
      (left, right) =>
        left.x - right.x ||
        Number(right.event.kind === 'location_change') -
          Number(left.event.kind === 'location_change'),
    ),
    hasSecondPickLane,
    locationBands,
    hitAreas: buildMeasurementHitAreas(
      plottedMeasurements.map((point) => xPosition(point.date)),
      padding.left,
      width - padding.right,
      layout.responsive,
    ),
    maxCount,
    measurementSegments: splitMeasurementsOnGaps(
      plottedMeasurements.filter(
        (point): point is TrendMeasurement => !('kind' in point),
      ),
      lifecycleGaps,
    ),
    pickLanes,
    polypSegments,
    subcultureBridges,
    subcultureLaneHeight,
    padding,
    plotHeight,
    plotTop,
    plottedMeasurements,
    plottedTemperatures,
    resolvedTemperatureGeometry,
    xInstant,
    temperatureLine,
    temperatureTicks,
    yTemperature,
    start: startText,
    timeTicks,
    width,
    xPosition,
    yCount,
    zoneBandHeight,
  };
}

function buildTimeTicks(
  start: Date,
  end: Date,
  xPosition: (date: string) => number,
  padding: { left: number; right: number },
  width: number,
  compact: boolean,
  responsive = false,
): TimeTick[] {
  const candidates: Date[] = [];
  const cursor = new Date(start.getFullYear(), start.getMonth() + 1, 1);
  while (cursor < end) {
    candidates.push(new Date(cursor));
    cursor.setMonth(cursor.getMonth() + 1);
  }

  const edgeClearance = responsive ? 116 : compact ? 104 : 92;
  const maxTicks = responsive
    ? Math.max(
        1,
        Math.floor(
          (width - padding.left - padding.right - 2 * edgeClearance) / 88,
        ),
      )
    : compact
      ? 3
      : 6;
  const step = Math.max(1, Math.ceil(candidates.length / maxTicks));
  return candidates
    .filter((_, index) => index % step === 0)
    .map((date) => {
      const dateText = toDateString(date);
      return {
        date: dateText,
        label: `${String(date.getMonth() + 1).padStart(2, '0')}/${date.getFullYear()}`,
        x: xPosition(dateText),
      };
    })
    .filter(
      (tick) =>
        tick.x >= padding.left + edgeClearance &&
        tick.x <= width - padding.right - edgeClearance,
    );
}

function buildLocationBands(
  locations: TrendLocation[],
  startDate: string,
  endDate: string,
  latestMeasurementDate: string,
  xPosition: (date: string) => number,
): LocationBand[] {
  return resolveChartLocationPeriods(locations, endDate, latestMeasurementDate)
    .filter(
      (location) =>
        location.startDate <= endDate && location.endDate >= startDate,
    )
    .map((location) => {
      const clippedStart =
        location.startDate < startDate ? startDate : location.startDate;
      const clippedEnd =
        location.endDate > endDate ? endDate : location.endDate;
      const x1 = xPosition(clippedStart);
      const x2 = xPosition(clippedEnd);
      return {
        endDate: clippedEnd,
        id: location.id,
        name: location.name,
        startsAt: location.startsAt,
        startDate: clippedStart,
        width: Math.max(2, x2 - x1),
        x1,
      };
    });
}

function buildZoneTransitions(locationBands: LocationBand[]) {
  return locationBands.flatMap((band, index) => {
    const previousBand = locationBands[index - 1];
    if (
      !previousBand ||
      previousBand.name === band.name ||
      daysBetween(previousBand.endDate, band.startDate) > 1
    )
      return [];

    return [
      {
        date: band.startDate,
        from: previousBand.name,
        id: `${previousBand.id}-${band.id}`,
        startsAt: band.startsAt,
        to: band.name,
        x: band.x1,
      },
    ];
  });
}

function markerPosition(event: TrendEvent) {
  return event.displayDateOnly ? event.date : (event.instant ?? event.date);
}

export function formatEventDate(event: TrendEvent) {
  if (event.temporalLabel) return event.temporalLabel;
  const instant = markerPosition(event);
  if (instant.length <= 10 || Number.isNaN(Date.parse(instant)))
    return formatDisplayDate(event.date);
  // Keep the localized date convention and show the exact UTC time, including supplied precision.
  const utc = new Date(instant).toISOString();
  const time = utc
    .slice(11)
    .replace(/\.000Z$/, 'Z')
    .replace(/Z$/, ' UTC');
  return `${formatDisplayDate(utc.slice(0, 10))} ${time}`;
}

// Two timestamps coincide only when both are known to the same precision and equal.
function isSameInstant(first: string, second: string) {
  const firstHasTime = first.length > 10;
  if (firstHasTime !== second.length > 10) return false;
  if (!firstHasTime) return first === second;
  const firstTime = Date.parse(first);
  return !Number.isNaN(firstTime) && firstTime === Date.parse(second);
}

export function isChartEventInRange(
  value: string,
  startDate: string,
  endDate: string,
) {
  // Date-only history keeps calendar precision; timestamps use the selector's local days.
  if (value.length === 10) return value >= startDate && value <= endDate;
  const instant = new Date(value).getTime();
  return (
    instant >= normalizeDate(startDate).getTime() &&
    instant < addDays(normalizeDate(endDate), 1).getTime()
  );
}

function normalizeDate(value: string) {
  if (value.length > 10) {
    const instant = new Date(value);
    return new Date(
      instant.getFullYear(),
      instant.getMonth(),
      instant.getDate(),
    );
  }
  return new Date(`${value}T00:00:00`);
}

function addDays(date: Date, days: number) {
  const result = new Date(date);
  result.setDate(result.getDate() + days);
  return result;
}

function toDateString(date: Date) {
  const result = new Date(date);
  result.setMinutes(result.getMinutes() - result.getTimezoneOffset());
  return result.toISOString().slice(0, 10);
}

function daysBetween(first: string, second: string) {
  return Math.round(
    (normalizeDate(second).getTime() - normalizeDate(first).getTime()) /
      86_400_000,
  );
}
