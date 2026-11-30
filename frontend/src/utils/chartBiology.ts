import { createOneDecimalFormatter } from './environmentFormat';

export type ChartReading = {
  id: number | string;
  date: string;
  polypCount: number;
  ephyraeCount: number;
};
export type ChartSeries = { polyps: boolean; ephyrae: boolean };

export type ChartDetailAnchor = { x: number; y: number };
export type ChartDetailSize = { width: number; height: number };

/**
 * Detail to show when several can be active: keyboard focus first, then hover.
 */
export function resolveChartDetail<T>(
  focused: T | null,
  hovered: T | null,
): T | null {
  return focused ?? hovered;
}

/** A day-level temperature sample: a daily aggregate or a week-only historical reading. */
export type PeriodTemperatureSample = {
  date: string;
  average_temperature_c: number;
  // Daily extremes; null or absent when unknown, never a disguised zero.
  min_temperature_c?: number | null;
  max_temperature_c?: number | null;
  // A week-only historical reading: `date` is an anchor, never an observed day.
  week?: { start: string; end: string } | null;
};

/** One record's period temperature, formatted with the shared one-decimal formatter. */
export type RecordPeriodTemperature = {
  value: string;
  // Min–max bounds; null when at least one bound stays unknown.
  range: string | null;
};

const PERIOD_DAY_MS = 86_400_000;

function periodDayNumber(value: string) {
  const [year, month, day] = value.slice(0, 10).split('-').map(Number);
  const time = Date.UTC(year, month - 1, day);
  // NaN day numbers never match a period; malformed inputs stay inert.
  return Number.isFinite(time) ? time / PERIOD_DAY_MS : Number.NaN;
}

function periodDayString(dayNumber: number) {
  return new Date(dayNumber * PERIOD_DAY_MS).toISOString().slice(0, 10);
}

/**
 * Start of the first record's period: the box creation date when it is known and
 * precedes the record, otherwise the day seven days before the record. A creation
 * date after the record (for example an import date) is not a usable anchor.
 */
export function firstRecordPeriodStart(
  recordDate: string,
  createdOn?: string | null,
) {
  const created = createdOn?.slice(0, 10);
  const recordDay = periodDayNumber(recordDate);
  if (created && Number.isFinite(recordDay)) {
    const createdDay = periodDayNumber(created);
    if (Number.isFinite(createdDay) && createdDay <= recordDay) return created;
  }
  return periodDayString(recordDay - 7);
}

/**
 * Earliest day a chart must load temperatures for so the period of every loaded
 * record is covered: the window start, or the first record's anchor when earlier.
 * Later records always start after the first record, so one anchor bounds them all.
 */
export function recordTemperatureLoadStart(
  windowStart: string,
  recordDates: readonly string[],
  createdOn?: string | null,
) {
  const first = [...recordDates]
    .map((date) => date.slice(0, 10))
    .filter((date) => Number.isFinite(periodDayNumber(date)))
    .sort()[0];
  if (!first) return windowStart;
  const anchor = firstRecordPeriodStart(first, createdOn);
  // ISO dates sort lexically.
  return anchor < windowStart ? anchor : windowStart;
}

/**
 * Period temperature of every record: the mean of the daily means between the
 * previous record and this one, with the minimum of the daily minima and the
 * maximum of the daily maxima. Week-only historical readings count only when no
 * daily value exists in the period. A record without any temperature data gets no
 * entry: missing is never zero.
 */
export function buildRecordPeriodTemperatures(
  recordDates: readonly string[],
  temperatures: readonly PeriodTemperatureSample[],
  createdOn?: string | null,
  locale?: string,
): Map<string, RecordPeriodTemperature> {
  const formatter = createOneDecimalFormatter(locale);
  const recordDays = [...new Set(recordDates)]
    .map((date) => date.slice(0, 10))
    .filter((date) => Number.isFinite(periodDayNumber(date)))
    .sort();
  const samples = temperatures.filter(
    (sample) =>
      Number.isFinite(periodDayNumber(sample.date)) &&
      typeof sample.average_temperature_c === 'number' &&
      Number.isFinite(sample.average_temperature_c),
  );
  const daily = samples.filter((sample) => !sample.week);
  const weekly = samples.filter((sample) => sample.week);
  const result = new Map<string, RecordPeriodTemperature>();
  recordDays.forEach((date, index) => {
    const endDay = periodDayNumber(date);
    const startDay =
      index === 0
        ? periodDayNumber(firstRecordPeriodStart(date, createdOn))
        : periodDayNumber(recordDays[index - 1]) + 1;
    // An unusable anchor never produces an inverted period.
    if (!Number.isFinite(startDay) || startDay > endDay) return;
    const inPeriod = daily.filter(
      (sample) =>
        periodDayNumber(sample.date) >= startDay &&
        periodDayNumber(sample.date) <= endDay,
    );
    // Weekly readings keep their week span: a week overlapping the period counts once.
    const periodSamples = inPeriod.length
      ? inPeriod
      : weekly.filter((sample) => {
          const week = sample.week;
          if (!week) return false;
          const start = periodDayNumber(week.start);
          const end = periodDayNumber(week.end);
          return start <= endDay && end >= startDay;
        });
    if (!periodSamples.length) return;
    const mean =
      periodSamples.reduce(
        (total, sample) => total + sample.average_temperature_c,
        0,
      ) / periodSamples.length;
    // A week-only value is its own mean, minimum, and maximum: no day was observed.
    const extremes = periodSamples.map((sample) =>
      sample.week
        ? {
            min: sample.average_temperature_c,
            max: sample.average_temperature_c,
          }
        : { min: sample.min_temperature_c, max: sample.max_temperature_c },
    );
    const knownMin = extremes
      .map((extreme) => extreme.min)
      .filter((value): value is number => typeof value === 'number');
    const knownMax = extremes
      .map((extreme) => extreme.max)
      .filter((value): value is number => typeof value === 'number');
    result.set(date, {
      value: `${formatter.format(mean)} °C`,
      range:
        knownMin.length && knownMax.length
          ? `(${formatter.format(Math.min(...knownMin))} – ${formatter.format(Math.max(...knownMax))} °C)`
          : null,
    });
  });
  return result;
}

export function placeChartDetail(
  anchor: ChartDetailAnchor,
  bounds: ChartDetailSize,
  panel: ChartDetailSize,
  {
    axis = 'vertical',
    gap = axis === 'horizontal' ? 12 : 8,
    inset = 8,
  }: {
    axis?: 'horizontal' | 'vertical';
    gap?: number;
    inset?: number;
  } = {},
) {
  const width = Math.min(panel.width, Math.max(0, bounds.width - 2 * inset));
  const height = Math.min(panel.height, Math.max(0, bounds.height - 2 * inset));
  const clamp = (start: number, limit: number, size: number) =>
    Math.max(inset, Math.min(limit - inset - size, start));
  if (axis === 'horizontal') {
    const right = bounds.width - anchor.x - gap - inset;
    const left = anchor.x - gap - inset;
    const useRight = right >= width || (left < width && right >= left);
    return {
      placement:
        right < width && left < width ? 'overlay' : useRight ? 'right' : 'left',
      left: clamp(
        useRight ? anchor.x + gap : anchor.x - gap - width,
        bounds.width,
        width,
      ),
      top: inset,
    } as const;
  }
  const above = anchor.y - gap - inset;
  const below = bounds.height - anchor.y - gap - inset;
  const useAbove = above >= height || (below < height && above > below);
  return {
    placement:
      above < height && below < height
        ? 'overlay'
        : useAbove
          ? 'above'
          : 'below',
    left: clamp(anchor.x - width / 2, bounds.width, width),
    top: clamp(
      useAbove ? anchor.y - gap - height : anchor.y + gap,
      bounds.height,
      height,
    ),
  } as const;
}

/** Measure after wrapping at the chart width, and keep placement current while the tooltip is open. */
export function watchChartTooltip(
  canvas: HTMLElement,
  svg: SVGSVGElement,
  panel: HTMLElement,
  anchor: ChartDetailAnchor,
  axis: 'horizontal' | 'vertical' = 'vertical',
) {
  const inset = 8;
  const document = canvas.ownerDocument;
  const view = document.defaultView;
  const viewport = view?.visualViewport;

  function update() {
    const matrix = svg.getScreenCTM();
    const offsetParent = panel.offsetParent;
    if (!matrix || !offsetParent) {
      panel.style.visibility = 'hidden';
      return;
    }
    const canvasBounds = canvas.getBoundingClientRect();
    const chart = {
      left: canvasBounds.left + canvas.clientLeft,
      top: canvasBounds.top + canvas.clientTop,
      width: canvas.clientWidth,
      height: Math.min(canvas.clientHeight, svg.getBoundingClientRect().height),
    };
    const viewportLeft = viewport?.offsetLeft ?? 0;
    const viewportTop = viewport?.offsetTop ?? 0;
    const left = Math.max(chart.left, viewportLeft);
    const top = Math.max(chart.top, viewportTop);
    const size = {
      width:
        Math.min(
          chart.left + chart.width,
          viewportLeft +
            (viewport?.width ?? document.documentElement.clientWidth),
        ) - left,
      height:
        Math.min(
          chart.top + chart.height,
          viewportTop +
            (viewport?.height ?? document.documentElement.clientHeight),
        ) - top,
    };
    const point = svg.createSVGPoint();
    point.x = anchor.x;
    point.y = anchor.y;
    const projected = point.matrixTransform(matrix);
    const maxWidth = size.width - 2 * inset;
    const maxHeight = size.height - 2 * inset;
    if (
      projected.x < chart.left ||
      projected.x > chart.left + chart.width ||
      projected.y < chart.top ||
      projected.y > chart.top + chart.height ||
      maxWidth <= 0 ||
      maxHeight <= 0
    ) {
      panel.style.visibility = 'hidden';
      return;
    }

    panel.style.setProperty('--chart-tooltip-available-width', `${maxWidth}px`);
    panel.style.setProperty(
      '--chart-tooltip-available-height',
      `${maxHeight}px`,
    );
    const measured = panel.getBoundingClientRect();
    // Even a capped border box can exceed a tiny sliver because of its padding and border.
    if (measured.width > maxWidth || measured.height > maxHeight) {
      panel.style.visibility = 'hidden';
      return;
    }
    const position = placeChartDetail(
      { x: projected.x - left, y: projected.y - top },
      size,
      measured,
      { axis, inset },
    );
    const parentBounds = offsetParent.getBoundingClientRect();
    panel.style.left = `${left - parentBounds.left - offsetParent.clientLeft + offsetParent.scrollLeft + position.left}px`;
    panel.style.top = `${top - parentBounds.top - offsetParent.clientTop + offsetParent.scrollTop + position.top}px`;
    panel.style.visibility = 'visible';
  }

  update();
  const observer = new ResizeObserver(update);
  observer.observe(canvas);
  observer.observe(svg);
  observer.observe(panel, { box: 'border-box' });
  const onScroll = (event: Event) => {
    if (event.target !== panel) update();
  };
  // Capture both page scrolling and nested plot/card scrolling.
  view?.addEventListener('scroll', onScroll, { capture: true, passive: true });
  view?.addEventListener('resize', update);
  viewport?.addEventListener('scroll', update, { passive: true });
  viewport?.addEventListener('resize', update);
  return () => {
    observer.disconnect();
    view?.removeEventListener('scroll', onScroll, true);
    view?.removeEventListener('resize', update);
    viewport?.removeEventListener('scroll', update);
    viewport?.removeEventListener('resize', update);
  };
}

export function chartBiologicalValues(
  reading: {
    polypCount: number;
    ephyraeCount: number;
    salinity?: string | number | null;
  },
  labels: { polyps: string; ephyrae: string; salinity?: string },
) {
  const values: Array<{
    kind: 'polyps' | 'ephyrae' | 'salinity';
    label: string;
    value: string;
  }> = [
    { kind: 'polyps', label: labels.polyps, value: String(reading.polypCount) },
    {
      kind: 'ephyrae',
      label: labels.ephyrae,
      value: String(reading.ephyraeCount),
    },
  ];
  if (labels.salinity && reading.salinity != null && reading.salinity !== '') {
    const numeric =
      typeof reading.salinity === 'number'
        ? reading.salinity
        : Number.parseFloat(reading.salinity);
    values.push({
      kind: 'salinity',
      label: labels.salinity,
      value: Number.isFinite(numeric)
        ? Number.isInteger(numeric)
          ? String(numeric)
          : numeric.toFixed(1)
        : String(reading.salinity),
    });
  }
  return values;
}

export function splitMeasurementsOnGaps<T extends ChartReading>(
  measurements: T[],
): T[][] {
  const segments: T[][] = [];
  let current: T[] = [];
  measurements.forEach((measurement, index) => {
    const previous = measurements[index - 1];
    if (previous && calendarDaysBetween(previous.date, measurement.date) > 10) {
      if (current.length) segments.push(current);
      current = [];
    }
    current.push(measurement);
  });
  if (current.length) segments.push(current);
  return segments;
}

export function toggleChartSeries(
  current: ChartSeries,
  series: keyof ChartSeries,
): ChartSeries {
  if (current[series] && !current[series === 'polyps' ? 'ephyrae' : 'polyps'])
    return current;
  return { ...current, [series]: !current[series] };
}

function calendarDaysBetween(first: string, second: string): number {
  const firstDay = first.slice(0, 10).split('-').map(Number);
  const secondDay = second.slice(0, 10).split('-').map(Number);
  return Math.round(
    (Date.UTC(secondDay[0], secondDay[1] - 1, secondDay[2]) -
      Date.UTC(firstDay[0], firstDay[1] - 1, firstDay[2])) /
      86400000,
  );
}
