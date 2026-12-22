import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';

import { createTranslator } from '../i18n';
import { renderWithLocale } from '../test/renderWithLocale';
import { ZoneBoxesPage } from './ZonesView';

it('keeps Back first and usable while the directory loads and when its location is missing', async () => {
  const user = userEvent.setup();
  const onBack = vi.fn();
  const t = createTranslator('en');
  const page = (isLoading: boolean) => (
    <ZoneBoxesPage
      boxes={[]}
      isLoading={isLoading}
      language="en"
      zone={null}
      onBack={onBack}
      onOpenBox={vi.fn()}
      t={t}
    />
  );
  const { rerender } = renderWithLocale('en', () => page(true));
  expect(screen.getByText(t('zoneBoxesDirectoryTitle'))).toBeTruthy();
  const back = screen.getByRole('button', { name: t('back') });
  await user.tab();
  expect(document.activeElement).toBe(back);
  await user.keyboard('{Enter}');

  rerender(page(false));
  expect(screen.getByText(t('noZone'))).toBeTruthy();
  expect(document.activeElement).toBe(back);
  await user.click(screen.getByRole('button', { name: t('back') }));
  expect(onBack).toHaveBeenCalledTimes(2);
});
