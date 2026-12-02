import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { createTranslator } from '../i18n';
import chartStyles from '../styles/components/biological-trend-chart.css?raw';

import BiologicalTrendChart, {
  type TrendMeasurement,
  type TrendTemperature,
} from './BiologicalTrendChart';

const t = createTranslator('fr');
const labels = {
  chartTitle: t('chartTitle'),
  empty: t('chartEmpty'),
  ephyrae: t('ephyraeFull'),
  location: 'Emplacement',
  locationChange: t('locationPeriodChange'),
  missingReading: t('chartMissingReading'),
  movement: t('movementEvent'),
  polyps: t('polyps'),
  temperature: t('temperature'),
  dailyTemperature: t('dailyTemperatureAggregate'),
  temperatureLocale: 'fr',
  temperatureSincePreviousRecord: t('temperatureSincePreviousRecord'),
  historicalWeek: t('historicalTemperatureWeek'),
  historicalPeriod: t('historicalTemperaturePeriod'),
};

const measurements: TrendMeasurement[] = [
  {
    id: 1,
    date: '2026-01-10',
    polypCount: 5,
    ephyraeCount: 2,
    periodTemperature: {
      mean_c: '15.00',
      min_c: '14.00',
      max_c: '16.00',
      start: '2026-01-08',
      end: '2026-01-10',
    },
  },
  {
    id: 2,
    date: '2026-01-13',
    polypCount: 8,
    ephyraeCount: 4,
    periodTemperature: {
      mean_c: '15.48',
      min_c: '14.90',
      max_c: '17.00',
      start: '2026-01-11',
      end: '2026-01-13',
    },
  },
];

const temperatures: TrendTemperature[] = [
  {
    date: '2026-01-09',
    average_temperature_c: 15,
    min_temperature_c: 14,
    max_temperature_c: 16,
    zone_id: 7,
    zone_name: 'Zone 15 °C',
  },
  {
    date: '2026-01-10',
    average_temperature_c: 15,
    min_temperature_c: 14.5,
    max_temperature_c: 15.5,
    zone_id: 7,
    zone_name: 'Zone 15 °C',
  },
  {
    date: '2026-01-11',
    average_temperature_c: 16,
    min_temperature_c: 15,
    max_temperature_c: 17,
    zone_id: 8,
    zone_name: 'Zone 16 °C',
  },
  {
    date: '2026-01-12',
    average_temperature_c: 15.4,
    min_temperature_c: 14.9,
    max_temperature_c: 16.2,
    zone_id: 8,
    zone_name: 'Zone 16 °C',
  },
  {
    date: '2026-01-13',
    average_temperature_c: 15.2,
    min_temperature_c: 15,
    max_temperature_c: 15.6,
    zone_id: 8,
    zone_name: 'Zone 16 °C',
  },
];

function renderChart(recordMeasurements = measurements) {
  const view = render(
    <BiologicalTrendChart
      endDate="2026-01-31"
      labels={labels}
      measurements={recordMeasurements}
      startDate="2026-01-01"
      temperatures={temperatures}
    />,
  );
  return {
    ...view,
    canvas: view.container.querySelector('.bio-trend-canvas'),
    svg: view.container.querySelector('svg'),
  };
}

function tooltip() {
  return document.querySelector('.bio-trend-tooltip');
}

const secondRecord = () =>
  screen.getByRole('button', { name: /13 janv\. 2026, Polypes/ });
const temperaturePoint = () =>
  screen.getByRole('button', { name: /12 janv\. 2026, Température/ });

beforeAll(() => {
  document.documentElement.lang = 'fr';
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  // jsdom has no layout: keep tooltip measurement inert while content stays assertable.
  Object.defineProperty(SVGSVGElement.prototype, 'getScreenCTM', {
    configurable: true,
    value: () => null,
  });
});

describe('BiologicalTrendChart tooltips', () => {
  it('shows the period temperature on a record tooltip', () => {
    renderChart();
    fireEvent.mouseEnter(secondRecord());
    const panel = tooltip();
    expect(panel).not.toBeNull();
    expect(
      within(panel as HTMLElement).getByText(
        'Température depuis le relevé précédent',
      ),
    );
    expect(within(panel as HTMLElement).getByText('15,5 °C'));
  });

  it('shows no period temperature when the server reports none', () => {
    // Missing data is null, never zero: the record tooltip keeps its lines.
    renderChart([
      {
        id: 1,
        date: '2026-01-10',
        polypCount: 5,
        ephyraeCount: 2,
        periodTemperature: null,
      },
    ]);
    fireEvent.mouseEnter(
      screen.getByRole('button', { name: /10 janv\. 2026, Polypes/ }),
    );
    const panel = tooltip() as HTMLElement;
    expect(
      within(panel).queryByText('Température depuis le relevé précédent'),
    ).toBeNull();
    expect(within(panel).getByText('5'));
  });

  it('renders every temperature range at the smaller detail size', () => {
    renderChart();
    fireEvent.mouseEnter(secondRecord());
    const range = (tooltip() as HTMLElement).querySelector<HTMLElement>(
      '.chart-temperature-range',
    );
    expect(range).not.toBeNull();
    // The size comes from the token-backed class, never an inline value.
    expect(range?.className).toBe('chart-temperature-range');
    expect(range?.style.fontSize).toBe('');
    expect(range?.textContent).toContain('(14,9 – 17,0 °C)');

    fireEvent.mouseEnter(temperaturePoint());
    const detailRange = (tooltip() as HTMLElement).querySelector<HTMLElement>(
      '.chart-temperature-range',
    );
    expect(detailRange?.textContent).toContain('(14,9 – 16,2 °C)');
  });

  it('shows only the date and temperature on a temperature point', () => {
    renderChart();
    fireEvent.mouseEnter(temperaturePoint());
    const panel = tooltip() as HTMLElement;
    expect(within(panel).getByText('12 janv. 2026'));
    expect(within(panel).getByText('Température'));
    expect(within(panel).getByText('15,4 °C'));
    expect(within(panel).queryByText(/Zone \d+ °C/)).toBeNull();
    expect(within(panel).queryByText('Emplacement')).toBeNull();
  });

  it('carries no pin or close button', () => {
    const view = renderChart();
    expect(tooltip()).toBeNull();
    fireEvent.mouseEnter(secondRecord());
    const panel = tooltip() as HTMLElement;
    expect(within(panel).queryAllByRole('button')).toEqual([]);
    expect(screen.queryByRole('button', { name: /fermer/i })).toBeNull();
    // A click on the point neither pins nor dismisses the hovered detail.
    fireEvent.click(secondRecord());
    expect((tooltip() as HTMLElement).className).not.toContain('is-pinned');
    expect(tooltip()).not.toBeNull();
    // A click on the plot background dismisses it.
    fireEvent.click(view.svg as Element);
    expect(tooltip()).toBeNull();
  });

  it('shows and hides the record tooltip with the pointer', () => {
    renderChart();
    fireEvent.mouseEnter(secondRecord());
    expect(tooltip()).not.toBeNull();
    fireEvent.mouseLeave(secondRecord());
    expect(tooltip()).toBeNull();
  });

  it('shows the tooltip on keyboard focus and hides it on Escape or blur', () => {
    renderChart();
    fireEvent.focus(secondRecord());
    expect(tooltip()).not.toBeNull();
    fireEvent.keyDown(secondRecord(), { key: 'Escape' });
    expect(tooltip()).toBeNull();

    fireEvent.focus(secondRecord());
    expect(tooltip()).not.toBeNull();
    fireEvent.blur(secondRecord());
    expect(tooltip()).toBeNull();
  });

  it('keeps the screen-reader summary on the point and the tooltip group', () => {
    renderChart();
    fireEvent.mouseEnter(secondRecord());
    const panel = tooltip() as HTMLElement;
    expect(panel.getAttribute('role')).toBe('group');
    expect(panel.getAttribute('aria-label')).toBe('13 janv. 2026');
    expect(secondRecord().getAttribute('aria-label')).toContain(
      'Température depuis le relevé précédent: 15,5 °C (14,9 – 17,0 °C)',
    );
  });

  it('pins a touch-revealed tooltip until a scroll or a tap elsewhere', () => {
    const view = renderChart();
    fireEvent.pointerDown(view.svg as Element, { pointerType: 'touch' });
    // Mobile browsers send compatible hover events after the tap.
    fireEvent.mouseEnter(secondRecord());
    const panel = tooltip() as HTMLElement;
    expect(panel.className).toContain('is-pinned');

    fireEvent.scroll(window);
    expect(tooltip()).toBeNull();

    fireEvent.pointerDown(view.svg as Element, { pointerType: 'touch' });
    fireEvent.mouseEnter(secondRecord());
    expect((tooltip() as HTMLElement).className).toContain('is-pinned');
    fireEvent.click(view.svg as Element);
    expect(tooltip()).toBeNull();
  });
});

describe('BiologicalTrendChart temperature step line', () => {
  it('draws weekly and isolated daily readings as dots and keeps connected zero visible', () => {
    const { container } = render(
      <>
        <style>{chartStyles}</style>
        <BiologicalTrendChart
          endDate="2026-01-31"
          labels={labels}
          measurements={[]}
          startDate="2026-01-01"
          temperatures={[
            {
              date: '2026-01-08',
              average_temperature_c: 0,
              week: {
                id: 1,
                year: 2026,
                number: 2,
                start: '2026-01-05',
                end: '2026-01-11',
                valueText: '0.0',
              },
            },
            {
              date: '2026-01-15',
              average_temperature_c: 12,
              week: {
                id: 2,
                year: 2026,
                number: 3,
                start: '2026-01-12',
                end: '2026-01-18',
                valueText: '12.0',
              },
            },
            { date: '2026-01-22', average_temperature_c: 15 },
          ]}
        />
      </>,
    );
    expect(
      container.querySelectorAll('path.bio-trend-line.is-temperature'),
    ).toHaveLength(1);
    const weeklyZero = screen.getByRole('button', { name: /Semaine 2, 2026/ });
    const weeklyNonzero = screen.getByRole('button', {
      name: /Semaine 3, 2026/,
    });
    const isolatedDaily = screen.getByRole('button', {
      name: /22 janv\. 2026, Température/,
    });
    const dot = (point: HTMLElement) =>
      point.querySelector('circle.bio-trend-temperature-marker');
    const zeroDot = dot(weeklyZero);
    expect(zeroDot?.classList.contains('is-zero')).toBe(true);
    expect(zeroDot?.classList.contains('is-isolated')).toBe(false);
    expect(zeroDot && getComputedStyle(zeroDot).opacity).toBe('1');
    const nonzeroDot = dot(weeklyNonzero);
    expect(nonzeroDot && getComputedStyle(nonzeroDot).opacity).toBe('0');
    const isolatedDot = dot(isolatedDaily);
    expect(isolatedDot && getComputedStyle(isolatedDot).opacity).toBe('1');
    expect(
      container.querySelector('.bio-trend-week-span, rect.is-weekly'),
    ).toBeNull();
  });

  it('keeps the setpoint fill tooltip identical to the historical weekly tooltip', () => {
    const week = (
      id: number | string,
      number: number,
      start: string,
      end: string,
      valueText: string,
      zoneId?: number,
    ) => ({
      date: '2026-01-22',
      average_temperature_c: Number(valueText),
      zone_id: zoneId,
      week: { id, year: 2026, number, start, end, valueText },
    });
    render(
      <BiologicalTrendChart
        endDate="2026-02-28"
        labels={labels}
        measurements={[]}
        startDate="2026-01-01"
        temperatures={[
          week(11, 3, '2026-01-19', '2026-01-25', '15.2'),
          week(
            'zone_setpoint:8:2026-01-26',
            4,
            '2026-01-26',
            '2026-02-01',
            '15.0',
            8,
          ),
        ]}
      />,
    );
    const markers = screen.getAllByRole('button', { name: /Semaine/ });
    expect(markers).toHaveLength(2);

    fireEvent.mouseEnter(markers[1]);
    let panel = tooltip() as HTMLElement;
    expect(within(panel).getByText('Semaine 4, 2026'));
    expect(within(panel).getByText('Température (°C)'));
    expect(within(panel).getByText('15.0'));
    expect(within(panel).getByText('Mesuré pour la période :'));
    expect(within(panel).getByText('26 janv. 2026 - 1 févr. 2026'));

    fireEvent.mouseLeave(markers[1]);
    fireEvent.mouseEnter(markers[0]);
    panel = tooltip() as HTMLElement;
    expect(within(panel).getByText('Semaine 3, 2026'));
    expect(within(panel).getByText('Température (°C)'));
    expect(within(panel).getByText('15.2'));
    expect(within(panel).getByText('Mesuré pour la période :'));
    expect(within(panel).getByText('19 janv. 2026 - 25 janv. 2026'));
  });

  it('raises a solid vertical step exactly at the movement date between two zones', () => {
    const move = '2026-01-10T15:00:00Z';
    const daily = (date: string, zoneId: number, value: number) => ({
      date,
      average_temperature_c: value,
      min_temperature_c: value - 0.5,
      max_temperature_c: value + 0.5,
      zone_id: zoneId,
      zone_name: `Zone ${zoneId}`,
    });
    const view = render(
      <>
        <style>{chartStyles}</style>
        <BiologicalTrendChart
          endDate="2026-01-31"
          events={[
            {
              id: 1,
              kind: 'movement',
              date: '2026-01-10',
              instant: move,
              title: 'Déplacement',
            },
          ]}
          labels={labels}
          locations={[
            { id: 1, name: 'Zone 7', startsAt: '2026-01-01', endsAt: move },
            { id: 2, name: 'Zone 8', startsAt: move, endsAt: null },
          ]}
          measurements={[]}
          startDate="2026-01-01"
          temperatures={[
            daily('2026-01-09', 7, 15),
            daily('2026-01-10', 7, 15.2),
            daily('2026-01-11', 8, 16),
            daily('2026-01-12', 8, 15.9),
          ]}
        />
      </>,
    );
    const paths = Array.from(
      (view.container.querySelector('svg') as Element).querySelectorAll(
        'path.bio-trend-line.is-temperature',
      ),
    );
    expect(paths).toHaveLength(3);
    expect(paths.map((path) => path.getAttribute('class') ?? '')).toEqual(
      expect.arrayContaining(['bio-trend-line is-temperature']),
    );
    for (const path of paths) {
      expect(path.getAttribute('class')).not.toContain('is-uncertain');
      expect(path.getAttribute('stroke-dasharray') ?? 'none').toBe('none');
      expect(
        getComputedStyle(path).getPropertyValue('stroke-dasharray') || 'none',
      ).toBe('none');
    }
    expect(
      paths.map((path) => (path.getAttribute('d')?.match(/H/g) ?? []).length),
    ).toEqual([1, 2, 1]);
    const stepPath = paths[1].getAttribute('d') as string;
    expect(stepPath).toMatch(/^M[0-9.]+,[0-9.]+H[0-9.]+V[0-9.]+H[0-9.]+$/);
    const stepX = Number(stepPath.match(/H([0-9.]+)V/)?.[1]);
    const marker = document.querySelector('g.bio-trend-event.is-movement');
    const markerX = Number(
      marker?.getAttribute('transform')?.match(/translate\(([0-9.-]+)/)?.[1],
    );
    expect(stepX).toBe(markerX);
    const movementLine = marker?.querySelector('.bio-trend-event-line');
    expect(
      movementLine &&
        getComputedStyle(movementLine).getPropertyValue('stroke-dasharray'),
    ).toBe('4 3');
  });
});
