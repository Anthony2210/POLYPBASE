import { describe, expect, it } from 'vitest';

import type {
  LineageGraph,
  LineageGraphEdge,
  LineageGraphNode,
} from '../types';
import { orderFamily } from './familyTimeline';

function node(
  id: number,
  overrides: Partial<LineageGraphNode> = {},
): LineageGraphNode {
  return {
    id,
    global_code: `AFA-1.${String(id).padStart(3, '0')}`,
    local_code: '',
    status: 'active',
    species_name: 'Aurelia familia',
    thermal_zone_id: null,
    thermal_zone_name: null,
    organization_name: 'Alpha',
    is_root: false,
    first_record_on: '2026-01-05',
    last_record_on: '2026-03-02',
    deactivated_on: null,
    ...overrides,
  };
}

function edge(
  source: number,
  target: number,
  date: string | null = '2026-02-02',
  extra: Partial<LineageGraphEdge> = {},
): LineageGraphEdge {
  return {
    id: source * 1000 + target,
    source,
    target,
    relationship_type: 'subculture',
    allocated_polyps: null,
    event: date
      ? {
          id: source * 1000 + target,
          event_date: date,
          reason: '',
          notes: '',
          user: null,
          user_identity: null,
        }
      : null,
    ...extra,
  };
}

function graph(
  rootId: number,
  ids: number[],
  edges: LineageGraphEdge[],
): LineageGraph {
  return {
    root_box_id: rootId,
    nodes: ids.map((id) => node(id, { is_root: id === rootId })),
    edges,
    truncated: false,
    max_nodes: 250,
  };
}

const kins = (family: LineageGraph) =>
  orderFamily(family).map((entry) => [entry.node.id, entry.kin]);

describe('orderFamily', () => {
  it('orders mother, open box, sisters, daughters, then further relatives', () => {
    // 1 → 2 → 4 (open) → 6, 7; 2 → 3 (sister) → 8 (niece); 6 → 9.
    const family = graph(
      4,
      [1, 2, 3, 4, 6, 7, 8, 9],
      [
        edge(1, 2, '2025-06-02'),
        edge(2, 4, '2025-12-01'),
        edge(2, 3, '2025-12-01'),
        edge(4, 7, '2026-09-07'),
        edge(4, 6, '2026-05-18'),
        edge(3, 8, '2026-04-06'),
        edge(6, 9, '2026-10-05'),
      ],
    );

    expect(kins(family)).toEqual([
      [2, 'mother'],
      [4, 'current'],
      [3, 'sister'],
      [6, 'daughter'],
      [7, 'daughter'],
      [1, 'ancestor'],
      [9, 'descendant'],
      [8, 'relative'],
    ]);
  });

  it('keeps both stored mothers and never invents a link', () => {
    const family = graph(3, [1, 2, 3, 4], [edge(1, 3), edge(2, 3)]);

    expect(kins(family)).toEqual([
      [1, 'mother'],
      [2, 'mother'],
      [3, 'current'],
    ]);
    // Box 4 shares no stored link: it is not part of the cards.
    expect(orderFamily(family).some((entry) => entry.node.id === 4)).toBe(
      false,
    );
  });

  it('reads the origin from the stored link, zero and unknown kept apart', () => {
    const family = graph(
      1,
      [1, 2, 3, 4, 5],
      [
        edge(1, 2, '2026-02-02', { allocated_polyps: 0 }),
        edge(1, 3, '2026-02-02'),
        edge(1, 4, null, { relationship_type: 'historical_import' }),
        edge(1, 5, null),
      ],
    );
    const origins = Object.fromEntries(
      orderFamily(family).map((entry) => [entry.node.id, entry.origin]),
    );

    expect(origins[1]).toEqual({ kind: 'unknown' });
    expect(origins[2]).toEqual({
      kind: 'transplant',
      date: '2026-02-02',
      allocatedPolyps: 0,
    });
    expect(origins[3]).toEqual({
      kind: 'transplant',
      date: '2026-02-02',
      allocatedPolyps: null,
    });
    expect(origins[4]).toEqual({ kind: 'recovered' });
    expect(origins[5]).toEqual({ kind: 'linked' });
  });

  it('groups the daughters of one date under one subculture', () => {
    const family = graph(
      1,
      [1, 2, 3, 4, 5],
      [
        edge(1, 2, '2026-06-01', { allocated_polyps: 20 }),
        edge(1, 3, '2026-06-01', { allocated_polyps: 24 }),
        edge(1, 4, '2026-09-14'),
        edge(1, 5, null, { relationship_type: 'historical_import' }),
      ],
    );
    const [mother] = orderFamily(family);

    expect(mother.subcultures).toEqual([
      {
        id: 'family-subculture-1-2026-06-01',
        motherId: 1,
        date: '2026-06-01',
        daughters: [
          { id: 2, allocatedPolyps: 20 },
          { id: 3, allocatedPolyps: 24 },
        ],
      },
      {
        id: 'family-subculture-1-2026-09-14',
        motherId: 1,
        date: '2026-09-14',
        daughters: [{ id: 4, allocatedPolyps: null }],
      },
    ]);
  });

  it('returns only the open box when it has no link', () => {
    expect(kins(graph(1, [1], []))).toEqual([[1, 'current']]);
  });
});
