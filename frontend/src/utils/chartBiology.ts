import { createOneDecimalFormatter } from './environmentFormat';
import type { RecordPeriodTemperature } from '../types';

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

/** One record's period temperature, formatted with the shared one-decimal formatter. */
export type FormattedPeriodTemperature = {
  value: string;
  // Min–max bounds; null when at least one bound stays unknown.
  range: string | null;
};

/**
 * Format the server-computed period temperature of a record for the tooltip.
 * The server reports exact decimal text; missing data is null, never zero.
 */
export function formatPeriodTemperature(
  period: RecordPeriodTemperature | null | undefined,
  locale?: string,
): FormattedPeriodTemperature | null {
  if (!period) return null;
  const formatter = createOneDecimalFormatter(locale);
  const mean = Number(period.mean_c);
  const minimum = period.min_c == null ? null : Number(period.min_c);
  const maximum = period.max_c == null ? null : Number(period.max_c);
  if (!Number.isFinite(mean)) return null;
  const range =
    minimum != null &&
    maximum != null &&
    Number.isFinite(minimum) &&
    Number.isFinite(maximum)
      ? `(${formatter.format(Math.min(minimum, maximum))} – ${formatter.format(Math.max(minimum, maximum))} °C)`
      : null;
  return { value: `${formatter.format(mean)} °C`, range };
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
    polypCountEstimated?: boolean | null;
    ephyraeCount: number;
    ephyraeCountEstimated?: boolean | null;
    salinity?: string | number | null;
  },
  labels: {
    polyps: string;
    ephyrae: string;
    salinity?: string;
    estimated?: string;
  },
) {
  const values: Array<{
    kind: 'polyps' | 'ephyrae' | 'salinity';
    label: string;
    value: string;
  }> = [
    {
      kind: 'polyps',
      label: labels.polyps,
      value: `${reading.polypCount}${reading.polypCountEstimated === true && labels.estimated ? ` (${labels.estimated})` : ''}`,
    },
    {
      kind: 'ephyrae',
      label: labels.ephyrae,
      value: `${reading.ephyraeCount}${reading.ephyraeCountEstimated === true && labels.estimated ? ` (${labels.estimated})` : ''}`,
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
  lifecycleGaps: readonly { start: number; end: number }[] = [],
): T[][] {
  const segments: T[][] = [];
  let current: T[] = [];
  const instant = (date: string) =>
    new Date(`${date.slice(0, 10)}T00:00:00`).getTime();
  measurements.forEach((measurement, index) => {
    const previous = measurements[index - 1];
    if (
      previous &&
      lifecycleGaps.some(
        (gap) =>
          gap.start < instant(measurement.date) &&
          gap.end > instant(previous.date),
      )
    ) {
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
