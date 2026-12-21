import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../api/client', () => ({
  ApiError: class ApiError extends Error {
    status: number;
    constructor(status: number, message: string) {
      super(message);
      this.status = status;
    }
  },
  apiGet: vi.fn(async () => ({
    institution_species: [],
    historical_species: [
      {
        species_id: 7,
        shared_scientific_name: 'Aurelia aurita',
        species_code: 'AAU',
        strain_count: 2,
        requires_historical_adoption: true,
      },
    ],
  })),
  apiPatch: vi.fn(),
  apiPost: vi.fn(),
}));

import { ApiError, apiGet } from '../api/client';
import { createTranslator } from '../i18n';
import { renderWithLocale } from '../test/renderWithLocale';
import SpeciesStrainsAdminSection from './SpeciesStrainsAdminSection';

describe('SpeciesStrainsAdminSection navigation', () => {
  it.each([
    [404, 'speciesDetailNotFound'],
    [503, 'speciesDetailLoadError'],
  ] as const)(
    'keeps Back first from loading through an HTTP %i',
    async (status, message) => {
      vi.mocked(apiGet).mockRejectedValueOnce(
        new ApiError(status, 'Unavailable'),
      );
      const user = userEvent.setup();
      const onBack = vi.fn();
      const t = createTranslator('en');
      renderWithLocale('en', (t) => (
        <SpeciesStrainsAdminSection
          target={{ kind: 'profile', id: 7 }}
          organizationId={1}
          organizationName="Demo Lab"
          boxTableVersion={0}
          boxes={[]}
          boxCollectionStatus="ready"
          onRetryBoxCollection={vi.fn()}
          language="en"
          onOpenSpecies={vi.fn()}
          onOpenMemberSpecies={vi.fn()}
          onOpenBox={vi.fn()}
          onOpenZone={vi.fn()}
          onBack={onBack}
          t={t}
        />
      ));

      expect(screen.getByText(t('loading'))).toBeTruthy();
      const back = screen.getByRole('button', { name: t('back') });
      expect(await screen.findByRole('alert')).toHaveProperty(
        'textContent',
        expect.stringContaining(t(message)),
      );
      await user.tab();
      expect(document.activeElement).toBe(back);
      await user.keyboard('{Enter}');
      expect(onBack).toHaveBeenCalledOnce();
    },
  );
  it('opens the shared member species page from the Administration catalogue', async () => {
    const user = userEvent.setup();
    const onOpenMemberSpecies = vi.fn();
    render(
      <SpeciesStrainsAdminSection
        target={null}
        organizationId={1}
        organizationName="Demo Lab"
        boxTableVersion={0}
        boxes={[]}
        boxCollectionStatus="ready"
        onRetryBoxCollection={vi.fn()}
        language="fr"
        onOpenSpecies={vi.fn()}
        onOpenMemberSpecies={onOpenMemberSpecies}
        onOpenBox={vi.fn()}
        onOpenZone={vi.fn()}
        onBack={vi.fn()}
        t={createTranslator('fr')}
      />,
    );

    const speciesLink = await screen.findByRole('link', {
      name: 'Aurelia aurita (AAU)',
    });
    expect(speciesLink.getAttribute('href')).toBe('/species/7');
    await user.click(speciesLink);
    expect(onOpenMemberSpecies).toHaveBeenCalledWith(7);
  });
});
