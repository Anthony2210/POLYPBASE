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
      value: `${reading.polypCount}${reading.polypCountEstimated === true ? '*' : ''}`,
    },
    {
      kind: 'ephyrae',
      label: labels.ephyrae,
      value: `${reading.ephyraeCount}${reading.ephyraeCountEstimated === true ? '*' : ''}`,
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

export type ChartReadingLabelBounds = {
  /** Visible horizontal band of the chart in viewport coordinates. */
  chartLeft: number;
  chartRight: number;
  chartTop: number;
  /** Block edges of the plot and its time axis, in viewport coordinates. */
  plotTop: number;
  axisBottom: number;
  /** Viewport bounds (including visualViewport offset on zoomed mobile screens). */
  viewportLeft: number;
  viewportTop: number;
  viewportWidth: number;
  viewportHeight: number;
};

type ReadingPlacement = 'above' | 'below' | 'compact';

/** Prefer the full label outside the curves; pin one line if neither end fits. */
export function placeChartReadingLabel(
  anchorX: number,
  bounds: ChartReadingLabelBounds,
  panel: ChartDetailSize,
  {
    gap = 4,
    inset = 4,
    screenInset = 8,
    previous,
    compactPanel = panel,
  }: {
    gap?: number;
    inset?: number;
    screenInset?: number;
    previous?: ReadingPlacement;
    compactPanel?: ChartDetailSize;
  } = {},
) {
  const minLeft = Math.max(
    bounds.chartLeft + inset,
    bounds.viewportLeft + screenInset,
  );
  const maxRight = Math.min(
    bounds.chartRight - inset,
    bounds.viewportLeft + bounds.viewportWidth - screenInset,
  );
  const availableWidth = Math.max(0, maxRight - minLeft);
  const minTop = bounds.viewportTop + screenInset;
  const maxBottom = bounds.viewportTop + bounds.viewportHeight - screenInset;
  const aboveTop = Math.min(bounds.plotTop - gap, maxBottom) - panel.height;
  const belowTop = Math.max(bounds.axisBottom + gap, minTop);
  const aboveClearance = aboveTop - minTop;
  const belowClearance = maxBottom - belowTop - panel.height;
  // Leave an unsafe placement immediately; require extra clearance before
  // returning to a preferred one so a small scroll cannot toggle it back.
  const promotionMargin = 8;
  const mode: ReadingPlacement =
    aboveClearance >= 0 &&
    (!previous ||
      previous === 'above' ||
      aboveClearance >= promotionMargin ||
      (previous === 'below' && belowClearance < 0))
      ? 'above'
      : belowClearance >= (previous === 'compact' ? promotionMargin : 0)
        ? 'below'
        : 'compact';
  const size = mode === 'compact' ? compactPanel : panel;
  const width = Math.min(size.width, availableWidth);
  const left = Math.max(
    minLeft,
    Math.min(maxRight - width, anchorX - width / 2),
  );
  const top =
    mode === 'above'
      ? aboveTop
      : mode === 'below'
        ? belowTop
        : Math.max(minTop, Math.min(bounds.chartTop, maxBottom - size.height));
  return { left, top, availableWidth, mode } as const;
}

/**
 * Keep the portaled reading aligned with the chart as the viewport changes.
 */
export function watchChartReadingLabel(
  canvas: HTMLElement,
  svg: SVGSVGElement,
  panel: HTMLElement,
  anchor: { x: number; plotTop: number; axisBottom: number },
  { keepFullWhenSameHeight = false, observePanel = false } = {},
) {
  const inset = 4;
  const screenInset = 8;
  const document = canvas.ownerDocument;
  const view = document.defaultView;
  const viewport = view?.visualViewport;

  function hide() {
    panel.style.visibility = 'hidden';
    delete panel.dataset.readingPlacement;
    delete canvas.dataset.readingPlacement;
  }

  function update() {
    const matrix = svg.getScreenCTM();
    if (!matrix) {
      hide();
      return;
    }
    const canvasBounds = canvas.getBoundingClientRect();
    const svgBounds = svg.getBoundingClientRect();
    const chartLeft = canvasBounds.left + canvas.clientLeft;
    const chartRight = chartLeft + canvas.clientWidth;
    const viewportLeft = viewport?.offsetLeft ?? 0;
    const viewportTop = viewport?.offsetTop ?? 0;
    const viewportWidth =
      viewport?.width ?? document.documentElement.clientWidth;
    const viewportHeight =
      viewport?.height ?? document.documentElement.clientHeight;

    const point = svg.createSVGPoint();
    point.x = anchor.x;
    point.y = anchor.plotTop;
    const projected = point.matrixTransform(matrix);
    point.y = anchor.axisBottom;
    const axisBottom = point.matrixTransform(matrix).y;
    const availableWidth =
      Math.min(chartRight - inset, viewportLeft + viewportWidth - screenInset) -
      Math.max(chartLeft + inset, viewportLeft + screenInset);

    // Hide if the chart is scrolled completely out of the viewport or the anchor is clipped off horizontally.
    if (
      projected.x < chartLeft - 1 ||
      projected.x > chartRight + 1 ||
      svgBounds.bottom <= viewportTop ||
      svgBounds.top >= viewportTop + viewportHeight ||
      availableWidth <= 0
    ) {
      hide();
      return;
    }

    panel.style.setProperty(
      '--chart-tooltip-available-width',
      `${availableWidth}px`,
    );
    panel.removeAttribute('data-reading-dense');
    const primary = panel.querySelector('.bio-trend-reading-primary');
    if (primary && primary.scrollWidth > primary.clientWidth) {
      panel.setAttribute('data-reading-dense', '');
    }
    const bounds = {
      chartLeft,
      chartRight,
      chartTop: svgBounds.top,
      plotTop: projected.y,
      axisBottom,
      viewportLeft,
      viewportTop,
      viewportWidth,
      viewportHeight,
    };
    const lastMode = panel.dataset.readingPlacement;
    const previous =
      lastMode === 'above' || lastMode === 'below' || lastMode === 'compact'
        ? lastMode
        : undefined;
    delete panel.dataset.readingPlacement;
    delete panel.dataset.readingFullFallback;
    const fullSize = panel.getBoundingClientRect();
    const options = { inset, screenInset, previous } as const;
    let placement = placeChartReadingLabel(
      projected.x,
      bounds,
      fullSize,
      options,
    );
    if (placement.mode === 'compact') {
      panel.dataset.readingPlacement = 'compact';
      const compactSize = panel.getBoundingClientRect();
      const keepFull =
        keepFullWhenSameHeight && fullSize.height <= compactSize.height;
      if (keepFull) panel.dataset.readingFullFallback = '';
      placement = placeChartReadingLabel(projected.x, bounds, fullSize, {
        ...options,
        compactPanel: keepFull ? fullSize : compactSize,
      });
    }
    panel.dataset.readingPlacement = placement.mode;
    canvas.dataset.readingPlacement = placement.mode;
    panel.style.left = `${placement.left}px`;
    panel.style.top = `${placement.top}px`;
    panel.style.visibility = 'visible';
  }

  update();
  const observer = new ResizeObserver(update);
  observer.observe(canvas);
  observer.observe(svg);
  // Wrapping and font changes can resize the label without resizing the chart.
  // Defer this observation because compact placement can resize the label again.
  let panelFrame: number | undefined;
  const panelObserver =
    observePanel && view
      ? new ResizeObserver(() => {
          if (panelFrame !== undefined) view.cancelAnimationFrame(panelFrame);
          panelFrame = view.requestAnimationFrame(update);
        })
      : undefined;
  panelObserver?.observe(panel);
  const onScroll = (event: Event) => {
    if (event.target !== panel) update();
  };
  view?.addEventListener('scroll', onScroll, { capture: true, passive: true });
  view?.addEventListener('resize', update);
  viewport?.addEventListener('scroll', update, { passive: true });
  viewport?.addEventListener('resize', update);
  return () => {
    delete canvas.dataset.readingPlacement;
    observer.disconnect();
    panelObserver?.disconnect();
    if (panelFrame !== undefined) view?.cancelAnimationFrame(panelFrame);
    view?.removeEventListener('scroll', onScroll, true);
    view?.removeEventListener('resize', update);
    viewport?.removeEventListener('scroll', update);
    viewport?.removeEventListener('resize', update);
  };
}

export type ChartHitCandidate<T> = {
  item: T;
  x: number;
  /** Plotted y positions of the item's marks (dots or diamond). */
  ys: readonly number[];
  kind: 'record' | 'event' | 'diamond' | 'temperature';
};

/**
 * Pick the nearest readable record, event or day-without-record from SVG coordinates.
 * Anywhere in the plot reads the nearest record or event without requiring aim;
 * hovering a temperature point on a day without a record reads that temperature;
 * hovering the subculture lane above the plot reads the nearest diamond.
 */
export function findNearestChartItem<T>(
  pointer: { x: number; y: number },
  candidates: readonly ChartHitCandidate<T>[],
  options: {
    plotTop: number;
    temperatureHitRadius?: number;
    laneHitRadius?: number;
  },
): T | null {
  if (!candidates.length) return null;
  const temperatureHitRadius = options.temperatureHitRadius ?? 9;
  const laneHitRadius = options.laneHitRadius ?? 20;

  if (pointer.y < options.plotTop) {
    const diamonds = candidates.filter((item) => item.kind === 'diamond');
    let bestDiamond: ChartHitCandidate<T> | null = null;
    let bestDistance = Infinity;
    for (const candidate of diamonds) {
      const y = candidate.ys[0] ?? options.plotTop / 2;
      const distance = Math.hypot(pointer.x - candidate.x, pointer.y - y);
      if (distance <= laneHitRadius && distance < bestDistance) {
        bestDistance = distance;
        bestDiamond = candidate;
      }
    }
    return bestDiamond?.item ?? null;
  }

  const primary = candidates.filter((item) => item.kind !== 'temperature');
  const temperatures = candidates.filter((item) => item.kind === 'temperature');

  if (!primary.length) {
    let bestTemp: ChartHitCandidate<T> | null = null;
    let bestDx = Infinity;
    let bestDy = Infinity;
    for (const candidate of temperatures) {
      const dx = Math.abs(pointer.x - candidate.x);
      const dy = Math.abs(pointer.y - (candidate.ys[0] ?? pointer.y));
      if (dx < bestDx - 0.5 || (Math.abs(dx - bestDx) <= 0.5 && dy < bestDy)) {
        bestDx = dx;
        bestDy = dy;
        bestTemp = candidate;
      }
    }
    return bestTemp?.item ?? null;
  }

  let minPrimaryDx = Infinity;
  for (const candidate of primary) {
    const dx = Math.abs(pointer.x - candidate.x);
    if (dx < minPrimaryDx) minPrimaryDx = dx;
  }

  // On a day without a record or event, reading near the temperature curve reveals it.
  if (temperatures.length && minPrimaryDx > 6) {
    let bestTemp: ChartHitCandidate<T> | null = null;
    let bestDist = Infinity;
    for (const candidate of temperatures) {
      const y = candidate.ys[0];
      if (y == null) continue;
      const dist = Math.hypot(pointer.x - candidate.x, pointer.y - y);
      if (dist <= temperatureHitRadius && dist < bestDist) {
        bestDist = dist;
        bestTemp = candidate;
      }
    }
    if (bestTemp) return bestTemp.item;
  }

  const tied = primary.filter(
    (candidate) => Math.abs(pointer.x - candidate.x) <= minPrimaryDx + 1.5,
  );
  if (tied.length === 1) return tied[0].item;

  // Several items on the same day: prefer the one whose mark is closest vertically.
  let bestCandidate: ChartHitCandidate<T> | null = null;
  let bestDy = Infinity;
  for (const candidate of tied) {
    if (!candidate.ys.length) continue;
    const dy = Math.min(
      ...candidate.ys.map((value) => Math.abs(pointer.y - value)),
    );
    if (dy < bestDy) {
      bestDy = dy;
      bestCandidate = candidate;
    }
  }
  const eventLine = tied.find((candidate) => candidate.kind === 'event');
  if (eventLine && bestDy > 18 && Math.abs(pointer.x - eventLine.x) <= 7) {
    return eventLine.item;
  }
  return (bestCandidate ?? tied[0]).item;
}
