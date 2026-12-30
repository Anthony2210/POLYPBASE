import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { createTranslator } from '../i18n';

import BiologicalTrendChart, {
  buildGeometry,
  type TrendEvent,
  type TrendLocation,
  type TrendMeasurement,
  type TrendPolypState,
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
    expect(
      screen.getByRole('button', {
        description: 'Emplacement: Zone 7 → Zone 8',
      }),
    ).toBe(movement);
    fireEvent.focus(movement as SVGGElement);
    const movementTooltip = tooltip();
    expect(movementTooltip).not.toBeNull();
    expect(
      within(movementTooltip as HTMLElement).getByText(
        'Déplacement du 10 janv. 2026',
      ).textContent,
    ).toBe('Déplacement du 10 janv. 2026');
    expect(
      within(movementTooltip as HTMLElement).getByText('Zone 7 → Zone 8'),
    ).toBeTruthy();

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
  it('shows the period temperature value on a record reading label and keeps period wording and range for screen readers', () => {
    renderChart();
    fireEvent.mouseEnter(secondRecord());
    const panel = tooltip();
    expect(panel).not.toBeNull();
    expect(within(panel as HTMLElement).getByText('15,5 °C')).toBeTruthy();
    const srOnly = (panel as HTMLElement).querySelector('.sr-only');
    expect(srOnly?.textContent).toContain(
      'Température depuis le relevé précédent: 15,5 °C (14,9 – 17,0 °C)',
    );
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
      within(panel).queryByText(/Température depuis le relevé précédent/),
    ).toBeNull();
    expect(within(panel).getByText('5')).toBeTruthy();
  });

  it('renders a day-without-record temperature range at the smaller detail size and keeps record range screen-reader only', () => {
    renderChart();
    fireEvent.mouseEnter(secondRecord());
    expect(
      (tooltip() as HTMLElement).querySelector('.chart-temperature-range'),
    ).toBeNull();
    expect(
      (tooltip() as HTMLElement).querySelector('.sr-only')?.textContent,
    ).toContain('(14,9 – 17,0 °C)');

    fireEvent.mouseEnter(temperaturePoint());
    const detailRange = (tooltip() as HTMLElement).querySelector<HTMLElement>(
      '.chart-temperature-range',
    );
    expect(detailRange).not.toBeNull();
    // The size comes from the token-backed class, never an inline value.
    expect(detailRange?.className).toBe('chart-temperature-range');
    expect(detailRange?.style.fontSize).toBe('');
    expect(detailRange?.textContent).toContain('(14,9 – 16,2 °C)');
  });

  it('shows only the date and temperature on a temperature point', () => {
    renderChart();
    fireEvent.mouseEnter(temperaturePoint());
    const panel = tooltip() as HTMLElement;
    expect(within(panel).getByText('12 janv. 2026')).toBeTruthy();
    expect(within(panel).getByText('15,4 °C')).toBeTruthy();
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

  it('dismisses a pointer reading with Escape without focusing the chart', () => {
    renderChart();
    fireEvent.mouseEnter(secondRecord());
    expect(tooltip()).not.toBeNull();
    fireEvent.keyDown(document.body, { key: 'Escape' });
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

  it('keeps a touch reading on scroll but dismisses it on an outside tap', () => {
    const view = renderChart();
    fireEvent.pointerDown(view.svg as Element, { pointerType: 'touch' });
    fireEvent.mouseEnter(secondRecord());
    expect(tooltip()).not.toBeNull();

    const outsideTap = {
      pointerId: 5,
      pointerType: 'touch',
      button: 0,
      clientX: 20,
      clientY: 40,
    };
    fireEvent.pointerDown(document.body, outsideTap);
    fireEvent.pointerCancel(document.body, outsideTap);
    fireEvent.scroll(window);
    expect(tooltip()).not.toBeNull();

    fireEvent.pointerDown(document.body, outsideTap);
    fireEvent.pointerUp(document.body, outsideTap);
    expect(tooltip()).toBeNull();
  });

  it('reads the nearest record anywhere in the plot by mouse and on sideways touch slide without blocking vertical scroll', () => {
    const view = renderChart();
    const svg = view.svg as SVGSVGElement;
    vi.spyOn(svg, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      right: 860,
      bottom: 260,
      width: 860,
      height: 260,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    // Mouse anywhere in open plot space near the second record (Jan 13 of Jan 1..31 -> x ~ 350).
    fireEvent.pointerMove(svg, {
      pointerType: 'mouse',
      clientX: 420,
      clientY: 40,
    });
    expect(tooltip()?.textContent).toContain('13 janv. 2026');
    expect(
      view.container.querySelector('.bio-trend-reading-guide'),
    ).not.toBeNull();
    expect(
      view.container.querySelector('.bio-trend-measurement.is-selected'),
    ).not.toBeNull();

    fireEvent.pointerLeave(svg, { pointerType: 'mouse' });
    expect(tooltip()).toBeNull();

    // Sideways touch slide reads from first record to second record.
    fireEvent.pointerDown(svg, {
      pointerId: 7,
      pointerType: 'touch',
      clientX: 250,
      clientY: 120,
    });
    fireEvent.pointerMove(svg, {
      pointerId: 7,
      pointerType: 'touch',
      clientX: 270,
      clientY: 121,
    });
    expect(tooltip()?.textContent).toContain('10 janv. 2026');
    fireEvent.pointerMove(svg, {
      pointerId: 7,
      pointerType: 'touch',
      clientX: 380,
      clientY: 122,
    });
    expect(tooltip()?.textContent).toContain('13 janv. 2026');
    fireEvent.pointerUp(svg, {
      pointerId: 7,
      pointerType: 'touch',
      clientX: 380,
      clientY: 122,
    });
    expect(tooltip()?.textContent).toContain('13 janv. 2026');

    // Native vertical scrolling keeps the existing reading.
    fireEvent.pointerDown(svg, {
      pointerId: 8,
      pointerType: 'touch',
      clientX: 300,
      clientY: 100,
    });
    fireEvent.pointerMove(svg, {
      pointerId: 8,
      pointerType: 'touch',
      clientX: 301,
      clientY: 140,
    });
    fireEvent.pointerCancel(svg, { pointerId: 8, pointerType: 'touch' });
    expect(tooltip()?.textContent).toContain('13 janv. 2026');
  });

  it('formats records, initial counts, salinity, long locations/observations, subcultures, lifecycle events, and compact first-line-only cards', () => {
    const richMeasurements: TrendMeasurement[] = [
      {
        id: 10,
        date: '2026-01-05',
        polypCount: 0,
        ephyraeCount: 0,
        isInitial: true,
        user_identity: {
          first_name: '',
          last_name: 'TECHNICIEN DÉMO',
          email: '',
        },
        periodTemperature: null,
      },
      {
        id: 11,
        date: '2026-01-15',
        polypCount: 74,
        ephyraeCount: 11,
        salinity: 34,
        user_identity: {
          first_name: '',
          last_name: 'TECHNICIEN DÉMO',
          email: '',
        },
        note: 'Polypes bien ouverts, début de strobilation sur le fond de la boîte avec une très longue observation de laboratoire.',
        periodTemperature: {
          mean_c: '11.70',
          min_c: '11.20',
          max_c: '12.10',
          start: '2026-01-06',
          end: '2026-01-15',
        },
      },
    ];
    const richEvents: TrendEvent[] = [
      {
        id: 'sub-rich',
        kind: 'subculture',
        date: '2026-01-18',
        title: 'Repiquage',
        subculture: {
          before: 118,
          after: 48,
          daughters: [
            { code: 'LAB-DEM-1.005', allocatedPolyps: 40 },
            { code: 'LAB-DEM-1.006', allocatedPolyps: null },
          ],
        },
      },
      {
        id: 'sub-unknown',
        kind: 'subculture',
        date: '2026-01-20',
        title: 'Repiquage',
        subculture: {
          before: 48,
          after: null,
          daughters: [{ code: 'LAB-DEM-1.007', allocatedPolyps: 0 }],
        },
      },
      {
        id: 'deact-1',
        kind: 'deactivation',
        date: '2026-01-22',
        title: 'Désactivation',
        detail: 'Sortie de Armoire 2',
      },
      {
        id: 'react-1',
        kind: 'reactivation',
        date: '2026-01-25',
        title: 'Réactivation',
        detail: 'Entrée en Armoire 3',
      },
    ];
    const richLocations: TrendLocation[] = [
      {
        id: 1,
        name: 'Armoire 2, étagère du bas, secteur nord-est très long',
        startsAt: '2026-01-01',
        endsAt: null,
      },
    ];
    const richLabels = {
      ...labels,
      enteredBy: 'Saisi par',
      initialMeasurement: 'Nombre initial de polypes',
      initialObservedBy: 'Nombre initial de polypes observé par',
      observation: 'Observation',
      salinity: 'PSU',
      subculture: 'Repiquage',
    };

    const { rerender } = render(
      <BiologicalTrendChart
        endDate="2026-01-31"
        events={richEvents}
        labels={richLabels}
        locations={richLocations}
        measurements={richMeasurements}
        startDate="2026-01-01"
      />,
    );

    // Initial count with 0 keeps initial wording and 0 value.
    fireEvent.focus(
      screen.getByRole('button', { name: /5 janv\. 2026, Nombre initial/ }),
    );
    let panel = tooltip() as HTMLElement;
    expect(panel.textContent).toContain('Nombre initial de polypes');
    expect(panel.textContent).toContain('0');

    // Full record shows date, polyps, ephyrae, temperature, salinity, location+author, observation.
    fireEvent.focus(
      screen.getByRole('button', { name: /15 janv\. 2026, Polypes/ }),
    );
    panel = tooltip() as HTMLElement;
    expect(panel.textContent).toContain('15 janv. 2026');
    expect(panel.textContent).toContain('74 polypes');
    expect(panel.textContent).toContain('11 éphyrules');
    expect(panel.textContent).toContain('11,7 °C');
    expect(panel.textContent).toContain('34 PSU');
    expect(
      panel.querySelector('.bio-trend-reading-secondary')?.textContent,
    ).toContain(
      'Armoire 2, étagère du bas, secteur nord-est très long, TECHNICIEN DÉMO',
    );
    expect(
      panel.querySelector('.bio-trend-reading-note')?.textContent,
    ).toContain('Polypes bien ouverts');

    // Subculture with before/after known + one known daughter + one unknown daughter.
    fireEvent.focus(
      screen.getByRole('button', { name: /Repiquage - 18 janv\. 2026/ }),
    );
    panel = tooltip() as HTMLElement;
    expect(panel.textContent).toContain('Repiquage du 18 janv. 2026');
    expect(panel.textContent).toContain('118 → 48 polypes');
    expect(
      panel.querySelector('.bio-trend-reading-secondary')?.textContent,
    ).toBe('40 vers LAB-DEM-1.005, Nombre inconnu vers LAB-DEM-1.006');

    // Subculture with unknown after omits before->after range and keeps 0 daughter count.
    fireEvent.focus(
      screen.getByRole('button', { name: /Repiquage - 20 janv\. 2026/ }),
    );
    panel = tooltip() as HTMLElement;
    expect(panel.textContent).toContain('Repiquage du 20 janv. 2026');
    expect(panel.textContent).not.toContain('→');
    expect(
      panel.querySelector('.bio-trend-reading-secondary')?.textContent,
    ).toBe('0 vers LAB-DEM-1.007');

    // Deactivation & reactivation two-line form.
    fireEvent.focus(
      screen.getByRole('button', { name: /Désactivation - 22 janv\. 2026/ }),
    );
    panel = tooltip() as HTMLElement;
    expect(panel.textContent).toContain('Désactivation du 22 janv. 2026');
    expect(
      panel.querySelector('.bio-trend-reading-secondary')?.textContent,
    ).toBe('Sortie de Armoire 2');

    fireEvent.focus(
      screen.getByRole('button', { name: /Réactivation - 25 janv\. 2026/ }),
    );
    panel = tooltip() as HTMLElement;
    expect(panel.textContent).toContain('Réactivation du 25 janv. 2026');
    expect(
      panel.querySelector('.bio-trend-reading-secondary')?.textContent,
    ).toBe('Entrée en Armoire 3');

    // Compact small cards (Overview / Parenté): first line only visibly, details kept for screen readers.
    rerender(
      <BiologicalTrendChart
        compact
        endDate="2026-01-31"
        events={richEvents}
        labels={richLabels}
        locations={richLocations}
        measurements={richMeasurements}
        startDate="2026-01-01"
      />,
    );
    fireEvent.focus(
      screen.getByRole('button', { name: /15 janv\. 2026, Polypes/ }),
    );
    panel = tooltip() as HTMLElement;
    expect(panel.querySelector('.bio-trend-reading-primary')).not.toBeNull();
    expect(panel.querySelector('.bio-trend-reading-secondary')).toBeNull();
    expect(panel.querySelector('.bio-trend-reading-note')).toBeNull();
    expect(panel.querySelector('.sr-only')?.textContent).toContain(
      'TECHNICIEN DÉMO',
    );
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
        /5 janv\. 2026 - 11 janv\. 2026/,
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
    expect(within(panel).getByText('Semaine 4, 2026')).toBeTruthy();
    expect(within(panel).getByText('15.0 °C')).toBeTruthy();
    expect(
      within(panel).getByText(
        'Mesuré pour la période : 26 janv. 2026 - 1 févr. 2026',
      ),
    ).toBeTruthy();

    fireEvent.mouseLeave(markers[1]);
    fireEvent.mouseEnter(markers[0]);
    panel = tooltip() as HTMLElement;
    expect(within(panel).getByText('Semaine 3, 2026')).toBeTruthy();
    expect(within(panel).getByText('15.2 °C')).toBeTruthy();
    expect(
      within(panel).getByText(
        'Mesuré pour la période : 19 janv. 2026 - 25 janv. 2026',
      ),
    ).toBeTruthy();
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

  it('picks a subculture from its diamond or the keyboard, with no vertical line down to the axis', async () => {
    const onPickEvent = vi.fn();
    const { container } = chart({ onPickEvent, pickedEventId: 'sub-1' });
    const marker = container.querySelector(
      '.bio-trend-event.is-subculture',
    ) as SVGGElement;

    expect(marker.getAttribute('aria-pressed')).toBe('true');
    expect(marker.classList.contains('is-picked')).toBe(true);
    expect(marker.querySelector('.bio-trend-event-line')).toBeNull();
    fireEvent.click(marker.querySelector('.bio-trend-event-pick') as Element);
    fireEvent.keyDown(marker, { key: 'Enter' });
    fireEvent.keyDown(marker, { key: ' ' });
    expect(onPickEvent.mock.calls).toEqual([['sub-1'], ['sub-1'], ['sub-1']]);
  });

  it('gives close diamonds separate rows and targets above the plot', () => {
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
    expect(
      container.querySelectorAll(
        '.bio-trend-event.is-subculture .bio-trend-event-line',
      ),
    ).toHaveLength(0);
    fireEvent.click(first);
    fireEvent.click(second);
    expect(onPickEvent.mock.calls).toEqual([['sub-1'], ['sub-2']]);
  });

  it('shows no detail for the selected diamond, by mouse, touch or keyboard', () => {
    const activeLabel = () => document.querySelector('.bio-trend-tooltip');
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
    expect(activeLabel()).toBeNull();
    fireEvent.mouseLeave(picked);
    fireEvent.focus(picked);
    expect(activeLabel()).toBeNull();
    fireEvent.blur(picked);
    const pick = picked.querySelector('.bio-trend-event-pick') as Element;
    fireEvent.pointerDown(pick, { pointerType: 'touch' });
    fireEvent.mouseEnter(picked);
    fireEvent.click(pick);
    expect(activeLabel()).toBeNull();

    // A diamond that is not selected still explains itself.
    fireEvent.mouseEnter(other);
    expect(activeLabel()?.textContent).toContain('Repiquage');
    fireEvent.mouseLeave(other);
    fireEvent.focus(other);
    expect(activeLabel()?.textContent).toContain('Repiquage');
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
    expect(activeLabel()).not.toBeNull();
  });

  it('selects on a touch tap without opening the tooltip under the finger', () => {
    const onPickEvent = vi.fn();
    const { container } = chart({ onPickEvent });
    const pick = container.querySelector('.bio-trend-event-pick') as Element;

    fireEvent.pointerDown(pick, { pointerType: 'touch' });
    fireEvent.mouseEnter(pick.closest('.bio-trend-event') as Element);
    fireEvent.click(pick);

    expect(onPickEvent).toHaveBeenCalledWith('sub-1');
    expect(document.querySelector('.bio-trend-tooltip')).toBeNull();
  });
});

describe('BiologicalTrendChart subculture drawing', () => {
  const baseLabels = { ...labels, subculture: 'Repiquage' };

  it('joins the before snapshot to the zero after-count at the same date, even at the start of the window', () => {
    const state: TrendPolypState = {
      id: 'sub-snapshot',
      date: '2026-01-15',
      kind: 'subculture',
      polypCount: 0,
      polypCountBefore: 120,
      title: 'Repiquage',
    };
    function geometry(start: string) {
      return buildGeometry(
        measurements,
        [],
        [],
        start,
        '2026-01-31',
        false,
        undefined,
        [state],
      );
    }
    const all = geometry('2026-01-01');
    const cropped = geometry(state.date);
    for (const result of [all, cropped]) {
      expect(result.subcultureBridges).toHaveLength(1);
      expect(result.subcultureBridges[0]).toMatchObject({
        from: { date: state.date, polypCount: 120 },
        to: { date: state.date, polypCount: 0 },
      });
      expect(result.maxCount).toBeGreaterThanOrEqual(120);
      expect(result.plottedMeasurements).not.toContainEqual(
        expect.objectContaining({ polypCount: 120 }),
      );
    }
    expect(all.polypSegments[0].map((point) => point.polypCount)).toEqual([
      5, 8, 120,
    ]);
    expect(all.polypSegments[1][0].polypCount).toBe(0);
  });

  it('adds a diamond lane above the plot only when a subculture is present and keeps max-value points below it', () => {
    const plain = render(
      <BiologicalTrendChart
        endDate="2026-01-31"
        labels={baseLabels}
        measurements={[
          { id: 1, date: '2026-01-10', polypCount: 120, ephyraeCount: 0 },
        ]}
        startDate="2026-01-01"
      />,
    );
    const plainYAxisTop = Number(
      plain.container
        .querySelectorAll('line.bio-trend-axis')[2]
        ?.getAttribute('y1'),
    );
    expect(
      plain.container.querySelector('.bio-trend-legend-diamond'),
    ).toBeNull();
    plain.unmount();

    const withSub = render(
      <BiologicalTrendChart
        endDate="2026-01-31"
        events={[
          {
            id: 'sub-max',
            kind: 'subculture',
            date: '2026-01-15',
            title: 'Repiquage',
            subculture: {
              before: 120,
              after: 48,
              daughters: [{ code: 'LAB-1.005', allocatedPolyps: 40 }],
            },
          },
        ]}
        labels={baseLabels}
        measurements={[
          {
            id: 1,
            date: '2026-01-15',
            timelineOrder: 1,
            polypCount: 120,
            ephyraeCount: 0,
          },
          {
            id: 2,
            date: '2026-01-22',
            timelineOrder: 3,
            polypCount: 60,
            ephyraeCount: 0,
          },
        ]}
        polypStates={[
          {
            id: 'sub-max',
            kind: 'subculture',
            date: '2026-01-15',
            timelineOrder: 2,
            polypCount: 48,
            polypCountBefore: 120,
            title: 'Repiquage',
          },
        ]}
        startDate="2026-01-01"
      />,
    );

    const subYAxisTop = Number(
      withSub.container
        .querySelectorAll('line.bio-trend-axis')[2]
        ?.getAttribute('y1'),
    );
    expect(subYAxisTop).toBeGreaterThan(plainYAxisTop);

    // Diamond sits strictly above the max-value polyp circle.
    const diamondGroup = withSub.container.querySelector(
      '.bio-trend-event.is-subculture',
    );
    const diamondY = Number(
      diamondGroup
        ?.getAttribute('transform')
        ?.match(/translate\([^ ]+ ([^)]+)\)/)?.[1],
    );
    const maxCircleCy = Number(
      withSub.container
        .querySelector('circle.bio-trend-dot.is-polyps')
        ?.getAttribute('cy'),
    );
    expect(diamondY + 12).toBeLessThan(maxCircleCy);

    // Solid polyp curve splits at the subculture; a single thin dashed bridge joins before and after.
    expect(
      withSub.container.querySelectorAll('path.bio-trend-line.is-polyps'),
    ).toHaveLength(2);
    const bridges = withSub.container.querySelectorAll(
      'line.bio-trend-subculture-bridge',
    );
    expect(bridges).toHaveLength(1);
    expect(Number(bridges[0].getAttribute('y1'))).toBeLessThan(
      Number(bridges[0].getAttribute('y2')),
    );

    // Ordinary polyp circles only: no square rect and no extra vertical event line.
    expect(
      withSub.container.querySelectorAll('rect.bio-trend-dot'),
    ).toHaveLength(0);
    expect(
      withSub.container.querySelectorAll('circle.bio-trend-dot.is-polyps'),
    ).toHaveLength(3);
    expect(
      withSub.container.querySelector(
        '.bio-trend-event.is-subculture .bio-trend-event-line',
      ),
    ).toBeNull();

    // Legend uses a small diamond for Repiquage.
    const legendDiamond = withSub.container.querySelector(
      '.bio-trend-legend .is-subculture .bio-trend-legend-diamond',
    );
    expect(legendDiamond).not.toBeNull();
  });

  it('draws no dashed bridge when either count is unknown and uses an ordinary circle for a daughter first count', () => {
    const unknownBefore = render(
      <BiologicalTrendChart
        endDate="2026-01-31"
        events={[
          {
            id: 'sub-unknown-before',
            kind: 'subculture',
            date: '2026-01-15',
            title: 'Repiquage',
            subculture: { before: null, after: 48, daughters: [] },
          },
        ]}
        labels={baseLabels}
        measurements={[
          {
            id: 1,
            date: '2026-01-10',
            timelineOrder: 1,
            polypCount: 100,
            ephyraeCount: 0,
          },
        ]}
        polypStates={[
          {
            id: 'sub-unknown-before',
            kind: 'subculture',
            date: '2026-01-15',
            timelineOrder: 2,
            polypCount: 48,
            polypCountBefore: null,
            title: 'Repiquage',
          },
        ]}
        startDate="2026-01-01"
      />,
    );
    expect(
      unknownBefore.container.querySelectorAll(
        'line.bio-trend-subculture-bridge',
      ),
    ).toHaveLength(0);
    unknownBefore.unmount();

    const daughter = render(
      <BiologicalTrendChart
        endDate="2026-01-31"
        labels={baseLabels}
        measurements={[
          {
            id: 2,
            date: '2026-01-22',
            timelineOrder: 2,
            polypCount: 55,
            ephyraeCount: 0,
          },
        ]}
        polypStates={[
          {
            id: 'init-1',
            kind: 'subculture_initialization',
            date: '2026-01-15',
            timelineOrder: 1,
            polypCount: 40,
            title: 'Repiquage',
          },
        ]}
        startDate="2026-01-01"
      />,
    );
    expect(
      daughter.container.querySelectorAll('rect.bio-trend-dot'),
    ).toHaveLength(0);
    expect(
      daughter.container.querySelectorAll('circle.bio-trend-dot.is-polyps'),
    ).toHaveLength(2);
    expect(
      daughter.container.querySelectorAll('path.bio-trend-line.is-polyps'),
    ).toHaveLength(1);
    expect(
      daughter.container.querySelectorAll('line.bio-trend-subculture-bridge'),
    ).toHaveLength(0);
  });
});
