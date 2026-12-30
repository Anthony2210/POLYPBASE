import { describe, expect, it } from 'vitest';

import {
  findNearestChartItem,
  formatPeriodTemperature,
  placeChartReadingLabel,
} from './chartBiology';

describe('formatPeriodTemperature', () => {
  it('formats the mean and both bounds through the one-decimal formatter', () => {
    expect(
      formatPeriodTemperature(
        {
          mean_c: '15.20833333333333333333333333',
          min_c: '14.90',
          max_c: '15.63',
          start: '2026-03-04',
          end: '2026-03-12',
        },
        'en',
      ),
    ).toEqual({ value: '15.2 °C', range: '(14.9 – 15.6 °C)' });
  });

  it('uses the fr locale when provided', () => {
    expect(
      formatPeriodTemperature(
        {
          mean_c: '15.25',
          min_c: '14.00',
          max_c: '16.50',
          start: '2026-03-04',
          end: '2026-03-12',
        },
        'fr',
      ),
    ).toEqual({ value: '15,3 °C', range: '(14,0 – 16,5 °C)' });
  });

  it('keeps a real zero value and never hides it as missing', () => {
    expect(
      formatPeriodTemperature(
        {
          mean_c: '0.00',
          min_c: '0.00',
          max_c: '0.00',
          start: '2026-01-06',
          end: '2026-01-15',
        },
        'fr',
      ),
    ).toEqual({ value: '0,0 °C', range: '(0,0 – 0,0 °C)' });
  });

  it('hides the range when either bound is unknown', () => {
    expect(
      formatPeriodTemperature(
        {
          mean_c: '15.00',
          min_c: null,
          max_c: '15.20',
          start: '2026-01-06',
          end: '2026-01-15',
        },
        'fr',
      ),
    ).toEqual({ value: '15,0 °C', range: null });
    expect(
      formatPeriodTemperature(
        {
          mean_c: '15.00',
          min_c: '14.80',
          max_c: null,
          start: '2026-01-06',
          end: '2026-01-15',
        },
        'fr',
      ),
    ).toEqual({ value: '15,0 °C', range: null });
  });

  it('reports nothing without data: missing is never zero', () => {
    expect(formatPeriodTemperature(null, 'fr')).toBeNull();
  });
});

describe('placeChartReadingLabel', () => {
  const baseBounds = {
    chartLeft: 100,
    chartRight: 900,
    chartTop: 190,
    plotTop: 200,
    axisBottom: 600,
    viewportLeft: 0,
    viewportTop: 0,
    viewportWidth: 1440,
    viewportHeight: 900,
  };

  it('centers above the plot over a middle point without covering the curves', () => {
    const result = placeChartReadingLabel(500, baseBounds, {
      width: 240,
      height: 54,
    });
    expect(result.left).toBe(380);
    expect(result.top).toBe(200 - 4 - 54);
    expect(result.top + 54).toBeLessThan(baseBounds.plotTop);
    expect(result.mode).toBe('above');
  });

  it('clamps first and last points inside the chart width', () => {
    const first = placeChartReadingLabel(120, baseBounds, {
      width: 240,
      height: 54,
    });
    expect(first.left).toBe(104);

    const last = placeChartReadingLabel(890, baseBounds, {
      width: 240,
      height: 54,
    });
    expect(last.left + 240).toBe(896);
  });

  it.each([24, -120])(
    'places the full label after the axis when the plot starts at %d',
    (plotTop) => {
      const result = placeChartReadingLabel(
        500,
        { ...baseBounds, chartTop: plotTop - 10, plotTop },
        { width: 240, height: 60 },
      );
      expect(result).toMatchObject({ mode: 'below', left: 380, top: 604 });
    },
  );

  it('pins one line to the visible chart top when neither end fits', () => {
    const panel = { width: 240, height: 60 };
    const compactPanel = { width: 150, height: 28 };
    expect(
      placeChartReadingLabel(
        500,
        {
          ...baseBounds,
          chartTop: -100,
          plotTop: -90,
          axisBottom: 880,
        },
        panel,
        { compactPanel },
      ),
    ).toMatchObject({ mode: 'compact', left: 425, top: 8 });
    expect(
      placeChartReadingLabel(
        500,
        {
          ...baseBounds,
          chartTop: 20,
          plotTop: 30,
          axisBottom: 880,
        },
        panel,
        { compactPanel },
      ),
    ).toMatchObject({ mode: 'compact', top: 20 });
  });

  it('waits for clearance before promoting a fallback during a small scroll', () => {
    const panel = { width: 240, height: 60 };
    const at = (plotTop: number, axisBottom: number) => ({
      ...baseBounds,
      plotTop,
      axisBottom,
    });
    expect(
      placeChartReadingLabel(500, at(71, 600), panel, { previous: 'above' })
        .mode,
    ).toBe('below');
    expect(
      placeChartReadingLabel(500, at(73, 600), panel, { previous: 'below' })
        .mode,
    ).toBe('below');
    expect(
      placeChartReadingLabel(500, at(85, 600), panel, { previous: 'below' })
        .mode,
    ).toBe('above');
    expect(
      placeChartReadingLabel(500, at(24, 827), panel, { previous: 'compact' })
        .mode,
    ).toBe('compact');
    expect(
      placeChartReadingLabel(500, at(24, 816), panel, { previous: 'compact' })
        .mode,
    ).toBe('below');
    expect(
      placeChartReadingLabel(500, at(74, 880), panel, { previous: 'below' })
        .mode,
    ).toBe('above');
  });

  it('stays inside narrow screen edges and scrolled containers', () => {
    const result = placeChartReadingLabel(
      200,
      {
        chartLeft: 0,
        chartRight: 375,
        chartTop: 130,
        plotTop: 140,
        axisBottom: 480,
        viewportLeft: 0,
        viewportTop: 0,
        viewportWidth: 375,
        viewportHeight: 667,
      },
      { width: 390, height: 64 },
    );
    expect(result.availableWidth).toBe(359);
    expect(result.left).toBe(8);
  });
});

describe('findNearestChartItem', () => {
  const candidates = [
    { item: 'record-1', x: 100, ys: [120, 180], kind: 'record' as const },
    { item: 'record-2', x: 300, ys: [80, 190], kind: 'record' as const },
    { item: 'subculture-2', x: 300, ys: [150], kind: 'record' as const },
    { item: 'diamond-2', x: 300, ys: [10], kind: 'diamond' as const },
    { item: 'move-3', x: 500, ys: [], kind: 'event' as const },
    { item: 'temp-mid', x: 200, ys: [160], kind: 'temperature' as const },
  ];

  it('reads the nearest record or event anywhere in the plot without aiming', () => {
    expect(
      findNearestChartItem({ x: 130, y: 40 }, candidates, { plotTop: 24 }),
    ).toBe('record-1');
    expect(
      findNearestChartItem({ x: 460, y: 90 }, candidates, { plotTop: 24 }),
    ).toBe('move-3');
  });

  it('reads a temperature point on a day without a record when pointing near it', () => {
    expect(
      findNearestChartItem({ x: 202, y: 162 }, candidates, { plotTop: 24 }),
    ).toBe('temp-mid');
    // Far vertically from the temperature curve -> nearest record wins.
    expect(
      findNearestChartItem({ x: 195, y: 50 }, candidates, { plotTop: 24 }),
    ).toBe('record-1');
  });

  it('separates same-day record, subculture point, and subculture diamond by vertical position', () => {
    expect(
      findNearestChartItem({ x: 300, y: 10 }, candidates, { plotTop: 24 }),
    ).toBe('diamond-2');
    expect(
      findNearestChartItem({ x: 300, y: 82 }, candidates, { plotTop: 24 }),
    ).toBe('record-2');
    expect(
      findNearestChartItem({ x: 300, y: 148 }, candidates, { plotTop: 24 }),
    ).toBe('subculture-2');
  });
});
