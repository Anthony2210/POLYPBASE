import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createTranslator } from '../i18n';
import type { ThermalZone } from '../types';
import HistoricalTemperatureStatus from './HistoricalTemperatureStatus';
import { type ZoneChartReadings, ZoneProbeChart } from './ZoneProbeCharts';

class StubResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const t = createTranslator('fr');

const baseZone: ThermalZone = {
  id: 7,
  name: 'Salle 18°C',
  zone_type: 'room',
  target_temperature_c: '18.00',
  salinity_psu: null,
  capacity: 20,
  is_active: true,
  box_count: 0,
  current_polyp_totals: { polyp_count: 0, unknown_box_count: 0 },
  organization: { id: 1, name: 'Labo Demo', slug: 'labo-demo' },
  probes: [
    {
      id: 11,
      code: 'P-18',
      probe_type: 'temperature',
      location: 'Nord',
      is_active: true,
      is_collected: true,
    },
  ],
  latest_temperature: null,
  latest_salinity: null,
  probe_monitoring: {
    has_collected_probes: true,
    manual_entry_available: false,
    last_reading_at: null,
    fallback_after_hours: 24,
  },
};

function makeChart(
  overrides: Partial<ZoneChartReadings['readings']> = {},
): ZoneChartReadings {
  return {
    period: { kind: 'relative', hours: 24 },
    setPeriod: vi.fn(),
    custom: null,
    setCustom: vi.fn(),
    initial: { settled: true, data: null },
    readings: {
      data: null,
      window: { start: 1_700_000_000_000, end: 1_700_086_400_000 },
      isLoading: false,
      error: null,
      retry: vi.fn(),
      revalidate: vi.fn(),
      ...overrides,
    },
  };
}

describe('location temperature card states', () => {
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', StubResizeObserver);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('delays loading blocks by 150 ms while initial probe readings load', () => {
    vi.useFakeTimers();
    const chart = makeChart({ isLoading: true, data: null });
    const { container } = render(
      <ZoneProbeChart chart={chart} zone={baseZone} t={t} />,
    );

    const status = screen.getByRole('status');
    expect(status.getAttribute('aria-busy')).toBe('true');
    expect(
      container.querySelectorAll('[aria-hidden="true"]').length,
    ).toBeGreaterThan(0);

    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(status.textContent).toContain('Chargement');
  });

  it('shows InlineError with scoped retry and restores focus on recovery', () => {
    const retry = vi.fn();
    const chart = makeChart({
      isLoading: false,
      error: new Error('Offline'),
      retry,
    });
    const { rerender } = render(
      <ZoneProbeChart chart={chart} zone={baseZone} t={t} />,
    );

    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('Température indisponible');
    const retryButton = screen.getByRole('button', { name: 'Réessayer' });
    fireEvent.click(retryButton);
    expect(retry).toHaveBeenCalledTimes(1);

    // When the error clears, focus moves cleanly to the section heading.
    const recoveredChart = makeChart({ isLoading: false, error: null });
    rerender(<ZoneProbeChart chart={recoveredChart} zone={baseZone} t={t} />);
    expect(document.activeElement).toBe(
      screen.getByRole('heading', { name: t('probeReadingsTitle') }),
    );
  });

  it('shows EmptyState when there are no readings and never hides a real 0.0°C reading', () => {
    const emptyChart = makeChart({
      isLoading: false,
      data: {
        zone_id: 7,
        start: '2026-12-13T10:00:00Z',
        end: '2026-12-14T10:00:00Z',
        target_temperature_c: '18.00',
        resolution_minutes: 1,
        monitoring: {
          has_collected_probes: true,
          manual_entry_available: false,
          last_reading_at: null,
          fallback_after_hours: 24,
        },
        probes: [
          {
            id: 11,
            code: 'P-18',
            location: 'Nord',
            is_active: true,
            external_channel: null,
            points: [],
          },
        ],
      },
    });

    const { rerender } = render(
      <ZoneProbeChart chart={emptyChart} zone={baseZone} t={t} />,
    );
    expect(screen.getByText(t('probeNoRecentReading'))).toBeDefined();

    const zeroChart = makeChart({
      isLoading: false,
      data: {
        zone_id: 7,
        start: '2026-12-13T10:00:00Z',
        end: '2026-12-14T10:00:00Z',
        target_temperature_c: '0.00',
        resolution_minutes: 1,
        monitoring: {
          has_collected_probes: true,
          manual_entry_available: false,
          last_reading_at: '2026-12-14T10:00:00Z',
          fallback_after_hours: 24,
        },
        probes: [
          {
            id: 11,
            code: 'P-18',
            location: 'Nord',
            is_active: true,
            external_channel: null,
            points: [[1_700_050_000_000, 0, null, null]],
            point_sources: [
              [[1_700_050_000_000, null, '0', 1, 0, 0, 1_700_050_000_000]],
            ],
          },
        ],
      },
    });

    rerender(<ZoneProbeChart chart={zeroChart} zone={baseZone} t={t} />);
    expect(screen.queryByText(t('probeNoRecentReading'))).toBeNull();
    expect(screen.getAllByText(/0\.0°C/).length).toBeGreaterThan(0);
  });

  it('uses the period-specific empty message for a custom range', () => {
    const chart = makeChart({
      isLoading: false,
      data: {
        zone_id: 7,
        start: '2026-12-13T10:00:00Z',
        end: '2026-12-14T10:00:00Z',
        target_temperature_c: '18.00',
        resolution_minutes: 1,
        monitoring: {
          has_collected_probes: true,
          manual_entry_available: false,
          last_reading_at: null,
          fallback_after_hours: 24,
        },
        probes: [
          {
            id: 11,
            code: 'P-18',
            location: 'Nord',
            is_active: true,
            external_channel: null,
            points: [],
          },
        ],
      },
    });
    chart.period = {
      kind: 'custom',
      window: { start: 1_700_000_000_000, end: 1_700_086_400_000 },
    };
    render(<ZoneProbeChart chart={chart} zone={baseZone} t={t} />);
    expect(screen.getByText(t('probeNoReadings'))).toBeDefined();
    expect(screen.queryByText(t('probeNoRecentReading'))).toBeNull();
  });

  it('renders HistoricalTemperatureStatus using InlineError with scoped retry', () => {
    const retry = vi.fn();
    render(
      <HistoricalTemperatureStatus
        loading={false}
        failed
        retry={retry}
        language="fr"
      />,
    );

    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('Température indisponible');
    expect(alert.textContent).toContain(t('historicalTemperatureFailed'));
    fireEvent.click(screen.getByRole('button', { name: 'Réessayer' }));
    expect(retry).toHaveBeenCalledTimes(1);
  });
});
