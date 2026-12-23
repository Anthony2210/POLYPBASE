import { describe, expect, it } from 'vitest';

import { getBoxStatusPresentation } from '../boxStatus';
import type { BoxItem } from '../types';
import { filterBoxSearchResults } from './boxLookup';

const box = (id: number, status: string) => ({ id, status }) as BoxItem;

describe('transferred boxes in search', () => {
  const matches = [
    box(1, 'transferred'),
    box(2, 'inactive'),
    box(3, 'active'),
    box(4, 'pending_review'),
  ];

  it('appear only under All, after every other known status', () => {
    expect(filterBoxSearchResults(matches, 'active').map((b) => b.id)).toEqual([
      3,
    ]);
    expect(
      filterBoxSearchResults(matches, 'inactive').map((b) => b.id),
    ).toEqual([2]);
    expect(filterBoxSearchResults(matches, 'all').map((b) => b.id)).toEqual([
      3, 4, 2, 1,
    ]);
  });

  it('carry their own label and tone in every language', () => {
    expect(getBoxStatusPresentation('transferred', 'fr')).toEqual({
      label: 'Transférée',
      tone: 'transferred',
    });
    expect(getBoxStatusPresentation('transferred', 'en')).toEqual({
      label: 'Transferred',
      tone: 'transferred',
    });
    expect(getBoxStatusPresentation('transferred', 'ja')).toEqual({
      label: '移管済み',
      tone: 'transferred',
    });
  });
});
