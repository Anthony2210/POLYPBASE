"""Connected family of a box, read for the box sheet "Parenté" tab."""

from collections import defaultdict
from dataclasses import dataclass

from django.db.models import Max, Min

from apps.accounts.identity import serialize_user_identity
from apps.measurements.models import BiologicalMeasurement

from .models import BoxLineage, SubcultureAllocation
from .zone_visibility import visible_zone

LINEAGE_GRAPH_MAX_NODES = 250


@dataclass(frozen=True)
class FamilyTraversal:
    box_ids: frozenset
    visible_lineage_ids: list
    truncated: bool


def family_traversal(*, root_box_id, organization_ids, max_nodes):
    """Return the boxes and links of the family reached from ``root_box_id``.

    Only stored ``BoxLineage`` rows whose two boxes belong to
    ``organization_ids`` are followed; parentage is never inferred. The walk
    is breadth-first, nearest generation first, so ``max_nodes`` keeps the
    boxes closest to the root. One query, whatever the family size.
    """
    # SECURITY: Both ends are scoped so a link never reveals a foreign box.
    pairs = BoxLineage.objects.filter(
        parent_box__organization_id__in=organization_ids,
        child_box__organization_id__in=organization_ids,
    ).values_list("id", "parent_box_id", "child_box_id")
    lineage_ids_by_box = defaultdict(list)
    ends_by_lineage = {}
    for lineage_id, parent_id, child_id in pairs:
        ends_by_lineage[lineage_id] = (parent_id, child_id)
        lineage_ids_by_box[parent_id].append(lineage_id)
        lineage_ids_by_box[child_id].append(lineage_id)

    visited_box_ids = {root_box_id}
    pending_box_ids = {root_box_id}
    reached_lineage_ids = set()
    truncated = False
    while pending_box_ids:
        layer_lineage_ids = sorted(
            {
                lineage_id
                for box_id in pending_box_ids
                for lineage_id in lineage_ids_by_box.get(box_id, ())
            }
            - reached_lineage_ids
        )
        pending_box_ids = set()
        for lineage_id in layer_lineage_ids:
            reached_lineage_ids.add(lineage_id)
            for box_id in ends_by_lineage[lineage_id]:
                if box_id in visited_box_ids:
                    continue
                if len(visited_box_ids) >= max_nodes:
                    truncated = True
                    continue
                visited_box_ids.add(box_id)
                pending_box_ids.add(box_id)

    return FamilyTraversal(
        box_ids=frozenset(visited_box_ids),
        visible_lineage_ids=[
            lineage_id
            for lineage_id in sorted(reached_lineage_ids)
            if all(box_id in visited_box_ids for box_id in ends_by_lineage[lineage_id])
        ],
        truncated=truncated,
    )


def build_lineage_graph(
    *, root_box, organization_ids, max_nodes=LINEAGE_GRAPH_MAX_NODES
):
    """Return the connected lineage family of ``root_box`` in the caller's scope.

    The caller must have authorized ``root_box`` within ``organization_ids``
    (the active institution). Each box carries its first and last canonical
    record dates; each edge carries the immutable number of polyps given to
    the child, ``None`` when unknown. The charts of the displayed boxes are
    read separately (``family_charts``). Read-only, no side effects.

    PERF: The query count does not grow with the family: one scoped query reads
    the lineage pairs, the traversal runs in memory, then a fixed set of bulk
    queries loads the visible rows.
    """
    family = family_traversal(
        root_box_id=root_box.id,
        organization_ids=organization_ids,
        max_nodes=max_nodes,
    )
    visible_lineages = list(
        BoxLineage.objects.filter(id__in=family.visible_lineage_ids)
        .select_related(
            "parent_box",
            "parent_box__organization",
            "parent_box__strain",
            "parent_box__strain__species",
            "parent_box__thermal_zone",
            "child_box",
            "child_box__organization",
            "child_box__strain",
            "child_box__strain__species",
            "child_box__thermal_zone",
            "subculture_event",
            "subculture_event__user",
        )
        .order_by("id")
    )
    boxes_by_id = {root_box.id: root_box}
    for lineage in visible_lineages:
        boxes_by_id.setdefault(lineage.parent_box_id, lineage.parent_box)
        boxes_by_id.setdefault(lineage.child_box_id, lineage.child_box)

    record_bounds = {
        row["box_id"]: (row["first"], row["last"])
        for row in BiologicalMeasurement.objects.canonical()
        .filter(box_id__in=list(boxes_by_id))
        .order_by()
        .values("box_id")
        .annotate(first=Min("measured_on"), last=Max("measured_on"))
    }
    allocations = _allocations_by_child(
        [lineage.child_box_id for lineage in visible_lineages]
    )

    return {
        "root_box_id": root_box.id,
        "nodes": [
            _serialize_lineage_graph_box(
                box,
                is_root=box.id == root_box.id,
                record_bounds=record_bounds.get(box.id, (None, None)),
            )
            for box in boxes_by_id.values()
        ],
        "edges": [
            _serialize_lineage_graph_edge(lineage, allocations)
            for lineage in visible_lineages
        ],
        "truncated": family.truncated,
        "max_nodes": max_nodes,
    }


def _allocations_by_child(child_box_ids):
    return {
        allocation.child_box_id: allocation
        for allocation in SubcultureAllocation.objects.filter(
            child_box_id__in=child_box_ids
        ).only("child_box_id", "event_id", "allocated_polyps")
    }


def _serialize_lineage_graph_box(box, *, is_root, record_bounds):
    zone = visible_zone(box.thermal_zone, box.organization_id)
    first_record_on, last_record_on = record_bounds
    return {
        "id": box.id,
        "global_code": box.global_code,
        "local_code": box.local_code,
        "status": box.status,
        "species_name": box.strain.species.scientific_name,
        # SECURITY: A location in another institution stays masked.
        "thermal_zone_id": zone.id if zone else None,
        "thermal_zone_name": zone.name if zone else None,
        "organization_name": box.organization.name,
        "is_root": is_root,
        "first_record_on": first_record_on,
        "last_record_on": last_record_on,
        "deactivated_on": box.deactivated_on,
    }


def _serialize_lineage_graph_edge(lineage, allocations):
    event = lineage.subculture_event
    allocation = allocations.get(lineage.child_box_id)
    # Only the immutable allocation of this very event counts; a legacy event
    # without one leaves the given number unknown, never zero.
    allocated_polyps = (
        allocation.allocated_polyps
        if allocation is not None
        and event is not None
        and allocation.event_id == event.id
        else None
    )
    return {
        "id": lineage.id,
        "source": lineage.parent_box_id,
        "target": lineage.child_box_id,
        "relationship_type": lineage.relationship_type,
        "allocated_polyps": allocated_polyps,
        "event": (
            {
                "id": event.id,
                "event_date": event.event_date,
                "reason": event.reason,
                "notes": event.notes,
                "user": event.user.get_username() if event.user else None,
                "user_identity": serialize_user_identity(event.user),
            }
            if event
            else None
        ),
    }
