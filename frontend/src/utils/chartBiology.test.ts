import { describe, expect, it } from 'vitest';

import { formatPeriodTemperature } from './chartBiology';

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
