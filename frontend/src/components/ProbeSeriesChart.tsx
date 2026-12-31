import {
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { scaleLinear, scaleTime } from 'd3-scale';
import { line } from 'd3-shape';

import { watchChartReadingLabel } from '../utils/chartBiology';
import {
  createOneDecimalFormatter,
  formatSignedTemperature,
  formatTemperature,
} from '../utils/environmentFormat';
import type { ProbeWindow } from '../utils/probeChart';
import {
  averageSeriesColor,
  binIntervalsForPixels,
  reduceReadingsForPixels,
  seriesEntryAt,
  SERIES_STYLE_COUNT,
  snapCursorTime,
  splitReadingsAtGaps,
  stepCursorTime,
  type ProbeAveragePeriod,
  type ProbeSeries,
  type RawReading,
  type SeriesCursorEntry,
} from '../utils/probeSeries';
import { zoomProbeAt } from '../utils/probeGestures';
import styles from './ProbeSeriesChart.module.css';
import palette from './ProbeSeriesPalette.module.css';

const MARGIN = { top: 22, right: 16, bottom: 26, left: 44 };
const MIN_TIME_TICK_SPACING_PX = 56;
const DRAG_THRESHOLD_PX = 8;
const TOUCH_SLIDE_THRESHOLD_PX = 6;
const READING_SERIES_LIMIT = 4;

type ReadingRow = {
  key: number | 'average';
  name: string;
  className: string;
  style?: CSSProperties;
  value: string;
  range?: string;
  detail: string;
};

export type ProbeSeriesChartLabels = {
  target: string;
  mean: string;
  minimum: string;
  maximum: string;
  unit: string;
  noReading: string;
  omittedSeries: string;
  keyboardDescription?: string;
  average?: string;
  averageContributors?: string;
};

export function seriesClassName(slot: number) {
  return `probe-series-${(slot % SERIES_STYLE_COUNT) + 1}`;
}

/** Inline style giving the average curve the mixed hue of the probes. */
export function averageSeriesStyle(
  series: readonly ProbeSeries[],
): CSSProperties | undefined {
  const color = averageSeriesColor(series);
  return color ? ({ '--series-color': color } as CSSProperties) : undefined;
}

function formatRange(format: Intl.DateTimeFormat, start: number, end: number) {
  return typeof format.formatRange === 'function'
    ? format.formatRange(start, end)
    : `${format.format(start)} – ${format.format(end)}`;
}

export default function ProbeSeriesChart({
  ariaLabel,
  average = [],
  domain,
  height,
  hiddenIds,
  labels,
  locale,
  onResetZoom,
  onZoom,
  series,
  target,
  window,
}: {
  ariaLabel: string;
  average?: readonly ProbeAveragePeriod[];
  domain: [number, number] | null;
  height: number;
  hiddenIds?: ReadonlySet<number>;
  labels: ProbeSeriesChartLabels;
  locale: string;
  /** Omit both callbacks for a read-only chart. */
  onResetZoom?: () => void;
  onZoom?: (start: number, end: number) => void;
  series: readonly ProbeSeries[];
  target: number | null;
  window: ProbeWindow;
}) {
  const canvasRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const readingRef = useRef<HTMLDivElement>(null);
  const touchGesture = useRef<{
    id: number;
    x: number;
    y: number;
    sliding: boolean;
  } | null>(null);
  const clipId = useId();
  const [width, setWidth] = useState(0);
  const [cursorTime, setCursorTime] = useState<number | null>(null);
  const [drag, setDrag] = useState<{ from: number; to: number } | null>(null);
  const dragOrigin = useRef<number | null>(null);
  const [cursorMode, setCursorMode] = useState<'hover' | 'touch' | 'keyboard'>(
    'hover',
  );

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return undefined;
    setWidth(canvas.clientWidth);
    const observer = new ResizeObserver(([entry]) =>
      setWidth(Math.round(entry.contentRect.width)),
    );
    observer.observe(canvas);
    return () => observer.disconnect();
  }, []);

  const axes = useMemo(() => {
    const chartWidth = Math.max(width, MARGIN.left + MARGIN.right + 1);
    const x = scaleTime()
      .domain([new Date(window.start), new Date(window.end)])
      .range([MARGIN.left, chartWidth - MARGIN.right]);
    const y = scaleLinear()
      .domain(domain ?? [0, 1])
      .nice(5)
      .range([height - MARGIN.bottom, MARGIN.top]);
    const span = window.end - window.start;
    const tickFormat = new Intl.DateTimeFormat(
      locale,
      span <= 2 * 86_400_000
        ? { hour: '2-digit', minute: '2-digit' }
        : { day: 'numeric', month: 'short' },
    );
    const dayFormat = new Intl.DateTimeFormat(locale, {
      day: 'numeric',
      month: 'short',
    });
    let previousDay = '';
    const timeTicks = x
      .ticks(Math.max(2, Math.floor(chartWidth / 110)))
      .map((tick) => {
        const day = dayFormat.format(tick);
        const showDay =
          span <= 2 * 86_400_000 && previousDay !== '' && day !== previousDay;
        previousDay = day;
        return {
          x: x(tick),
          label: showDay
            ? `${day} ${tickFormat.format(tick)}`
            : tickFormat.format(tick),
        };
      })
      .filter(
        (tick, index, ticks) =>
          index === 0 ||
          tick.x - ticks[index - 1].x >= MIN_TIME_TICK_SPACING_PX,
      );
    // With no domain there is no data to scale: draw no y-axis ticks or labels
    // rather than a fake 0 to 1 degree axis behind the empty state.
    return {
      x,
      y,
      timeTicks,
      valueTicks: domain === null ? [] : y.ticks(height < 200 ? 3 : 5),
    };
  }, [domain, height, locale, width, window.end, window.start]);

  // Paths depend on data and geometry only, so moving the cursor does not rebuild them.
  const drawn = useMemo(() => {
    const projectX = (time: number) => axes.x(time);
    const linePath = line<RawReading>()
      .x((reading) => axes.x(reading[0]))
      .y((reading) => axes.y(reading[1]));
    return series.map((entry) => {
      const segments = splitReadingsAtGaps(entry.readings, entry.cadenceMs);
      const path = segments
        .filter((segment) => segment.length > 1)
        .map(
          (segment) =>
            linePath(reduceReadingsForPixels(segment, projectX)) ?? '',
        )
        .join('');
      let band = '';
      let mean = '';
      let previousEnd: number | null = null;
      for (const bin of binIntervalsForPixels(entry.intervals, projectX)) {
        const left = axes.x(bin.start);
        const right = Math.max(axes.x(bin.end), left + 1);
        band += `M${left},${axes.y(bin.maximum)}H${right}V${axes.y(bin.minimum)}H${left}Z`;
        mean += `${previousEnd === bin.start ? 'V' : `M${left},`}${axes.y(bin.mean)}H${right}`;
        previousEnd = bin.end;
      }
      const dots = segments
        .filter((segment) => segment.length === 1)
        .map((segment) => segment[0]);
      const lastReading = entry.readings[entry.readings.length - 1];
      return { entry, path, band, mean, dots, lastReading };
    });
  }, [axes, series]);

  const averagePath = useMemo(() => {
    let path = '';
    let previousEnd: number | null = null;
    // Do not pixel-bin server means: that would invent a new inter-probe average.
    for (const period of average) {
      path += `${previousEnd === period.start ? 'V' : `M${axes.x(period.start)},`}${axes.y(period.mean)}H${axes.x(period.end)}`;
      previousEnd = period.end;
    }
    return path;
  }, [average, axes]);

  const visible = useMemo(
    () => series.filter((entry) => !hiddenIds?.has(entry.id)),
    [hiddenIds, series],
  );
  // The average does not change when a curve is hidden, so neither does its hue.
  const averageStyle = useMemo(() => averageSeriesStyle(series), [series]);
  const dateTimeFormat = useMemo(
    () =>
      new Intl.DateTimeFormat(locale, {
        dateStyle: 'medium',
        timeStyle: 'short',
      }),
    [locale],
  );
  const shortDateTimeFormat = useMemo(
    () =>
      new Intl.DateTimeFormat(locale, {
        day: 'numeric',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
      }),
    [locale],
  );
  // Same one-decimal locale formatter as the box chart tooltips.
  const temperatureFormat = useMemo(
    () => createOneDecimalFormatter(locale),
    [locale],
  );

  const cursorInWindow =
    cursorTime !== null &&
    cursorTime >= window.start &&
    cursorTime <= window.end;
  const entries = cursorInWindow
    ? visible.map((series) => ({
        series,
        reading: seriesEntryAt(series, cursorTime),
      }))
    : [];
  const averageEntry = cursorInWindow
    ? average.find(
        (period) => cursorTime >= period.start && cursorTime < period.end,
      )
    : undefined;
  const averagePeriod = averageEntry
    ? `${dateTimeFormat.format(averageEntry.start)} → ${dateTimeFormat.format(averageEntry.end)}`
    : '';
  const averageValue = averageEntry
    ? `${formatTemperature(averageEntry.mean)}, ${(labels.averageContributors ?? '').replace('{count}', String(averageEntry.contributors))}`
    : '';
  const condensed = entries.find(
    ({ reading }) => reading?.kind === 'condensed',
  )?.reading;
  const heading =
    condensed?.kind === 'condensed'
      ? `${dateTimeFormat.format(condensed.interval.start)} → ${dateTimeFormat.format(condensed.interval.end)}`
      : cursorInWindow
        ? dateTimeFormat.format(cursorTime)
        : '';
  // Keep the existing short timestamp or condensed interval in the visual label.
  const headingPeriod =
    condensed?.kind === 'condensed'
      ? condensed.interval
      : averageEntry && !entries.some(({ reading }) => reading)
        ? averageEntry
        : null;
  const visibleHeading = headingPeriod
    ? formatRange(shortDateTimeFormat, headingPeriod.start, headingPeriod.end)
    : cursorInWindow
      ? shortDateTimeFormat.format(cursorTime)
      : '';
  const cursorX = cursorInWindow ? axes.x(cursorTime) : null;
  const canZoom = onZoom !== undefined;
  const targetVisible =
    target !== null &&
    target >= axes.y.domain()[0] &&
    target <= axes.y.domain()[1];

  function rowValue(entry: SeriesCursorEntry | null) {
    if (!entry) return labels.noReading;
    if (entry.kind === 'condensed') {
      return `${labels.mean} ${formatTemperature(entry.interval.mean)}, ${labels.minimum} ${formatTemperature(entry.interval.minimum)}, ${labels.maximum} ${formatTemperature(entry.interval.maximum)}`;
    }
    const gap =
      target === null
        ? ''
        : ` (${formatSignedTemperature(entry.value - target)})`;
    return `${formatTemperature(entry.value)}${gap}`;
  }

  function plotPointer(event: PointerEvent<SVGSVGElement>) {
    const bounds = event.currentTarget.getBoundingClientRect();
    const px = event.clientX - bounds.left;
    const y = event.clientY - bounds.top;
    const x = Math.min(Math.max(px, MARGIN.left), width - MARGIN.right);
    return {
      x,
      inside: x === px && y >= MARGIN.top && y <= height - MARGIN.bottom,
    };
  }

  function moveCursor(x: number, mode: 'hover' | 'touch') {
    setCursorMode(mode);
    const time = axes.x.invert(x).getTime();
    // A nearby raw reading must not select the average from a different period.
    const nearest = average.length ? time : snapCursorTime(visible, time);
    setCursorTime(
      nearest < window.start || nearest > window.end ? time : nearest,
    );
  }

  function handlePointerDown(event: PointerEvent<SVGSVGElement>) {
    const { x, inside } = plotPointer(event);
    if (event.pointerType !== 'mouse') {
      if (!event.isPrimary) return;
      touchGesture.current = inside
        ? {
            id: event.pointerId,
            x: event.clientX,
            y: event.clientY,
            sliding: false,
          }
        : null;
      if (!inside) setCursorTime(null);
      return;
    }
    if (event.button !== 0 || !inside) return;
    moveCursor(x, 'hover');
    if (!canZoom) return;
    dragOrigin.current = x;
    setDrag({ from: x, to: x });
    event.currentTarget.setPointerCapture?.(event.pointerId);
  }

  function handlePointerMove(event: PointerEvent<SVGSVGElement>) {
    const { x, inside } = plotPointer(event);
    if (event.pointerType === 'mouse') {
      if (dragOrigin.current !== null)
        setDrag({ from: dragOrigin.current, to: x });
      if (inside) moveCursor(x, 'hover');
      else if (cursorMode === 'hover') setCursorTime(null);
      return;
    }
    const gesture = touchGesture.current;
    if (!gesture || gesture.id !== event.pointerId) return;
    if (!gesture.sliding) {
      const dx = Math.abs(event.clientX - gesture.x);
      const dy = Math.abs(event.clientY - gesture.y);
      if (dy >= TOUCH_SLIDE_THRESHOLD_PX && dy > dx)
        touchGesture.current = null;
      if (dx < TOUCH_SLIDE_THRESHOLD_PX || dx < dy) return;
      gesture.sliding = true;
    }
    moveCursor(x, 'touch');
  }

  function finishPointer(
    event: PointerEvent<SVGSVGElement>,
    cancelled = false,
  ) {
    const { x, inside } = plotPointer(event);
    if (event.pointerType !== 'mouse') {
      const gesture = touchGesture.current;
      if (!gesture || gesture.id !== event.pointerId) return;
      touchGesture.current = null;
      if (!cancelled && !gesture.sliding && inside) moveCursor(x, 'touch');
      return;
    }
    const origin = dragOrigin.current;
    dragOrigin.current = null;
    setDrag(null);
    if (event.currentTarget.hasPointerCapture?.(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
    if (
      !cancelled &&
      origin !== null &&
      onZoom &&
      Math.abs(x - origin) >= DRAG_THRESHOLD_PX
    ) {
      onZoom(
        axes.x.invert(Math.min(origin, x)).getTime(),
        axes.x.invert(Math.max(origin, x)).getTime(),
      );
      setCursorTime(null);
    }
  }

  // Scroll repositions a touch reading via the placement watcher, not dismissal.
  useEffect(() => {
    if (cursorMode !== 'touch') return;
    const canvas = canvasRef.current;
    const view = canvas?.ownerDocument.defaultView;
    if (!canvas || !view) return;
    const hideOnOutsidePointer = (event: globalThis.PointerEvent) => {
      if (!canvas.contains(event.target as Node)) setCursorTime(null);
    };
    view.addEventListener('pointerdown', hideOnOutsidePointer, true);
    return () =>
      view.removeEventListener('pointerdown', hideOnOutsidePointer, true);
  }, [cursorMode]);

  function handleKeyDown(event: KeyboardEvent<SVGSVGElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      const from = cursorInWindow ? cursorTime : null;
      const direction = event.key === 'ArrowLeft' ? -1 : 1;
      const probeTime = stepCursorTime(visible, from, direction);
      const candidates = average
        .map((period) => period.start)
        .filter(
          (time) =>
            from === null || (direction > 0 ? time > from : time < from),
        );
      if (probeTime !== null) candidates.push(probeTime);
      const next = candidates.length
        ? direction > 0
          ? Math.min(...candidates)
          : Math.max(...candidates)
        : null;
      if (next !== null) {
        setCursorMode('keyboard');
        setCursorTime(next);
      }
    } else if (event.key === 'Escape' && cursorTime !== null) {
      setCursorTime(null);
    } else if (
      canZoom &&
      (event.key === '+' || event.key === '=' || event.key === '-')
    ) {
      event.preventDefault();
      const anchor = cursorInWindow
        ? cursorTime
        : (window.start + window.end) / 2;
      const next = zoomProbeAt(
        window,
        anchor,
        event.key === '-' ? 1.5 : 1 / 1.5,
      );
      onZoom(next.start, next.end);
    }
  }

  const showReading =
    cursorX !== null &&
    !drag &&
    (average.length > 0 ||
      visible.some(
        (series) => series.readings.length || series.intervals.length,
      ));
  const rows = entries.map<ReadingRow>(({ series, reading }) => ({
    key: series.id,
    name: series.code,
    className: seriesClassName(series.slot),
    value: reading
      ? formatTemperature(
          reading.kind === 'raw' ? reading.value : reading.interval.mean,
        )
      : labels.noReading,
    range:
      reading?.kind === 'condensed'
        ? `${reading.interval.minimum.toFixed(1)} – ${formatTemperature(reading.interval.maximum)}`
        : undefined,
    detail: cursorMode !== 'hover' ? rowValue(reading) : '',
  }));
  if (cursorInWindow && average.length && labels.average) {
    rows.unshift({
      key: 'average',
      name: labels.average,
      className: 'probe-series-average',
      style: averageStyle,
      value: averageEntry
        ? formatTemperature(averageEntry.mean)
        : labels.noReading,
      detail: averageEntry
        ? `${averagePeriod}, ${averageValue}`
        : labels.noReading,
    });
  }
  const details =
    cursorMode !== 'hover'
      ? rows.map(({ name, detail }) => `${name}: ${detail}`).join('. ')
      : '';
  const omittedSeries = (count: number) =>
    labels.omittedSeries.replace('{count}', String(count));
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    const svg = svgRef.current;
    const panel = readingRef.current;
    if (!showReading || cursorX === null || !canvas || !svg || !panel) return;
    return watchChartReadingLabel(
      canvas,
      svg,
      panel,
      {
        x: cursorX,
        plotTop: MARGIN.top,
        axisBottom: height,
      },
      { keepFullWhenSameHeight: true, observePanel: true },
    );
  });

  const readingLabel = showReading ? (
    // biome-ignore lint/a11y/useSemanticElements: This named group contains readings, not form fields.
    <div
      className={`probe-series-reading-label ${styles.root} ${palette.root}`}
      ref={readingRef}
      role="group"
      aria-label={cursorMode === 'touch' ? heading : undefined}
      aria-hidden={cursorMode !== 'touch' || undefined}
    >
      <div className={styles.readingLine} aria-hidden="true">
        <strong className="probe-series-reading-title">{visibleHeading}</strong>
        {rows
          .slice(0, READING_SERIES_LIMIT)
          .map(({ key, name, className, style, value, range }) => (
            <span
              key={key}
              className={`${styles.readingSeries} ${className}`}
              style={style}
            >
              <span className={styles.readingSwatch} />
              <span>{name}</span>
              <strong className="probe-series-reading-value">{value}</strong>
              {range ? (
                <span className="chart-temperature-range">({range})</span>
              ) : null}
            </span>
          ))}
        {rows.length > READING_SERIES_LIMIT ? (
          <span className={styles.readingOverflow}>
            {omittedSeries(rows.length - READING_SERIES_LIMIT)}
          </span>
        ) : null}
        <span className={styles.readingFallback}>
          {omittedSeries(rows.length)}
        </span>
      </div>
      {cursorMode === 'touch' ? (
        <span className="sr-only">{details}</span>
      ) : null}
    </div>
  ) : null;
  const canvas = canvasRef.current;
  const portalTarget =
    canvas?.closest('[aria-modal="true"]') ?? canvas?.ownerDocument.body;

  return (
    <div
      className={`probe-series-canvas ${styles.root} ${palette.root}`}
      ref={canvasRef}
      style={{ minHeight: height }}
    >
      <svg
        ref={svgRef}
        className={`probe-series-svg${canZoom ? ' is-zoomable' : ''}`}
        width={width}
        height={height}
        role="img"
        aria-label={ariaLabel}
        aria-description={labels.keyboardDescription}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: The plot is the keyboard target for inspecting readings and zooming.
        tabIndex={0}
        onKeyDown={handleKeyDown}
        onDoubleClick={onResetZoom}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={(event) => finishPointer(event)}
        onPointerCancel={(event) => finishPointer(event, true)}
        onPointerLeave={(event) => {
          if (
            event.pointerType === 'mouse' &&
            cursorMode === 'hover' &&
            dragOrigin.current === null
          )
            setCursorTime(null);
        }}
        onBlur={() => {
          // Keyboard focus carries the visible detail: leaving the plot hides it.
          if (cursorMode === 'keyboard') setCursorTime(null);
        }}
      >
        {axes.valueTicks.map((tick) => (
          <g key={tick} className="probe-series-grid">
            <line
              x1={MARGIN.left}
              x2={width - MARGIN.right}
              y1={axes.y(tick)}
              y2={axes.y(tick)}
            />
            <text
              x={MARGIN.left - 6}
              y={axes.y(tick)}
              dy="0.32em"
              textAnchor="end"
            >
              {tick.toLocaleString(locale)}
            </text>
          </g>
        ))}
        <text
          className="probe-series-unit"
          x={MARGIN.left}
          y={MARGIN.top / 2}
          dominantBaseline="central"
          textAnchor="start"
        >
          {labels.unit}
        </text>
        {axes.timeTicks.map((tick) => (
          <text
            key={tick.x}
            className="probe-series-time"
            x={tick.x}
            y={height - 8}
            textAnchor="middle"
          >
            {tick.label}
          </text>
        ))}
        <defs>
          <clipPath id={clipId}>
            <rect
              x={MARGIN.left}
              y={MARGIN.top}
              width={Math.max(0, width - MARGIN.left - MARGIN.right)}
              height={Math.max(0, height - MARGIN.top - MARGIN.bottom)}
            />
          </clipPath>
        </defs>
        {targetVisible ? (
          <g className="probe-series-target">
            <line
              x1={MARGIN.left}
              x2={width - MARGIN.right}
              y1={axes.y(target)}
              y2={axes.y(target)}
            />
          </g>
        ) : null}
        {targetVisible ? (
          // Named above the plot, so the label never covers curves near the target.
          <text
            className="probe-series-target-key"
            x={width - MARGIN.right}
            y={MARGIN.top / 2}
            dominantBaseline="central"
            textAnchor="end"
          >
            {labels.target} {temperatureFormat.format(target)} {labels.unit}
          </text>
        ) : null}
        <g clipPath={`url(#${clipId})`}>
          {drawn
            .filter(({ entry }) => !hiddenIds?.has(entry.id))
            .map(({ entry, path, band, mean, dots, lastReading }) => (
              <g
                key={entry.id}
                className={`probe-series ${seriesClassName(entry.slot)}`}
              >
                {band ? <path className="probe-series-band" d={band} /> : null}
                {mean ? <path className="probe-series-line" d={mean} /> : null}
                {path ? <path className="probe-series-line" d={path} /> : null}
                {dots.map((reading) => (
                  <circle
                    key={reading[0]}
                    className="probe-series-dot"
                    cx={axes.x(reading[0])}
                    cy={axes.y(reading[1])}
                    r={2.5}
                  />
                ))}
                {lastReading ? (
                  <circle
                    className="probe-series-dot is-latest"
                    cx={axes.x(lastReading[0])}
                    cy={axes.y(lastReading[1])}
                    r={3.5}
                  />
                ) : null}
              </g>
            ))}
          {averagePath ? (
            <path
              className="probe-series-average probe-series-average-line"
              style={averageStyle}
              d={averagePath}
            />
          ) : null}
          {cursorX !== null ? (
            // biome-ignore lint/a11y/noAriaHiddenOnFocusable: This group has no focusable content; the live status announces the cursor readings.
            <g className="probe-series-cursor" aria-hidden="true">
              <line
                x1={cursorX}
                x2={cursorX}
                y1={MARGIN.top}
                y2={height - MARGIN.bottom}
              />
              {entries.map(({ reading: entry }) =>
                entry?.kind === 'raw' ? (
                  <circle
                    key={entry.series.id}
                    className={seriesClassName(entry.series.slot)}
                    cx={axes.x(entry.time)}
                    cy={axes.y(entry.value)}
                    r={4}
                  />
                ) : null,
              )}
            </g>
          ) : null}
          {drag && Math.abs(drag.to - drag.from) >= DRAG_THRESHOLD_PX ? (
            <rect
              className="probe-series-selection"
              x={Math.min(drag.from, drag.to)}
              y={MARGIN.top}
              width={Math.abs(drag.to - drag.from)}
              height={height - MARGIN.top - MARGIN.bottom}
            />
          ) : null}
        </g>
      </svg>
      {readingLabel && portalTarget
        ? createPortal(readingLabel, portalTarget)
        : readingLabel}
      <span className="sr-only" role="status">
        {cursorMode === 'keyboard' && cursorInWindow
          ? `${heading}. ${details}`
          : ''}
      </span>
    </div>
  );
}
