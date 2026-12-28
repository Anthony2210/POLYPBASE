import type {
  LineageGraph,
  LineageGraphEdge,
  LineageGraphNode,
  LineageGraphRecord,
} from '../types';

const DAY_MS = 86_400_000;

/** Rows shown before "show the rest" in a large family, nearest boxes first. */
export const FAMILY_VISIBLE_ROWS = 12;

export type FamilyRow = {
  node: LineageGraphNode;
  // Bar bounds: first record to last record, or to today while active.
  // Both null when the box has no record: no bar is invented.
  start: string | null;
  end: string | null;
  lastRecord: LineageGraphRecord | null;
  ephyraePeaks: LineageGraphRecord[];
  recordSegments: LineageGraphRecord[][];
  parentIds: number[];
  childIds: number[];
};

type LifecycleGap = { start: number; end: number };

export type FamilyLink = {
  id: number;
  parentId: number;
  childId: number;
  // Recorded subculture date; null for a link without an event.
  eventDate: string | null;
  // Where the connector is drawn: the event date, or the daughter's first
  // record for a link without an event. Null draws no connector.
  anchorDate: string | null;
  isRecovered: boolean;
  allocatedPolyps: number | null;
};

export type Family = {
  rootId: number;
  // Depth-first: each mother is followed by her daughters, most recent first,
  // so a connector only passes left of the bars it goes by.
  rows: FamilyRow[];
  links: FamilyLink[];
  // Box ids by distance from the open box, used to limit a large family.
  nearestIds: number[];
  domain: { start: string; end: string } | null;
  polypMax: number;
};

export function dayNumber(isoDate: string) {
  return Math.round(Date.parse(`${isoDate.slice(0, 10)}T00:00:00Z`) / DAY_MS);
}

export function localIsoDate(date = new Date()) {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

/**
 * One peak per run of consecutive records with ephyrae, at its highest count.
 * Zero ends a run; a missing week does not, since no record exists for it.
 */
export function findEphyraePeaks(records: readonly LineageGraphRecord[]) {
  const peaks: LineageGraphRecord[] = [];
  let peak: LineageGraphRecord | null = null;
  for (const record of records) {
    if (record.ephyrae_count > 0) {
      if (!peak || record.ephyrae_count > peak.ephyrae_count) peak = record;
    } else if (peak) {
      peaks.push(peak);
      peak = null;
    }
  }
  if (peak) peaks.push(peak);
  return peaks;
}

function compareDatesDescending(left: string | null, right: string | null) {
  if (left === right) return 0;
  if (left == null) return 1;
  if (right == null) return -1;
  return left < right ? 1 : -1;
}

function compareDatesAscending(left: string | null, right: string | null) {
  if (left === right) return 0;
  if (left == null) return 1;
  if (right == null) return -1;
  return left < right ? -1 : 1;
}

function buildLink(
  edge: LineageGraphEdge,
  nodesById: Map<number, LineageGraphNode>,
): FamilyLink {
  const eventDate = edge.event?.event_date ?? null;
  return {
    id: edge.id,
    parentId: edge.source,
    childId: edge.target,
    eventDate,
    anchorDate:
      eventDate ?? nodesById.get(edge.target)?.first_record_on ?? null,
    isRecovered: edge.relationship_type === 'historical_import',
    allocatedPolyps: edge.allocated_polyps,
  };
}

export function buildFamily(graph: LineageGraph, today: string): Family {
  const nodesById = new Map(graph.nodes.map((node) => [node.id, node]));
  const links = graph.edges
    .filter((edge) => nodesById.has(edge.source) && nodesById.has(edge.target))
    .map((edge) => buildLink(edge, nodesById));
  const childLinks = new Map<number, FamilyLink[]>();
  const parentIds = new Map<number, number[]>();
  for (const link of links) {
    childLinks.set(link.parentId, [
      ...(childLinks.get(link.parentId) ?? []),
      link,
    ]);
    parentIds.set(link.childId, [
      ...(parentIds.get(link.childId) ?? []),
      link.parentId,
    ]);
  }
  for (const list of childLinks.values()) {
    list.sort(
      (left, right) =>
        compareDatesDescending(left.anchorDate, right.anchorDate) ||
        compareCodes(nodesById.get(left.childId), nodesById.get(right.childId)),
    );
  }

  const rowsById = new Map<number, FamilyRow>();
  for (const node of graph.nodes) {
    const lastRecord = node.records[node.records.length - 1] ?? null;
    const start = node.first_record_on;
    const end =
      start == null
        ? null
        : node.status === 'active'
          ? maxDate(today, node.last_record_on ?? start)
          : (node.last_record_on ?? start);
    rowsById.set(node.id, {
      node,
      start,
      end,
      lastRecord,
      ephyraePeaks: findEphyraePeaks(node.records),
      recordSegments: splitRecordsOnLifecycleGaps(
        node.records,
        resolveLifecycleGaps(node.lifecycle_events),
      ),
      parentIds: parentIds.get(node.id) ?? [],
      childIds: (childLinks.get(node.id) ?? []).map((link) => link.childId),
    });
  }

  const roots = graph.nodes
    .filter((node) => !parentIds.has(node.id))
    .sort(
      (left, right) =>
        compareDatesAscending(left.first_record_on, right.first_record_on) ||
        compareCodes(left, right),
    );
  const ordered: FamilyRow[] = [];
  const placed = new Set<number>();
  function place(id: number) {
    if (placed.has(id)) return;
    placed.add(id);
    const row = rowsById.get(id);
    if (row) ordered.push(row);
    for (const link of childLinks.get(id) ?? []) place(link.childId);
  }
  for (const root of roots) place(root.id);
  // A stored cycle has no root: keep every box reachable anyway.
  for (const node of graph.nodes) place(node.id);

  const dates = [
    ...ordered.flatMap((row) => [row.start, row.end]),
    ...links.map((link) => link.anchorDate),
  ]
    .filter((date): date is string => date != null)
    .sort();
  // ISO dates sort as text, so the first and last bound the time axis.
  const domain = dates.length
    ? { start: dates[0], end: dates[dates.length - 1] }
    : null;
  let polypMax = 0;
  for (const node of graph.nodes)
    for (const record of node.records)
      polypMax = Math.max(polypMax, record.polyp_count);

  return {
    rootId: graph.root_box_id,
    rows: ordered,
    links,
    nearestIds: nearestFirst(graph.root_box_id, rowsById, childLinks),
    domain,
    polypMax,
  };
}

/** Breadth-first from the open box: mothers, then daughters, most recent first. */
function nearestFirst(
  rootId: number,
  rowsById: Map<number, FamilyRow>,
  childLinks: Map<number, FamilyLink[]>,
) {
  const order = [rootId];
  const seen = new Set(order);
  for (let index = 0; index < order.length; index += 1) {
    const id = order[index];
    const row = rowsById.get(id);
    const neighbours = [
      ...(row?.parentIds ?? []),
      ...(childLinks.get(id) ?? []).map((link) => link.childId),
    ];
    for (const next of neighbours) {
      if (seen.has(next)) continue;
      seen.add(next);
      order.push(next);
    }
  }
  return order;
}

/** Keep the boxes nearest to the open one; links stay only between kept boxes. */
export function limitFamily(family: Family, maxRows: number): Family {
  if (family.rows.length <= maxRows) return family;
  const kept = new Set(family.nearestIds.slice(0, maxRows));
  return {
    ...family,
    rows: family.rows.filter((row) => kept.has(row.node.id)),
    links: family.links.filter(
      (link) => kept.has(link.parentId) && kept.has(link.childId),
    ),
  };
}

export type FamilyRelatives = {
  mothers: LineageGraphNode[];
  sisters: LineageGraphNode[];
  daughters: LineageGraphNode[];
};

/** Direct relatives of the open box from stored links only. */
export function findRelatives(family: Family): FamilyRelatives {
  const rowsById = new Map(family.rows.map((row) => [row.node.id, row]));
  const root = rowsById.get(family.rootId);
  const nodes = (ids: Iterable<number>) =>
    [...ids].flatMap((id) => {
      const node = rowsById.get(id)?.node;
      return node ? [node] : [];
    });
  if (!root) return { mothers: [], sisters: [], daughters: [] };
  const sisterIds = new Set<number>();
  for (const motherId of root.parentIds)
    for (const childId of rowsById.get(motherId)?.childIds ?? [])
      if (childId !== root.node.id) sisterIds.add(childId);
  return {
    mothers: nodes(root.parentIds),
    sisters: nodes(sisterIds),
    daughters: nodes(root.childIds),
  };
}

function resolveLifecycleGaps(
  events: LineageGraphNode['lifecycle_events'],
): LifecycleGap[] {
  const ordered = events
    .filter((event) => event.occurred_at != null)
    .map((event) => ({
      kind: event.kind,
      time: Date.parse(event.occurred_at as string),
    }))
    .filter((event) => Number.isFinite(event.time))
    .sort((left, right) => left.time - right.time);
  return ordered.flatMap((stopped, index) => {
    if (stopped.kind !== 'deactivation') return [];
    const resumed = ordered
      .slice(index + 1)
      .find((event) => event.kind === 'reactivation');
    return [{ start: stopped.time, end: resumed?.time ?? Infinity }];
  });
}

function splitRecordsOnLifecycleGaps(
  records: readonly LineageGraphRecord[],
  gaps: readonly LifecycleGap[],
) {
  const segments: LineageGraphRecord[][] = [];
  const instant = (date: string) =>
    new Date(`${date.slice(0, 10)}T00:00:00`).getTime();
  records.forEach((record, index) => {
    const previous = records[index - 1];
    if (
      !previous ||
      gaps.some(
        (gap) =>
          gap.start < instant(record.measured_on) &&
          gap.end > instant(previous.measured_on),
      )
    ) {
      segments.push([]);
    }
    segments[segments.length - 1].push(record);
  });
  return segments;
}

export function yearTicks(start: string, end: string) {
  const ticks: string[] = [];
  for (
    let year = Number(start.slice(0, 4)) + 1;
    year <= Number(end.slice(0, 4));
    year += 1
  )
    ticks.push(`${year}-01-01`);
  return ticks;
}

function maxDate(left: string, right: string) {
  return [left, right].sort()[1];
}

function compareCodes(left?: LineageGraphNode, right?: LineageGraphNode) {
  return (left?.global_code ?? '').localeCompare(right?.global_code ?? '');
}
