import { screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { getLanguageLocale } from '../i18n';
import { renderWithLocale } from '../test/renderWithLocale';
import ChartWindowControls from './ChartWindowControls';

const extentStart = '2025-09-30';
const extentEnd = '2025-12-30';
const startDate = '2025-10-15';
const endDate = '2025-12-15';

function formatDay(date: string) {
  return new Intl.DateTimeFormat(getLanguageLocale('en'), {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  }).format(new Date(`${date}T00:00:00`));
}

describe('ChartWindowControls', () => {
  it('shows only the selected dates around the slider', () => {
    let periodLabel = '';
    let startLabel = '';
    renderWithLocale('en', (t) => {
      periodLabel = t('commonDisplayedPeriod');
      startLabel = t('chartStartPeriod');
      return (
        <ChartWindowControls
          language="en"
          extentStart={extentStart}
          extentEnd={extentEnd}
          startDate={startDate}
          endDate={endDate}
          onChange={vi.fn()}
        />
      );
    });

    const period = screen.getByRole('group', {
      name: periodLabel,
    });
    const visibleText = Array.from(period.childNodes).flatMap((node) => {
      if (node instanceof HTMLElement && node.classList.contains('sr-only'))
        return [];
      const text = node.textContent?.trim();
      return text ? [text] : [];
    });

    expect(visibleText).toEqual([formatDay(startDate), formatDay(endDate)]);
    expect(period.querySelector('.chart-scrubber-track')?.textContent).toBe('');
    expect(
      screen
        .getByRole('slider', { name: startLabel })
        .getAttribute('aria-valuetext'),
    ).toBe(formatDay(startDate));
  });
});
