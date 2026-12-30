import type {
  LineageGraph,
  LineageGraphEdge,
  LineageGraphNode,
} from '../types';

/** Cards shown before "show the rest of the family". */
export const FAMILY_FIRST_CARDS = 6;

export type FamilyKin =
  | 'mother'
  | 'current'
  | 'sister'
  | 'daughter'
  | 'ancestor'
  | 'descendant'
  | 'relative';

// How the box entered the family, read from its first stored parent link only.
export type FamilyOrigin =
  | { kind: 'unknown' }
  | { kind: 'recovered' }
  | { kind: 'transplant'; date: string; allocatedPolyps: number | null }
  | { kind: 'linked' };

export type FamilySubculture = {
  // Chart event id on the mother's card, one diamond per date.
  id: string;
  motherId: number;
  date: string;
  daughters: { id: number; allocatedPolyps: number | null }[];
};

export type FamilyEntry = {
  node: LineageGraphNode;
  kin: FamilyKin;
  origin: FamilyOrigin;
  // Subcultures this box gave, by date.
  subcultures: FamilySubculture[];
};

function compareCodes(left: LineageGraphNode, right: LineageGraphNode) {
  return left.global_code.localeCompare(right.global_code);
}

function linkDate(
  edge: LineageGraphEdge,
  nodes: ReadonlyMap<number, LineageGraphNode>,
) {
  return (
    edge.event?.event_date ?? nodes.get(edge.target)?.first_record_on ?? null
  );
}

function compareLinks(
  left: LineageGraphEdge,
  right: LineageGraphEdge,
  nodes: ReadonlyMap<number, LineageGraphNode>,
) {
  const leftDate = linkDate(left, nodes);
  const rightDate = linkDate(right, nodes);
  if (leftDate !== rightDate) {
    if (leftDate == null) return 1;
    if (rightDate == null) return -1;
    return leftDate < rightDate ? -1 : 1;
  }
  return left.id - right.id;
}

function origin(
  incoming: readonly LineageGraphEdge[],
  nodes: ReadonlyMap<number, LineageGraphNode>,
): FamilyOrigin {
  const [first] = [...incoming].sort((left, right) =>
    compareLinks(left, right, nodes),
  );
  if (!first) return { kind: 'unknown' };
  if (first.relationship_type === 'historical_import')
    return { kind: 'recovered' };
  if (first.event)
    return {
      kind: 'transplant',
      date: first.event.event_date,
      allocatedPolyps: first.allocated_polyps,
    };
  // A stored link without a transplant event: no date or count is invented.
  return { kind: 'linked' };
}

function reachable(
  start: number,
  next: ReadonlyMap<number, readonly number[]>,
): Set<number> {
  const seen = new Set<number>();
  const pending = [...(next.get(start) ?? [])];
  while (pending.length) {
    const id = pending.shift() as number;
    if (seen.has(id)) continue;
    seen.add(id);
    pending.push(...(next.get(id) ?? []));
  }
  return seen;
}

/**
 * Cards in reading order: mother, open box, sisters, daughters, then the other
 * relatives nearest first. Only stored links count; nothing is inferred.
 */
export function orderFamily(graph: LineageGraph): FamilyEntry[] {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const root = nodes.get(graph.root_box_id);
  if (!root) return [];
  const edges = graph.edges.filter(
    (edge) => nodes.has(edge.source) && nodes.has(edge.target),
  );
  const parents = new Map<number, number[]>();
  const children = new Map<number, number[]>();
  const incoming = new Map<number, LineageGraphEdge[]>();
  const outgoing = new Map<number, LineageGraphEdge[]>();
  for (const edge of [...edges].sort((left, right) =>
    compareLinks(left, right, nodes),
  )) {
    parents.set(edge.target, [
      ...(parents.get(edge.target) ?? []),
      edge.source,
    ]);
    children.set(edge.source, [
      ...(children.get(edge.source) ?? []),
      edge.target,
    ]);
    incoming.set(edge.target, [...(incoming.get(edge.target) ?? []), edge]);
    outgoing.set(edge.source, [...(outgoing.get(edge.source) ?? []), edge]);
  }

  const kinById = new Map<number, FamilyKin>([[root.id, 'current']]);
  const ordered: number[] = [];
  const place = (ids: readonly number[], kin: FamilyKin) => {
    for (const id of ids) {
      if (kinById.has(id)) continue;
      kinById.set(id, kin);
      ordered.push(id);
    }
  };
  const mothers = [...new Set(parents.get(root.id) ?? [])].sort((left, right) =>
    compareCodes(
      nodes.get(left) as LineageGraphNode,
      nodes.get(right) as LineageGraphNode,
    ),
  );
  place(mothers, 'mother');
  ordered.push(root.id);
  place(
    mothers.flatMap((id) => children.get(id) ?? []),
    'sister',
  );
  place(children.get(root.id) ?? [], 'daughter');

  const ancestors = reachable(root.id, parents);
  const descendants = reachable(root.id, children);
  // Breadth-first over both directions, so the nearest relatives come first.
  const seen = new Set([root.id]);
  let layer = [root.id];
  while (layer.length) {
    const next: number[] = [];
    for (const id of layer) {
      for (const neighbour of [
        ...(parents.get(id) ?? []),
        ...(children.get(id) ?? []),
      ]) {
        if (seen.has(neighbour)) continue;
        seen.add(neighbour);
        next.push(neighbour);
      }
    }
    place(
      next.map((id) => id),
      'relative',
    );
    layer = next;
  }
  for (const id of ordered) {
    if (kinById.get(id) !== 'relative') continue;
    kinById.set(
      id,
      ancestors.has(id)
        ? 'ancestor'
        : descendants.has(id)
          ? 'descendant'
          : 'relative',
    );
  }

  return ordered.map((id) => {
    const node = nodes.get(id) as LineageGraphNode;
    const byDate = new Map<string, FamilySubculture>();
    for (const edge of outgoing.get(id) ?? []) {
      const date = edge.event?.event_date;
      if (!date) continue;
      const subculture = byDate.get(date) ?? {
        id: `family-subculture-${id}-${date}`,
        motherId: id,
        date,
        daughters: [],
      };
      subculture.daughters.push({
        id: edge.target,
        allocatedPolyps: edge.allocated_polyps,
      });
      byDate.set(date, subculture);
    }
    return {
      node,
      kin: kinById.get(id) as FamilyKin,
      origin: origin(incoming.get(id) ?? [], nodes),
      subcultures: [...byDate.values()],
    };
  });
}
