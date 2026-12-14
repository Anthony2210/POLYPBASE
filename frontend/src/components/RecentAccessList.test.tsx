import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { createTranslator } from '../i18n';
import type { BoxItem } from '../types';
import RecentAccessList from './RecentAccessList';

const tFr = createTranslator('fr');

function makeBox(id: number, code: string): BoxItem {
  return {
    id,
    global_code: code,
    local_code: code,
    species: {
      id: 1,
      scientific_name: 'Aurelia aurita',
      code: 'AAU',
    },
    thermal_zone: { id: 2, name: 'Armoire Nord' },
  } as unknown as BoxItem;
}

it('reserves the recent-panel space with LoadingBlock slots on first paint before boxes load', () => {
  const { container, rerender } = render(
    <RecentAccessList
      boxes={[]}
      isPhoneLayout={false}
      onSelectBox={vi.fn()}
      pendingCount={3}
      t={tFr}
    />,
  );

  const section = screen.getByRole('region', {
    name: tFr('recentAccessAriaLabel'),
  });
  expect(section.getAttribute('aria-busy')).toBe('true');
  expect(
    container.querySelectorAll('[data-recent-loading-slot="true"]'),
  ).toHaveLength(3);
  expect(screen.queryByText(tFr('noRecentScans'))).toBeNull();

  // Partial load: 1 box loaded, 2 slots still reserved
  rerender(
    <RecentAccessList
      boxes={[makeBox(1, 'DEMO-AAU-1.001')]}
      isPhoneLayout={false}
      onSelectBox={vi.fn()}
      pendingCount={2}
      t={tFr}
    />,
  );
  expect(screen.getByRole('button', { name: /DEMO-AAU-1\.001/ })).toBeTruthy();
  expect(
    container.querySelectorAll('[data-recent-loading-slot="true"]'),
  ).toHaveLength(2);

  // Full load: 3 boxes loaded, 0 placeholders, same section landmark
  rerender(
    <RecentAccessList
      boxes={[
        makeBox(1, 'DEMO-AAU-1.001'),
        makeBox(2, 'DEMO-AAU-1.002'),
        makeBox(3, 'DEMO-AAU-1.003'),
      ]}
      isPhoneLayout={false}
      onSelectBox={vi.fn()}
      pendingCount={0}
      t={tFr}
    />,
  );
  expect(section.getAttribute('aria-busy')).toBeNull();
  expect(
    container.querySelectorAll('[data-recent-loading-slot="true"]'),
  ).toHaveLength(0);
});

it('shows the empty message only when there are no boxes and no pending slots', () => {
  render(
    <RecentAccessList
      boxes={[]}
      isPhoneLayout={false}
      onSelectBox={vi.fn()}
      pendingCount={0}
      t={tFr}
    />,
  );

  expect(screen.getByText(tFr('noRecentScans'))).toBeTruthy();
});
