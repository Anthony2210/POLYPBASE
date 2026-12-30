import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { createTranslator } from '../i18n';

import BiologicalTrendChart, {
  type TrendEvent,
  type TrendLocation,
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
  movements: t('movementLegend'),
  polyps: t('polyps'),
  estimated: t('measurementEstimation'),
  temperature: t('temperature'),
  dailyTemperature: t('temperature'),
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

describe('BiologicalTrendChart movement legend', () => {
  it.each(['historical_movement', 'historical_reconstruction'] as const)(
    'toggles a chart with only %s markers without hiding the legend outside the range',
    async (kind) => {
      const user = userEvent.setup();
      const chart = (startDate: string) => (
        <BiologicalTrendChart
          endDate="2026-01-31"
          events={[
            {
              id: 'historical:1',
              kind,
              date: '2026-01-10',
              title: 'Déplacement',
            },
          ]}
          labels={labels}
          measurements={[]}
          startDate={startDate}
        />
      );
      const { rerender } = render(chart('2026-01-01'));
      const toggle = screen.getByRole('button', { name: 'Déplacements' });
      const marker = { name: /^Déplacement - / };
      expect(screen.getByRole('button', marker)).toBeTruthy();
      await user.click(toggle);
      expect(screen.queryByRole('button', marker)).toBeNull();
      rerender(chart('2026-01-20'));
      expect(
        screen.getByRole('button', { name: 'Déplacements', pressed: false }),
      ).toBe(toggle);
      await user.click(toggle);
      expect(screen.queryByRole('button', marker)).toBeNull();
      rerender(chart('2026-01-01'));
      expect(screen.getByRole('button', marker)).toBeTruthy();
    },
  );

  it('keeps a date-only stop marker on the last tracked day inside the range', () => {
    render(
      <BiologicalTrendChart
        endDate="2026-01-12"
        events={[
          {
            id: 'repaired-stop',
            kind: 'deactivation',
            date: '2026-01-12',
            instant: '2026-01-13T04:30:00Z',
            displayDateOnly: true,
            title: 'Désactivation',
          },
        ]}
        labels={labels}
        measurements={[]}
        startDate="2026-01-01"
      />,
    );
    const marker = screen.getByRole('button', { name: /^Désactivation - / });
    expect(marker.getAttribute('aria-label')).not.toContain('UTC');
  });

  it('hides recorded movement markers without hiding lifecycle markers and restores their detail', async () => {
    const user = userEvent.setup();
    const { container } = render(
      <>
        <BiologicalTrendChart
          endDate="2026-01-31"
          events={[
            {
              id: 'move',
              kind: 'movement',
              date: '2026-01-10',
              title: 'Déplacement',
              detail: 'Zone 7 -> Zone 8',
            },
            {
              id: 'deactivation',
              kind: 'deactivation',
              date: '2026-01-12',
              title: 'Désactivation',
            },
            {
              id: 'reactivation',
              kind: 'reactivation',
              date: '2026-01-14',
              title: 'Réactivation',
            },
          ]}
          labels={labels}
          measurements={[]}
          startDate="2026-01-01"
        />
      </>,
    );
    const movement = container.querySelector<SVGGElement>(
      'g.bio-trend-event.is-movement',
    );
    const toggle = screen.getByRole('button', { name: 'Déplacements' });
    expect(movement).not.toBeNull();
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    fireEvent.focus(movement as SVGGElement);
    const movementTooltip = tooltip();
    expect(movementTooltip).not.toBeNull();
    expect(
      within(movementTooltip as HTMLElement).getByText('Déplacement')
        .textContent,
    ).toBe('Déplacement');

    fireEvent.click(toggle);

    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    expect(container.querySelector('g.bio-trend-event.is-movement')).toBeNull();
    expect(
      container.querySelector('g.bio-trend-event.is-deactivation'),
    ).not.toBeNull();
    expect(
      container.querySelector('g.bio-trend-event.is-reactivation'),
    ).not.toBeNull();
    expect(tooltip()).toBeNull();

    await user.click(toggle);

    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(
      container.querySelector('g.bio-trend-event.is-movement'),
    ).not.toBeNull();
  });
});

describe('BiologicalTrendChart tooltips', () => {
  it('marks estimated counts and identifies them in the tooltip', () => {
    const { container } = renderChart([
      {
        id: 1,
        date: '2026-01-10',
        polypCount: 0,
        polypCountEstimated: true,
        ephyraeCount: 2,
        ephyraeCountEstimated: true,
        periodTemperature: null,
      },
    ]);
    expect(container.querySelector('.bio-trend-dot.is-polyps')).not.toBeNull();
    expect(
      container.querySelector('.bio-trend-dot.is-polyps.is-estimated'),
    ).toBeNull();
    fireEvent.mouseEnter(
      screen.getByRole('button', { name: /10 janv\. 2026, Polypes/ }),
    );
    expect(within(tooltip() as HTMLElement).getByText('0*')).toBeTruthy();
    expect(within(tooltip() as HTMLElement).getByText('2*')).toBeTruthy();
    expect(
      within(tooltip() as HTMLElement).getByText('* Estimation'),
    ).toBeTruthy();
  });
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

const syntheticWeek = (
  id: number | string,
  date: string,
  start: string,
  end: string,
  value: number,
  zone_id: number,
  bounds: NonNullable<
    Pick<TrendTemperature, 'display_starts_at' | 'display_ends_at'>
  > = {},
): TrendTemperature => ({
  date,
  zone_id,
  average_temperature_c: value,
  ...bounds,
  source_kind: typeof id === 'string' ? 'zone_setpoint' : 'historical_weekly',
  week: { id, start, end, year: 2026, number: 2, valueText: String(value) },
});

function renderTemperatureCoverage(
  temperatures: TrendTemperature[],
  events: TrendEvent[] = [],
  locations: TrendLocation[] = [],
  startDate = '2026-01-05',
  endDate = '2026-02-02',
) {
  const view = render(
    <BiologicalTrendChart
      {...{
        startDate,
        endDate,
        labels,
        temperatures,
        measurements: [],
        events,
        locations,
      }}
    />,
  );
  return {
    path:
      view.container
        .querySelector('.bio-trend-line.is-temperature')
        ?.getAttribute('d') ?? '',
    markerXs: Array.from(
      view.container.querySelectorAll('g.bio-trend-event.is-movement'),
      (marker) =>
        Number(
          marker.getAttribute('transform')?.match(/translate\(([0-9.-]+)/)?.[1],
        ),
    ),
  };
}

function verticalSteps(path: string) {
  return Array.from(path.matchAll(/H([0-9.]+)V([0-9.]+)/g), ([, x, y]) => ({
    x: Number(x),
    y: Number(y),
  }));
}

function temperatureMarker(point: HTMLElement) {
  const marker = point.querySelector('circle.bio-trend-temperature-marker');
  return {
    x: Number(marker?.getAttribute('cx')),
    y: Number(marker?.getAttribute('cy')),
  };
}

describe('BiologicalTrendChart temperature step line', () => {
  it('uses the exact boundaries of several moves before the weekly anchor, including an equal-temperature move', () => {
    const instants = [
      '2026-01-07T08:00:00Z',
      '2026-01-07T13:00:00Z',
      '2026-01-07T20:00:00Z',
    ];
    const events = instants.map(
      (instant, i): TrendEvent => ({
        id: i,
        kind: 'movement',
        date: instant,
        instant,
        title: 'Synthetic transfer',
      }),
    );
    const points = [
      syntheticWeek(1, '2026-01-08', '2026-01-05', '2026-01-11', 12, 1, {
        display_ends_at: instants[0],
      }),
      syntheticWeek('fill-2', '2026-01-07', '2026-01-07', '2026-01-07', 0, 2, {
        display_starts_at: instants[0],
        display_ends_at: instants[1],
      }),
      syntheticWeek('fill-3', '2026-01-07', '2026-01-07', '2026-01-07', 20, 3, {
        display_starts_at: instants[1],
        display_ends_at: instants[2],
      }),
      syntheticWeek('fill-4', '2026-01-09', '2026-01-07', '2026-01-11', 20, 4, {
        display_starts_at: instants[2],
      }),
    ];
    const { path, markerXs } = renderTemperatureCoverage(points, events);
    expect(markerXs).toHaveLength(3);
    expect(markerXs[0]).toBeLessThan(markerXs[1]);
    expect(markerXs[1]).toBeLessThan(markerXs[2]);
    const steps = verticalSteps(path);
    expect(steps.map(({ x }) => x)).toEqual(markerXs.slice(0, 2));
    expect(path).toContain(`H${markerXs[2]}H`);
    expect(path).toMatch(/^M[\d.,]+(?:[HV][\d.]+)+$/);
    const week = screen.getByRole('button', { name: /Semaine 2, 2026.*12/ });
    expect(temperatureMarker(week).x).toBeLessThan(markerXs[0]);
    fireEvent.mouseEnter(week);
    expect(
      within(tooltip() as HTMLElement).getByText(
        '5 janv. 2026 - 11 janv. 2026',
      ),
    ).toBeTruthy();
    expect(
      temperatureMarker(
        screen.getByRole('button', { name: /Semaine 2, 2026.*: 0 °C/ }),
      ).y,
    ).toBe(steps[0].y);
  });

  it('holds a manual override only for its day, resumes the same weekly value, then connects fill and probe days', () => {
    const weekly = syntheticWeek(
      1,
      '2026-01-08',
      '2026-01-05',
      '2026-01-11',
      12,
      1,
    );
    const fill = syntheticWeek(
      'fill',
      '2026-01-13',
      '2026-01-12',
      '2026-01-14',
      17,
      1,
    );
    const daily = (
      date: string,
      average_temperature_c: number,
      computed_from_probes: boolean,
    ): TrendTemperature => ({
      date,
      average_temperature_c,
      computed_from_probes,
      zone_id: 1,
    });
    const { path } = renderTemperatureCoverage([
      weekly,
      fill,
      daily('2026-01-08', 0, false),
      daily('2026-01-15', 18, true),
      daily('2026-01-16', 19, true),
      daily('2026-01-19', 19, true),
    ]);
    // One supported run. The isolated probe after the outage remains a dot.
    expect(path.match(/M/g)).toHaveLength(1);
    const [manualStart, manualEnd, fillStart, probeStart, probeNext] =
      verticalSteps(path);
    expect(
      temperatureMarker(
        screen.getByRole('button', { name: /8 janv\. 2026, Température/ }),
      ),
    ).toEqual(manualStart);
    const weeklyMarker = temperatureMarker(
      screen.getByRole('button', { name: /Semaine 2, 2026.*12/ }),
    );
    expect(weeklyMarker.y).toBe(manualEnd.y);
    expect(weeklyMarker.x).toBeLessThan(manualStart.x);
    expect(manualEnd.x - manualStart.x).toBeCloseTo(probeNext.x - probeStart.x);
    expect(fillStart.x).toBeGreaterThan(manualEnd.x);
    expect(
      screen
        .getByRole('button', { name: /19 janv\. 2026, Température/ })
        .querySelector('.is-isolated'),
    ).not.toBeNull();
  });

  it('resumes weekly coverage after an overlapping probe day and does not choose between conflicting daily observations', () => {
    const weekly = syntheticWeek(
      1,
      '2026-01-08',
      '2026-01-05',
      '2026-01-11',
      12,
      1,
    );
    const probe = {
      date: '2026-01-07',
      average_temperature_c: 20,
      computed_from_probes: true,
      zone_id: 1,
    };
    const conflict = { ...probe, date: '2026-01-09' };
    const { path } = renderTemperatureCoverage([
      weekly,
      probe,
      conflict,
      { ...conflict, zone_id: 2, average_temperature_c: 22 },
    ]);
    const steps = verticalSteps(path);
    expect(steps).toHaveLength(2);
    expect(path.match(/M/g)).toHaveLength(2);
    expect(
      temperatureMarker(
        screen.getByRole('button', { name: /7 janv\. 2026, Température/ }),
      ),
    ).toEqual(steps[0]);
    const overlapping = screen.getAllByRole('button', {
      name: /9 janv\. 2026, Température/,
    });
    const [a, b] = overlapping.map(temperatureMarker);
    expect(a.x).toBe(b.x);
    expect(a.y).not.toBe(b.y);
    expect(
      overlapping.every((point) => point.querySelector('.is-isolated') != null),
    ).toBe(true);
  });

  it('breaks coverage at missing weeks and inactivity without extending a manual reading across a zoom boundary', () => {
    const weekly = syntheticWeek(
      1,
      '2026-01-08',
      '2026-01-05',
      '2026-01-11',
      12,
      1,
    );
    const later = syntheticWeek(
      2,
      '2026-01-22',
      '2026-01-19',
      '2026-01-25',
      20,
      1,
    );
    const manual = {
      date: '2026-01-08',
      average_temperature_c: 0,
      computed_from_probes: false,
    };
    const events: TrendEvent[] = [
      {
        id: 'stop',
        kind: 'deactivation',
        date: '2026-01-21',
        instant: '2026-01-21T10:00:00Z',
        title: 'Stopped',
      },
      {
        id: 'start',
        kind: 'reactivation',
        date: '2026-01-23',
        instant: '2026-01-23T10:00:00Z',
        title: 'Resumed',
      },
    ];
    const { path } = renderTemperatureCoverage(
      [weekly, manual, later],
      events,
      [],
      '2026-01-09',
    );
    expect(path.match(/M/g)).toHaveLength(3);
    expect(path).not.toContain('V');
    expect(
      screen.queryByRole('button', { name: /8 janv\. 2026, Température/ }),
    ).toBeNull();
  });
  it('draws weekly and isolated daily readings as dots and keeps connected zero visible', () => {
    const { container } = render(
      <>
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

  it.each([
    // A transfer (or deactivation) closes the last stay after every record.
    ['after the last record', '2026-01-14T12:00:00Z', 1],
    // A record dated after the last stay ended starts a new segment.
    ['before the last record', '2026-01-12T12:00:00Z', 2],
  ])(
    'keeps records connected when the last stay closes %s, else splits them',
    (_case, endsAt, segments) => {
      const { container } = render(
        <BiologicalTrendChart
          endDate="2026-01-31"
          labels={labels}
          locations={[
            { id: 1, name: 'Zone 7', startsAt: '2026-01-01', endsAt },
          ]}
          measurements={measurements}
          startDate="2026-01-01"
          temperatures={[]}
        />,
      );
      for (const series of ['is-polyps', 'is-ephyrae'])
        expect(
          container.querySelectorAll(`path.bio-trend-line.${series}`),
        ).toHaveLength(segments);
    },
  );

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

describe('BiologicalTrendChart manual temperature values', () => {
  // December 7, 2026: a manual daily value is part of the curve.
  const day = (
    date: string,
    value: number,
    computed_from_probes: boolean,
    probe_started: boolean,
    zone_id = 1,
  ): TrendTemperature => ({
    date,
    zone_id,
    average_temperature_c: value,
    min_temperature_c: value,
    max_temperature_c: value,
    computed_from_probes,
    probe_started,
  });
  const stay = (
    id: number,
    zoneId: number | null,
    startsAt: string,
    endsAt: string | null,
  ): TrendLocation => ({
    id,
    zoneId: zoneId ?? undefined,
    name: `Zone ${zoneId}`,
    startsAt,
    endsAt,
    endDateUnknown: false,
  });
  const segments = (
    temperatures: TrendTemperature[],
    locations: TrendLocation[],
  ) => {
    const view = render(
      <BiologicalTrendChart
        {...{
          startDate: '2026-01-05',
          endDate: '2026-02-02',
          labels,
          temperatures,
          measurements: [],
          events: [],
          locations,
        }}
      />,
    );
    const paths = Array.from(
      view.container.querySelectorAll('.bio-trend-line.is-temperature'),
      (path) => path.getAttribute('d') ?? '',
    ).filter(Boolean);
    view.unmount();
    return paths;
  };

  it('connects manual values separated by days without data in one stay', () => {
    const paths = segments(
      [
        day('2026-01-08', 14, false, false),
        day('2026-01-15', 18, false, false),
      ],
      [stay(1, 1, '2026-01-01T00:00:00Z', null)],
    );
    expect(paths).toHaveLength(1);
    expect(paths[0]).toMatch(/^M[0-9.]+,[0-9.]+H[0-9.]+V[0-9.]+$/);
  });

  it('connects a historical week to a later manual value in one stay', () => {
    const paths = segments(
      [
        syntheticWeek(7, '2026-01-08', '2026-01-05', '2026-01-11', 12, 1),
        day('2026-01-15', 18, false, false),
      ],
      [stay(1, 1, '2026-01-01T00:00:00Z', null)],
    );
    expect(paths).toHaveLength(1);
    expect(paths[0].match(/M/g)).toHaveLength(1);
  });

  it('keeps a probe outage a gap even next to a manual value', () => {
    expect(
      segments(
        [day('2026-01-08', 14, true, true), day('2026-01-15', 18, false, true)],
        [stay(1, 1, '2026-01-01T00:00:00Z', null)],
      ),
    ).toEqual([]);
  });

  it('keeps a stay elsewhere a gap', () => {
    expect(
      segments(
        [
          day('2026-01-08', 14, false, false),
          day('2026-01-15', 18, false, false),
        ],
        [
          stay(1, 1, '2026-01-01T00:00:00Z', '2026-01-10T00:00:00Z'),
          stay(2, null, '2026-01-10T00:00:00Z', '2026-01-12T00:00:00Z'),
          stay(3, 1, '2026-01-12T00:00:00Z', null),
        ],
      ),
    ).toEqual([]);
  });

  it('shows the manual day temperature in its tooltip', () => {
    render(
      <BiologicalTrendChart
        {...{
          startDate: '2026-01-05',
          endDate: '2026-02-02',
          labels,
          temperatures: [day('2026-01-15', 18, false, false)],
          measurements: [],
          events: [],
          locations: [stay(1, 1, '2026-01-01T00:00:00Z', null)],
        }}
      />,
    );
    const point = screen.getByRole('button', {
      name: /15 janv\. 2026, .*18,0 °C/,
    });
    fireEvent.mouseEnter(point);
    expect(
      within(tooltip() as HTMLElement).getAllByText(/18,0 °C/).length,
    ).toBeGreaterThan(0);
  });
});

describe('BiologicalTrendChart caller-owned options', () => {
  const subculture = {
    id: 'sub-1',
    kind: 'subculture' as const,
    date: '2026-01-12',
    title: 'Repiquage',
  };
  const chart = (props: Partial<Parameters<typeof BiologicalTrendChart>[0]>) =>
    render(
      <BiologicalTrendChart
        startDate="2026-01-01"
        endDate="2026-01-31"
        labels={labels}
        measurements={measurements}
        temperatures={temperatures}
        events={[subculture]}
        {...props}
      />,
    );

  it('keeps its own legend, scale and markers when the options are absent', () => {
    const { container } = chart({});

    expect(container.querySelector('.bio-trend-legend--footer')).not.toBeNull();
    expect(container.querySelector('.bio-trend-event-pick')).toBeNull();
    expect(
      container.querySelector('.bio-trend-event')?.hasAttribute('aria-pressed'),
    ).toBe(false);
  });

  it('follows a shared scale, hidden series and labelled temperature steps', () => {
    const { container } = chart({
      countMaximum: 480,
      temperatureTickStep: 10,
      series: {
        polyps: true,
        ephyrae: false,
        temperature: true,
        movements: true,
      },
    });
    const values = [
      ...container.querySelectorAll('.bio-trend-value-label'),
    ].map((item) => item.textContent ?? '');

    expect(values).toContain('500');
    expect(
      values
        .filter((text) => text.endsWith('°C'))
        .every((text) => /^(0|10|20|30|40) °C$/.test(text)),
    ).toBe(true);
    expect(
      container.querySelectorAll('.bio-trend-dot.is-polyps').length,
    ).toBeGreaterThan(0);
    expect(
      container.querySelectorAll('.bio-trend-dot.is-ephyrae'),
    ).toHaveLength(0);
    expect(container.querySelector('.bio-trend-legend--footer')).toBeNull();
  });

  it('picks a subculture from its diamond or the keyboard, never from its line', async () => {
    const onPickEvent = vi.fn();
    const { container } = chart({ onPickEvent, pickedEventId: 'sub-1' });
    const marker = container.querySelector(
      '.bio-trend-event.is-subculture',
    ) as SVGGElement;

    expect(marker.getAttribute('aria-pressed')).toBe('true');
    expect(marker.classList.contains('is-picked')).toBe(true);
    fireEvent.click(marker.querySelector('.bio-trend-event-line') as Element);
    expect(onPickEvent).not.toHaveBeenCalled();
    fireEvent.click(marker.querySelector('.bio-trend-event-pick') as Element);
    fireEvent.keyDown(marker, { key: 'Enter' });
    fireEvent.keyDown(marker, { key: ' ' });
    expect(onPickEvent.mock.calls).toEqual([['sub-1'], ['sub-1'], ['sub-1']]);
  });

  it('gives close diamonds separate rows and targets', () => {
    const onPickEvent = vi.fn();
    const { container } = chart({
      onPickEvent,
      events: [subculture, { ...subculture, id: 'sub-2', date: '2026-01-13' }],
      startDate: '2025-01-01',
    });
    const [first, second] = [
      ...container.querySelectorAll('.bio-trend-event.is-subculture'),
    ].map((marker) => marker.querySelector('.bio-trend-event-pick') as Element);
    const firstTop = Number(first.getAttribute('y'));
    const secondTop = Number(second.getAttribute('y'));
    const [upper, lower] =
      firstTop < secondTop ? [first, second] : [second, first];

    // The rows do not overlap, so each diamond keeps its own target.
    expect(
      Number(upper.getAttribute('y')) + Number(upper.getAttribute('height')),
    ).toBeLessThanOrEqual(Number(lower.getAttribute('y')));
    // Neither line hit area reaches the diamond rows.
    for (const line of container.querySelectorAll(
      '.bio-trend-event.is-subculture .bio-trend-event-hit-area',
    ))
      expect(Number(line.getAttribute('y1'))).toBeGreaterThanOrEqual(
        Number(lower.getAttribute('y')) + Number(lower.getAttribute('height')),
      );
    fireEvent.click(first);
    fireEvent.click(second);
    expect(onPickEvent.mock.calls).toEqual([['sub-1'], ['sub-2']]);
  });

  it('shows no detail for the selected diamond, by mouse, touch or keyboard', () => {
    const tooltip = (root: HTMLElement) =>
      root.querySelector('.bio-trend-tooltip');
    const events = [
      subculture,
      { ...subculture, id: 'sub-2', date: '2026-01-20' },
    ];
    const { container, rerender } = chart({
      onPickEvent: vi.fn(),
      pickedEventId: 'sub-1',
      events,
    });
    const [picked, other] = [
      ...container.querySelectorAll('.bio-trend-event.is-subculture'),
    ] as SVGGElement[];

    fireEvent.mouseEnter(picked);
    expect(tooltip(container)).toBeNull();
    fireEvent.mouseLeave(picked);
    fireEvent.focus(picked);
    expect(tooltip(container)).toBeNull();
    fireEvent.blur(picked);
    const pick = picked.querySelector('.bio-trend-event-pick') as Element;
    fireEvent.pointerDown(pick, { pointerType: 'touch' });
    fireEvent.mouseEnter(picked);
    fireEvent.click(pick);
    expect(tooltip(container)).toBeNull();

    // A diamond that is not selected still explains itself.
    fireEvent.mouseEnter(other);
    expect(tooltip(container)?.textContent).toContain('Repiquage');
    fireEvent.mouseLeave(other);
    fireEvent.focus(other);
    expect(tooltip(container)?.textContent).toContain('Repiquage');
    fireEvent.blur(other);

    // Without a selection, the same diamond shows its detail again.
    rerender(
      <BiologicalTrendChart
        startDate="2026-01-01"
        endDate="2026-01-31"
        labels={labels}
        measurements={measurements}
        temperatures={temperatures}
        events={events}
        onPickEvent={vi.fn()}
      />,
    );
    fireEvent.mouseEnter(
      container.querySelector('.bio-trend-event.is-subculture') as Element,
    );
    expect(tooltip(container)).not.toBeNull();
  });

  it('selects on a touch tap without opening the tooltip under the finger', () => {
    const onPickEvent = vi.fn();
    const { container } = chart({ onPickEvent });
    const pick = container.querySelector('.bio-trend-event-pick') as Element;

    fireEvent.pointerDown(pick, { pointerType: 'touch' });
    fireEvent.mouseEnter(pick.closest('.bio-trend-event') as Element);
    fireEvent.click(pick);

    expect(onPickEvent).toHaveBeenCalledWith('sub-1');
    expect(container.querySelector('.bio-trend-tooltip.is-pinned')).toBeNull();
  });
});
