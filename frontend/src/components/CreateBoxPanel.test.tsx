import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createTranslator } from '../i18n';
import type { BoxDetail, ExportOptions } from '../types';
import CreateBoxPanel from './CreateBoxPanel';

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
});
