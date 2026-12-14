import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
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
  it('renders no idle dates or stray zero beside either handle, even on epoch day zero', () => {
    let periodLabel = '';
    let startLabel = '';
    renderWithLocale('en', (t) => {
      periodLabel = t('commonDisplayedPeriod');
      startLabel = t('chartStartPeriod');
      return (
        <ChartWindowControls
          language="en"
          extentStart="1970-01-01"
          extentEnd={extentEnd}
          startDate="1970-01-01"
          endDate={endDate}
          onChange={vi.fn()}
        />
      );
    });

    const period = screen.getByRole('group', {
      name: periodLabel,
    });
    const start = screen.getByRole('slider', { name: startLabel });
    expect(period.querySelectorAll('time')).toHaveLength(0);
    for (const slider of screen.getAllByRole('slider')) {
      expect(slider.textContent).toBe('');
    }
    expect(start.getAttribute('aria-valuenow')).toBe('0');
    expect(start.getAttribute('aria-valuetext')).toBe(formatDay('1970-01-01'));
  });

  it('shows only the focused handle date and supports keyboard adjustment', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    renderWithLocale('en', () => (
      <ChartWindowControls
        language="en"
        extentStart={extentStart}
        extentEnd={extentEnd}
        startDate={startDate}
        endDate={endDate}
        onChange={onChange}
      />
    ));
    const [, start, end] = screen.getAllByRole('slider');
    await user.tab();
    await user.tab();
    expect(within(start).getByText(formatDay(startDate))).toBeTruthy();
    await user.keyboard('{ArrowRight}');
    expect(onChange).toHaveBeenLastCalledWith('2025-10-16', endDate);
    await user.tab();
    expect(start.textContent).toBe('');
    expect(within(end).getByText(formatDay(endDate))).toBeTruthy();
    await user.tab();
    expect(end.textContent).toBe('');
  });
});
