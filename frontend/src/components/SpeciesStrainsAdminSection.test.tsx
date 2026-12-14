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

import { createTranslator } from '../i18n';
import SpeciesStrainsAdminSection from './SpeciesStrainsAdminSection';

describe('SpeciesStrainsAdminSection navigation', () => {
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
