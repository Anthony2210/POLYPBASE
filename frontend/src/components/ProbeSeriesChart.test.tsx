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
  noReading: 'Sans mesure',
  omittedSeries: 'Séries non affichées : {count}',
  keyboardDescription: 'Touches',
  average: 'Moyenne sondes',
  averageContributors: '{count} sondes contributrices',
};

const chartWindow = { start: 0, end: 10 * MINUTE };

function renderChart(
  data = readings,
  onZoom?: (start: number, end: number) => void,
) {
  const view = render(
    <ProbeSeriesChart
      ariaLabel="Relevés des sondes"
      average={buildProbeAverage(data)}
      domain={[20, 26]}
      height={320}
      labels={labels}
      locale="fr-FR"
      onZoom={onZoom}
      series={buildProbeSeries(data)}
      target={22}
      window={chartWindow}
    />,
  );
  return {
    ...view,
    svg: view.container.querySelector('svg') as SVGSVGElement,
  };
}

function readingLabel() {
  return document.querySelector<HTMLElement>('.probe-series-reading-label');
}

const pointer = { clientX: 44, clientY: 210 };
const touch = {
  ...pointer,
  pointerType: 'touch',
  pointerId: 1,
  isPrimary: true,
};

beforeAll(() => {
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(640);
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

describe('ProbeSeriesChart reading label', () => {
  it('shows the probe code and value, with no location line', () => {
    const view = renderChart();
    fireEvent.pointerMove(view.svg, {
      pointerType: 'mouse',
      ...pointer,
    });
    const panel = readingLabel() as HTMLElement;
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
      ...pointer,
    });
    const panel = readingLabel() as HTMLElement;
    expect(within(panel).queryAllByRole('button')).toEqual([]);
  });

  it('shows and hides the label with the mouse pointer', () => {
    const view = renderChart();
    fireEvent.pointerMove(view.svg, {
      pointerType: 'mouse',
      ...pointer,
    });
    expect(readingLabel()).not.toBeNull();
    fireEvent.pointerLeave(view.svg, { pointerType: 'mouse' });
    expect(readingLabel()).toBeNull();
  });

  it('shows the label on keyboard focus and hides it on blur', () => {
    const view = renderChart();
    view.svg.focus();
    fireEvent.keyDown(view.svg, { key: 'ArrowRight' });
    expect(readingLabel()).not.toBeNull();
    fireEvent.keyDown(view.svg, { key: 'Escape' });
    expect(readingLabel()).toBeNull();

    fireEvent.keyDown(view.svg, { key: 'ArrowRight' });
    expect(readingLabel()).not.toBeNull();
    fireEvent.blur(view.svg);
    expect(readingLabel()).toBeNull();
  });

  it('slides to read on touch without zooming, repositions on scroll, and dismisses outside', () => {
    const onZoom = vi.fn();
    const view = renderChart(readings, onZoom);
    fireEvent.pointerDown(view.svg, touch);
    expect(readingLabel()).toBeNull();
    fireEvent.pointerMove(view.svg, { ...touch, clientX: 218 });
    expect(readingLabel()?.textContent).toContain('23.1°C');
    expect(readingLabel()?.parentElement).toBe(document.body);
    fireEvent.pointerUp(view.svg, { ...touch, clientX: 218 });
    expect(onZoom).not.toHaveBeenCalled();
    fireEvent.scroll(window);
    expect(readingLabel()).not.toBeNull();
    fireEvent.pointerDown(document.body, touch);
    expect(readingLabel()).toBeNull();
  });

  it('does not start a reading during a vertical touch gesture', () => {
    const view = renderChart();
    fireEvent.pointerDown(view.svg, touch);
    fireEvent.pointerMove(view.svg, { ...touch, clientX: 45, clientY: 235 });
    fireEvent.pointerCancel(view.svg, touch);
    expect(readingLabel()).toBeNull();
  });

  it('shows absence within a gap and keeps zero and a negative reading at the edges', () => {
    const view = renderChart({
      ...readings,
      probes: [probe(1, [raw(0, 0), raw(10 * MINUTE, -1.2)])],
    });
    const hover = (clientX: number) =>
      fireEvent.pointerMove(view.svg, {
        ...pointer,
        pointerType: 'mouse',
        clientX,
      });
    hover(44);
    expect(readingLabel()?.textContent).toContain('0.0°C');
    hover(334);
    expect(readingLabel()?.textContent).toContain('Sans mesure');
    expect(readingLabel()?.textContent).not.toContain('°C');
    hover(624);
    expect(readingLabel()?.textContent).toContain('-1.2°C');
  });

  it('counts omitted series while announcing them and missing values on the keyboard', () => {
    const view = renderChart({
      ...readings,
      probes: [
        probe(1, [raw(0, 0)]),
        probe(2, [raw(5 * MINUTE, 12)]),
        probe(3, [raw(0, 3)]),
        probe(4, [raw(0, 4)]),
        probe(5, [raw(0, -5)]),
      ],
    });
    view.svg.focus();
    fireEvent.keyDown(view.svg, { key: 'ArrowRight' });
    const label = readingLabel() as HTMLElement;
    within(label).getByText('Séries non affichées : 1');
    expect(label.textContent).not.toContain('P5');
    const status = screen.getByRole('status');
    expect(status.textContent).toContain('P2: Sans mesure');
    expect(status.textContent).toContain('P5: -5.0°C');
  });
});
