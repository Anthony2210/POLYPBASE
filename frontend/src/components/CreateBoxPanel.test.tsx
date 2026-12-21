import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../api/client';
import { createTranslator } from '../i18n';
import type { BoxDetail, ExportOptions } from '../types';
import CreateBoxPanel, { getCreateBoxFieldError } from './CreateBoxPanel';

afterEach(cleanup);

describe('CreateBoxPanel', () => {
  it('gives the initial estimate checkbox a distinct accessible name', async () => {
    const t = createTranslator('fr');
    render(
      <CreateBoxPanel
        exportOptions={null as unknown as ExportOptions}
        isOptionsLoading={false}
        profile={null}
        onCreateBox={vi.fn(async () => null as unknown as BoxDetail)}
        onResolveBoxCreation={vi.fn()}
        isOperationCurrent={() => true}
        onRequestOptions={vi.fn()}
        onSelectBox={vi.fn()}
        t={t}
      />,
    );

    screen.getByRole('button', { name: t('createBoxOpen') }).click();

    expect(
      await screen.findByRole('checkbox', {
        name: `${t('measurementEstimation')}: ${t('createBoxInitialPolyps')}`,
      }),
    ).toBeTruthy();
  });

  it.each(['fr', 'en', 'ja'] as const)(
    'translates box_entered_on_in_future in %s',
    (language) => {
      const t = createTranslator(language);
      const settledError = new ApiError(422, 'Rejected', {
        entered_on: ['The entry date cannot be in the future.'],
        error_code: 'box_entered_on_in_future',
        code: 'box_creation_intent_settled',
      });
      expect(getCreateBoxFieldError(settledError, t)).toBe(
        t('createBoxEnteredOnFutureError'),
      );
      const directError = new ApiError(400, 'Rejected', {
        entered_on: ['The entry date cannot be in the future.'],
        code: 'box_entered_on_in_future',
      });
      expect(getCreateBoxFieldError(directError, t)).toBe(
        t('createBoxEnteredOnFutureError'),
      );
    },
  );
});
