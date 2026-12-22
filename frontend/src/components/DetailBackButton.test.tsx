import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';

import { createTranslator } from '../i18n';
import { renderWithLocale } from '../test/renderWithLocale';
import DetailBackButton from './DetailBackButton';

it.each(['fr', 'en', 'ja'] as const)(
  'shows the localized Back label and supports native keyboard and pointer activation (%s)',
  async (language) => {
    const user = userEvent.setup();
    const onBack = vi.fn();
    const onSubmit = vi.fn((event) => event.preventDefault());
    renderWithLocale(language, (t) => (
      <form onSubmit={onSubmit}>
        <DetailBackButton label={t('back')} onBack={onBack} />
      </form>
    ));

    const label = createTranslator(language)('back');
    const button = screen.getByRole('button', { name: label });
    expect(screen.getByText(label)).toBe(button);
    expect(button.querySelector('svg')?.getAttribute('aria-hidden')).toBe(
      'true',
    );
    await user.tab();
    expect(document.activeElement).toBe(button);
    await user.keyboard('{Enter}');
    await user.keyboard(' ');
    await user.click(button);
    expect(onBack).toHaveBeenCalledTimes(3);
    expect(onSubmit).not.toHaveBeenCalled();
  },
);
