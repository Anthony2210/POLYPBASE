import { fireEvent, render, screen, within } from '@testing-library/react';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { createTranslator } from '../i18n';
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
