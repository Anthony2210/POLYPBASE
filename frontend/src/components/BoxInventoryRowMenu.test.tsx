import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { createTranslator } from '../i18n';
import type { BoxInventoryItem } from '../types';
import BoxInventoryRowMenu from './BoxInventoryRowMenu';

// jsdom lacks ResizeObserver, which the menu popover observes.
beforeAll(() => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});

afterEach(cleanup);

const t = createTranslator('fr');

function menuLabels(status: BoxInventoryItem['status']) {
  render(
    <BoxInventoryRowMenu
      box={{ global_code: 'DEMO-AAU-1.001', status }}
      disabled={false}
      onAction={vi.fn()}
      t={t}
    />,
  );
  const trigger = screen.queryByRole('button');
  if (!trigger) return null;
  fireEvent.click(trigger);
  return screen.getAllByRole('menuitem').map((item) => item.textContent);
}

describe('BoxInventoryRowMenu', () => {
  it.each([
    ['active', [t('boxArchiveAction')]],
    ['inactive', [t('boxActivateAction')]],
    ['pending_review', [t('boxLifecycleQualifyTitle')]],
  ] as const)('offers the %s lifecycle action', (status, labels) => {
    expect(menuLabels(status)).toEqual(labels);
  });

  it('offers no action, and so no Qualify, on a transferred box', () => {
    expect(menuLabels('transferred')).toBeNull();
  });
});
