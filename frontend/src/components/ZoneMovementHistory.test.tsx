import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';

import * as api from '../api/client';
import { createTranslator } from '../i18n';
import { renderWithLocale } from '../test/renderWithLocale';
import type { ThermalZone } from '../types';
import ZoneMovementHistoryPage from './ZoneMovementHistory';

it('keeps Back first through location loading, movement errors, and a missing location', async () => {
  const user = userEvent.setup();
  const onBack = vi.fn();
  const request = vi
    .spyOn(api, 'apiGet')
    .mockRejectedValue(new Error('Offline'));
  const t = createTranslator('en');
  const zone: ThermalZone = {
    id: 7,
    name: 'Demo rack',
    zone_type: 'rack',
    organization: { id: 1, name: 'Demo Lab', slug: 'demo-lab' },
    target_temperature_c: null,
    capacity: null,
    salinity_psu: null,
    is_active: true,
    box_count: 0,
    current_polyp_totals: { polyp_count: 0, unknown_box_count: 0 },
    latest_temperature: null,
    latest_salinity: null,
    probes: [],
  };
  const page = (isLoading: boolean, zone: ThermalZone | null) => (
    <ZoneMovementHistoryPage
      direction="arrival"
      isLoading={isLoading}
      language="en"
      zone={zone}
      onBack={onBack}
      onOpenBox={vi.fn()}
      onChangeDirection={vi.fn()}
      t={t}
    />
  );
  try {
    const { rerender } = renderWithLocale('en', () => page(true, null));
    expect(screen.getByText(t('zoneMovementHistoryTitle'))).toBeTruthy();
    const back = screen.getByRole('button', { name: t('back') });
    await user.tab();
    expect(document.activeElement).toBe(back);

    rerender(page(false, zone));
    await screen.findByRole('button', { name: t('commonTryAgain') });
    expect(document.activeElement).toBe(back);
    await user.keyboard('{Enter}');

    rerender(page(false, null));
    expect(screen.getByText(t('noZone'))).toBeTruthy();
    await user.click(screen.getByRole('button', { name: t('back') }));
    expect(onBack).toHaveBeenCalledTimes(2);
  } finally {
    request.mockRestore();
  }
});
