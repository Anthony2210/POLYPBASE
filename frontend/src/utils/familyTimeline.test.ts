import { describe, expect, it } from 'vitest';

import type {
  LineageGraph,
  LineageGraphEdge,
  LineageGraphNode,
  LineageGraphRecord,
} from '../types';
import {
  buildFamily,
  findEphyraePeaks,
  findRelatives,
  limitFamily,
  yearTicks,
} from './familyTimeline';

let recordId = 0;

function record(
  measured_on: string,
  polyp_count: number,
  ephyrae_count = 0,
): LineageGraphRecord {
  recordId += 1;
  return {
    id: recordId,
    measured_on,
    polyp_count,
    ephyrae_count,
    polyp_count_estimated: null,
    ephyrae_count_estimated: null,
    is_initial: false,
  };
}

function node(
  id: number,
  records: LineageGraphRecord[] = [],
  status = 'inactive',
): LineageGraphNode {
  return {
    id,
    global_code: `AFA-1.${String(id).padStart(3, '0')}`,
    local_code: '',
    status,
    species_name: 'Aurelia familia',
    thermal_zone_name: null,
    organization_name: 'Alpha',
    is_root: false,
    first_record_on: records[0]?.measured_on ?? null,
    last_record_on: records[records.length - 1]?.measured_on ?? null,
    deactivated_on: null,
    lifecycle_events: [],
    setpoint_thermal_zone_name: null,
    setpoint_temperature_c: null,
    records,
  };
}

function edge(
  source: number,
  target: number,
  event_date: string | null,
  extra: Partial<LineageGraphEdge> = {},
): LineageGraphEdge {
  return {
    id: source * 1000 + target,
    source,
    target,
    relationship_type: 'subculture',
    allocated_polyps: null,
    event: event_date
      ? {
          id: target,
          event_date,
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
  nodes: LineageGraphNode[],
  edges: LineageGraphEdge[],
): LineageGraph {
  return {
    root_box_id: rootId,
    nodes: nodes.map((item) => ({ ...item, is_root: item.id === rootId })),
    edges,
    truncated: false,
    max_nodes: 250,
  };
}

const order = (family: ReturnType<typeof buildFamily>) =>
  family.rows.map((row) => row.node.id);

describe('buildFamily', () => {
  it('lists a chain from the oldest box, one generation per row', () => {
    const family = buildFamily(
      graph(
        2,
        [
          node(3, [record('2026-05-04', 8)], 'active'),
          node(1, [record('2026-01-05', 10), record('2026-03-02', 4)]),
          node(2, [record('2026-03-02', 6), record('2026-05-04', 2)]),
        ],
        [edge(1, 2, '2026-03-02'), edge(2, 3, '2026-05-04')],
      ),
      '2026-06-01',
    );

    expect(order(family)).toEqual([1, 2, 3]);
    expect(family.domain).toEqual({ start: '2026-01-05', end: '2026-06-01' });
  });

  it('puts the most recent daughters first under their mother', () => {
    const family = buildFamily(
      graph(
        1,
        [
          node(1, [record('2026-01-05', 30)]),
          node(2, [record('2026-02-02', 5)]),
          node(3, [record('2026-04-06', 5)]),
          node(4, [record('2026-05-04', 5)]),
          node(5, [record('2026-03-02', 5)]),
        ],
        [
          edge(1, 2, '2026-02-02'),
          edge(1, 3, '2026-04-06'),
          edge(2, 4, '2026-05-04'),
          edge(1, 5, '2026-03-02'),
        ],
      ),
      '2026-06-01',
    );

    // Each daughter's own descendants follow it before the older sisters.
    expect(order(family)).toEqual([1, 3, 5, 2, 4]);
  });

  it('keeps a daughter with two mothers once and both links', () => {
    const family = buildFamily(
      graph(
        3,
        [
          node(1, [record('2026-01-05', 10)]),
          node(2, [record('2026-01-12', 10)]),
          node(3, [record('2026-03-02', 4)]),
        ],
        [edge(1, 3, '2026-03-02'), edge(2, 3, '2026-03-02')],
      ),
      '2026-06-01',
    );

    expect(order(family)).toEqual([1, 3, 2]);
    expect(family.links).toHaveLength(2);
    expect(findRelatives(family).mothers.map((item) => item.id)).toEqual([
      1, 2,
    ]);
  });

  it('ends an active bar today and an inactive bar at its last record', () => {
    const family = buildFamily(
      graph(
        1,
        [
          node(1, [record('2026-01-05', 3), record('2026-02-02', 0)]),
          node(2, [record('2026-02-02', 0)], 'active'),
          node(3, []),
        ],
        [edge(1, 2, '2026-02-02'), edge(1, 3, null)],
      ),
      '2026-06-01',
    );
    const rows = new Map(family.rows.map((row) => [row.node.id, row]));

    expect(rows.get(1)?.end).toBe('2026-02-02');
    expect(rows.get(2)?.end).toBe('2026-06-01');
    // A box without a record has no bar and no invented date.
    expect(rows.get(3)?.start).toBeNull();
    expect(rows.get(3)?.end).toBeNull();
    expect(family.links.find((link) => link.childId === 3)?.anchorDate).toBe(
      null,
    );
    // Zero is the last reading, not missing data.
    expect(rows.get(2)?.lastRecord?.polyp_count).toBe(0);
    expect(family.polypMax).toBe(3);
  });

  it('breaks curves over stop/reactivation gaps and through an open inactive period', () => {
    const records = [
      record('2026-01-05', 8),
      record('2026-01-12', 6),
      record('2026-01-19', 4),
      record('2026-01-26', 2),
    ];
    const stopped = node(1, records);
    stopped.lifecycle_events = [
      { kind: 'deactivation', occurred_at: '2026-01-08T10:00:00Z' },
      { kind: 'reactivation', occurred_at: '2026-01-15T10:00:00Z' },
    ];
    const stillInactive = node(2, records);
    stillInactive.lifecycle_events = [
      { kind: 'deactivation', occurred_at: '2026-01-08T10:00:00Z' },
    ];
    const repaired = node(3, records);

    const family = buildFamily(
      graph(1, [stopped, stillInactive, repaired], []),
      '2026-02-01',
    );
    const segments = new Map(
      family.rows.map((row) => [
        row.node.id,
        row.recordSegments.map((segment) => segment.map((item) => item.id)),
      ]),
    );

    expect(segments.get(1)).toEqual([
      [records[0].id],
      [records[1].id],
      [records[2].id, records[3].id],
    ]);
    expect(segments.get(2)).toEqual([
      [records[0].id],
      [records[1].id],
      [records[2].id],
      [records[3].id],
    ]);
    // A repaired inactive status has no effective lifecycle stop, so the
    // historical record curve remains connected.
    expect(segments.get(3)).toEqual([records.map((item) => item.id)]);
  });

  it('places a recovered link without event at the daughter start', () => {
    const family = buildFamily(
      graph(
        1,
        [
          node(1, [record('2026-01-05', 3)]),
          node(2, [record('2026-02-09', 2)]),
        ],
        [edge(1, 2, null, { relationship_type: 'historical_import' })],
      ),
      '2026-06-01',
    );

    expect(family.links[0]).toMatchObject({
      eventDate: null,
      anchorDate: '2026-02-09',
      isRecovered: true,
      allocatedPolyps: null,
    });
  });
});

describe('findEphyraePeaks', () => {
  it('keeps one dot per run of consecutive records, at the highest count', () => {
    const records = [
      record('2026-01-05', 10, 0),
      record('2026-01-12', 10, 2),
      record('2026-01-19', 10, 7),
      // A missing week does not split the run; a recorded zero does.
      record('2026-02-02', 10, 3),
      record('2026-02-09', 10, 0),
      record('2026-02-16', 10, 1),
    ];

    expect(findEphyraePeaks(records).map((item) => item.ephyrae_count)).toEqual(
      [7, 1],
    );
  });
});

describe('limitFamily and findRelatives', () => {
  const nodes = [node(1), node(2), node(3), node(4), node(5), node(6)];
  const edges = [
    edge(1, 2, '2026-01-05'),
    edge(2, 3, '2026-02-02'),
    edge(2, 4, '2026-03-02'),
    edge(3, 5, '2026-04-06'),
    edge(5, 6, '2026-05-04'),
  ];

  it('keeps the boxes nearest to the open one', () => {
    const family = buildFamily(graph(3, nodes, edges), '2026-06-01');
    const limited = limitFamily(family, 4);

    expect(new Set(order(limited))).toEqual(new Set([3, 2, 5, 1]));
    expect(
      limited.links.every(
        (link) =>
          order(limited).includes(link.parentId) &&
          order(limited).includes(link.childId),
      ),
    ).toBe(true);
    expect(limitFamily(family, 10)).toBe(family);
  });

  it('names mother, sisters and daughters from stored links only', () => {
    const relatives = findRelatives(
      buildFamily(graph(3, nodes, edges), '2026-06-01'),
    );

    expect(relatives.mothers.map((item) => item.id)).toEqual([2]);
    expect(relatives.sisters.map((item) => item.id)).toEqual([4]);
    expect(relatives.daughters.map((item) => item.id)).toEqual([5]);
  });
});

describe('yearTicks', () => {
  it('marks each new year inside the range', () => {
    expect(yearTicks('2024-06-03', '2026-02-02')).toEqual([
      '2025-01-01',
      '2026-01-01',
    ]);
    expect(yearTicks('2026-01-05', '2026-06-01')).toEqual([]);
  });
});
