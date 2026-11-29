export type ChartReading = {
  id: number | string;
  date: string;
  polypCount: number;
  ephyraeCount: number;
};
export type ChartSeries = { polyps: boolean; ephyrae: boolean };

export type ChartDetailAnchor = { x: number; y: number };
export type ChartDetailSize = { width: number; height: number };

export function resolveChartDetail<T>(
  pinned: T | null,
  focused: T | null,
  hovered: T | null,
): T | null {
  return pinned ?? focused ?? hovered;
}

export function dismissPinnedChartDetail<T>(key: string, pinned: T | null) {
  return key === 'Escape'
    ? { handled: true, pinned: null }
    : { handled: false, pinned };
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
  if (panel.height > bounds.height - 2 * inset) {
    return { placement: 'flow' } as const;
  }
  const clamp = (start: number, limit: number, size: number) =>
    Math.max(inset, Math.min(limit - inset - size, start));
  if (axis === 'horizontal') {
    const right = bounds.width - anchor.x - gap - inset;
    const left = anchor.x - gap - inset;
    const useRight =
      right >= panel.width || (left < panel.width && right >= left);
    return {
      placement: useRight ? 'right' : 'left',
      left: clamp(
        useRight ? anchor.x + gap : anchor.x - gap - panel.width,
        bounds.width,
        panel.width,
      ),
      top: inset,
    } as const;
  }
  const above = anchor.y - gap - inset;
  const below = bounds.height - anchor.y - gap - inset;
  const useAbove =
    above >= panel.height || (below < panel.height && above > below);
  return {
    placement:
      above < panel.height && below < panel.height
        ? 'overlay'
        : useAbove
          ? 'above'
          : 'below',
    left: clamp(anchor.x - panel.width / 2, bounds.width, panel.width),
    top: clamp(
      useAbove ? anchor.y - gap - panel.height : anchor.y + gap,
      bounds.height,
      panel.height,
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
  function update() {
    const matrix = svg.getScreenCTM();
    const offsetParent = panel.offsetParent;
    if (!matrix || !offsetParent) {
      panel.style.visibility = 'hidden';
      return;
    }
    const bounds = canvas.getBoundingClientRect();
    const size = {
      width: canvas.clientWidth,
      height: Math.min(canvas.clientHeight, svg.getBoundingClientRect().height),
    };
    const point = svg.createSVGPoint();
    point.x = anchor.x;
    point.y = anchor.y;
    const projected = point.matrixTransform(matrix);
    const local = {
      x: projected.x - bounds.left - canvas.clientLeft,
      y: projected.y - bounds.top - canvas.clientTop,
    };
    if (
      local.x < 0 ||
      local.x > size.width ||
      local.y < 0 ||
      local.y > size.height
    ) {
      panel.style.visibility = 'hidden';
      panel.removeAttribute('data-chart-tooltip-flow');
      return;
    }

    panel.style.setProperty(
      '--chart-tooltip-available-width',
      `${Math.max(0, size.width - 2 * inset)}px`,
    );
    const measured = panel.getBoundingClientRect();
    const position = placeChartDetail(local, size, measured, { axis, inset });
    // If the text is taller than the plot, keep it in the chart flow rather than cutting it off or intercepting plot gestures.
    panel.toggleAttribute(
      'data-chart-tooltip-flow',
      position.placement === 'flow',
    );
    if (position.placement !== 'flow') {
      const parentBounds = offsetParent.getBoundingClientRect();
      panel.style.left = `${bounds.left + canvas.clientLeft - parentBounds.left - offsetParent.clientLeft + offsetParent.scrollLeft + position.left}px`;
      panel.style.top = `${bounds.top + canvas.clientTop - parentBounds.top - offsetParent.clientTop + offsetParent.scrollTop + position.top}px`;
    }
    panel.style.visibility = 'visible';
  }

  update();
  const observer = new ResizeObserver(update);
  observer.observe(canvas);
  observer.observe(svg);
  observer.observe(panel, { box: 'border-box' });
  canvas.addEventListener('scroll', update, { passive: true });
  return () => {
    observer.disconnect();
    canvas.removeEventListener('scroll', update);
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

export function selectedVisibleReading<T extends { id: number | string }>(
  measurements: T[],
  selectedId: number | string | null,
): T | null {
  return (
    measurements.find((measurement) => measurement.id === selectedId) ?? null
  );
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
