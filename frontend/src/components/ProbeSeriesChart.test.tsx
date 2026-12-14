import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import type {
  ProbeReadingPoint,
  ProbeReadingSource,
  ZoneProbeReadings,
} from '../types';
import { buildProbeAverage, buildProbeSeries } from '../utils/probeSeries';
import ProbeSeriesChart from './ProbeSeriesChart';

const MINUTE = 60_000;
const raw = (time: number, value: number): ProbeReadingSource => [
  time,
  null,
  value.toFixed(2),
  1,
  value,
  value,
  time,
];
const probe = (id: number, sources: ProbeReadingSource[]) => ({
  id,
  code: `P${id}`,
  location: 'Bassin principal',
  is_active: true,
  external_channel: id,
  sampling_interval_seconds: 60,
  points: sources.map(() => [0, 0, null, null] as unknown as ProbeReadingPoint),
  point_sources: sources.map((source) => [source]),
});
const readings: ZoneProbeReadings = {
  zone_id: 7,
  start: '',
  end: '',
  resolution_minutes: 1,
  target_temperature_c: '22.00',
  monitoring: {
    has_collected_probes: true,
    last_reading_at: null,
    manual_entry_available: false,
    fallback_after_hours: 6,
  },
  probes: [probe(1, [raw(0, 22.6), raw(3 * MINUTE, 23.1)])],
};

const labels = {
  target: 'Consigne',
  mean: 'Moyenne',
  minimum: 'Min',
  maximum: 'Max',
  unit: '°C',
  keyboardDescription: 'Touches',
  average: 'Moyenne sondes',
  averageContributors: '{count} sondes contributrices',
};

const chartWindow = { start: 0, end: 10 * MINUTE };

function renderChart() {
  const view = render(
    <ProbeSeriesChart
      ariaLabel="Relevés des sondes"
      average={buildProbeAverage(readings)}
      domain={[20, 26]}
      height={320}
      labels={labels}
      locale="fr-FR"
      series={buildProbeSeries(readings)}
      target={22}
      window={chartWindow}
    />,
  );
  return {
    ...view,
    svg: view.container.querySelector('svg') as SVGSVGElement,
  };
}

function tooltip() {
  return document.querySelector('.probe-series-tooltip');
}

// jsdom has no layout, so the pointer x maps through zero-sized bounds.
const pointerX = 60;

beforeAll(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Object.defineProperty(SVGSVGElement.prototype, 'getScreenCTM', {
    configurable: true,
    value: () => null,
  });
});

describe('ProbeSeriesChart axes', () => {
  it('draws no y-axis ticks or labels when there is no domain', () => {
    const { container } = render(
      <ProbeSeriesChart
        ariaLabel="Relevés des sondes"
        average={[]}
        domain={null}
        height={320}
        labels={labels}
        locale="fr-FR"
        series={[]}
        target={null}
        window={chartWindow}
      />,
    );
    expect(container.querySelectorAll('.probe-series-grid')).toHaveLength(0);
    expect(container.querySelectorAll('.probe-series-grid text')).toHaveLength(
      0,
    );
  });

  it('keeps the y-axis ticks when a domain exists', () => {
    const view = renderChart();
    expect(
      view.container.querySelectorAll('.probe-series-grid').length,
    ).toBeGreaterThan(0);
  });
});

describe('ProbeSeriesChart tooltips', () => {
  it('shows the probe code and value, with no location line', () => {
    const view = renderChart();
    fireEvent.pointerMove(view.svg, {
      pointerType: 'mouse',
      clientX: pointerX,
    });
    const panel = tooltip() as HTMLElement;
    expect(panel).not.toBeNull();
    within(panel).getByText('P1');
    expect(panel.textContent).toMatch(/2[23]\.[16]/);
    expect(panel.textContent).not.toContain('Bassin principal');
  });

  it('carries no pin or close button', () => {
    const view = renderChart();
    expect(screen.queryAllByRole('button')).toEqual([]);
    fireEvent.pointerMove(view.svg, {
      pointerType: 'mouse',
      clientX: pointerX,
    });
    const panel = tooltip() as HTMLElement;
    expect(within(panel).queryAllByRole('button')).toEqual([]);
  });

  it('shows and hides the tooltip with the mouse pointer', () => {
    const view = renderChart();
    fireEvent.pointerMove(view.svg, {
      pointerType: 'mouse',
      clientX: pointerX,
    });
    expect(tooltip()).not.toBeNull();
    fireEvent.pointerLeave(view.svg, { pointerType: 'mouse' });
    expect(tooltip()).toBeNull();
  });

  it('shows the tooltip on keyboard focus and hides it on blur', () => {
    const view = renderChart();
    view.svg.focus();
    fireEvent.keyDown(view.svg, { key: 'ArrowRight' });
    expect(tooltip()).not.toBeNull();
    fireEvent.keyDown(view.svg, { key: 'Escape' });
    expect(tooltip()).toBeNull();

    fireEvent.keyDown(view.svg, { key: 'ArrowRight' });
    expect(tooltip()).not.toBeNull();
    fireEvent.blur(view.svg);
    expect(tooltip()).toBeNull();
  });

  it('keeps a touch-tapped tooltip open until Escape or a scroll', () => {
    const view = renderChart();
    fireEvent.pointerDown(view.svg, {
      pointerType: 'touch',
      clientX: pointerX,
    });
    fireEvent.pointerUp(view.svg, {
      pointerType: 'touch',
      clientX: pointerX,
    });
    const panel = tooltip() as HTMLElement;
    expect(panel.className).toContain('is-pinned');

    fireEvent.keyDown(view.svg, { key: 'Escape' });
    expect(tooltip()).toBeNull();

    fireEvent.pointerDown(view.svg, {
      pointerType: 'touch',
      clientX: pointerX,
    });
    fireEvent.pointerUp(view.svg, {
      pointerType: 'touch',
      clientX: pointerX,
    });
    expect((tooltip() as HTMLElement).className).toContain('is-pinned');
    fireEvent.scroll(window);
    expect(tooltip()).toBeNull();
  });
});
