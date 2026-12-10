import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { apiGet } from '../api/client';
import { createTranslator } from '../i18n';
import type { PersonalActionsResponse } from '../types';
import PilotageActions from './PilotageActions';

vi.mock('../api/client', () => ({ apiGet: vi.fn() }));

const code = 'DEMO-AAU-1.001';
const description = `Box planned weekday updated: ${code}`;
const boxReference = { id: 12, global_code: code, species_scientific_name: '' };

it.each([
  {
    language: 'en',
    isTablet: false,
    after: 5,
    headline: `Record day changed for ${code}:`,
    changeText: 'Previous: Monday→New: Friday',
  },
  {
    language: 'fr',
    isTablet: true,
    after: null,
    headline: `Modification du jour de relevé de ${code} :`,
    changeText: 'Avant: lundi→Après: aucun jour',
  },
] as const)(
  'shows the localized weekday change in $language',
  async ({ language, isTablet, after, headline, changeText }) => {
    const changes = { planned_weekday: { before: 1, after } };
    vi.mocked(apiGet).mockResolvedValueOnce({
      results: [
        {
          id: 1,
          user_identity: null,
          edited_by_identity: null,
          created_at: '2026-04-15T10:00:00Z',
          action: 'update',
          action_label: 'Updated',
          family: 'boxes',
          resource: {
            type: 'box',
            account_identity: null,
            identifier: code,
            label: null,
          },
          description,
          details: { changes },
          business_details: { type: 'box', changes },
          box_reference: isTablet ? null : boxReference,
          context: {},
        },
      ],
    } satisfies PersonalActionsResponse);
    const onOpenBox = vi.fn();
    render(
      <PilotageActions
        activeOrganizationId={7}
        isTablet={isTablet}
        onOpenBox={onOpenBox}
        onOpenProfileActions={vi.fn()}
        t={createTranslator(language)}
      />,
    );

    const row = await screen.findByRole('listitem');
    expect(row.textContent).toContain(`${headline} ${changeText}`);
    expect(row.textContent).not.toContain(description);
    if (isTablet) {
      expect(within(row).queryByRole('link')).toBeNull();
    } else {
      const boxLink = within(row).getByRole('link', { name: code });
      expect(boxLink.getAttribute('href')).toBe(`/boxes/${code}`);
      fireEvent.click(boxLink);
      expect(onOpenBox).toHaveBeenCalledWith(boxReference.id);
    }
  },
);
