"""Connected family of a box, read for the box sheet "Parenté" timeline."""

from collections import defaultdict

from apps.accounts.identity import serialize_user_identity
from apps.measurements.models import BiologicalMeasurement

from .box_history import box_chart_lifecycle_events
from .models import BoxLineage, BoxLocation, BoxMovement, SubcultureAllocation
from .zone_visibility import visible_zone

LINEAGE_GRAPH_MAX_NODES = 250


def build_lineage_graph(
    *, root_box, organization_ids, max_nodes=LINEAGE_GRAPH_MAX_NODES
):
    """Return the connected lineage family of ``root_box`` in the caller's scope.

    The caller must have authorized ``root_box`` within ``organization_ids``
    (the active institution). Only stored ``BoxLineage`` rows whose two boxes
    belong to that scope are followed; parentage is never inferred. Each box
    carries its canonical records, first and last record dates, and the
    setpoint of its current or last location, foreign zones masked. Each edge
    carries the immutable number of polyps given to the child, ``None`` when
    unknown. Read-only, no side effects.

    PERF: The query count does not grow with the family: one scoped query reads
    the lineage pairs, the traversal runs in memory, then a fixed set of bulk
    queries loads the visible rows.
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

    # Breadth-first, nearest generation first, so the node limit keeps the
    # boxes closest to the open one.
    visited_box_ids = {root_box.id}
    pending_box_ids = {root_box.id}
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

    visible_lineage_ids = [
        lineage_id
        for lineage_id in sorted(reached_lineage_ids)
        if all(box_id in visited_box_ids for box_id in ends_by_lineage[lineage_id])
    ]
    visible_lineages = list(
        BoxLineage.objects.filter(id__in=visible_lineage_ids)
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

    box_ids = list(boxes_by_id)
    records_by_box = _canonical_records_by_box(box_ids)
    last_zones = _last_location_zones(box_ids)
    lifecycle_events = {
        box_id: [
            {"kind": event["kind"], "occurred_at": event["occurred_at"]}
            for event in events
        ]
        for box_id, events in box_chart_lifecycle_events(
            boxes=list(boxes_by_id.values())
        ).items()
    }
    for box_id, moved_at in BoxMovement.objects.filter(
        box_id__in=box_ids, kind=BoxMovement.Kind.REACTIVATION
    ).values_list("box_id", "moved_at"):
        lifecycle_events.setdefault(box_id, []).append(
            {"kind": "reactivation", "occurred_at": moved_at.isoformat()}
        )
    allocations = _allocations_by_child(
        [lineage.child_box_id for lineage in visible_lineages]
    )

    return {
        "root_box_id": root_box.id,
        "nodes": [
            _serialize_lineage_graph_box(
                box,
                is_root=box.id == root_box.id,
                records=records_by_box.get(box.id, []),
                last_zone=last_zones.get(box.id),
                lifecycle_events=lifecycle_events.get(box.id, []),
            )
            for box in boxes_by_id.values()
        ],
        "edges": [
            _serialize_lineage_graph_edge(lineage, allocations)
            for lineage in visible_lineages
        ],
        "truncated": truncated,
        "max_nodes": max_nodes,
    }


def _canonical_records_by_box(box_ids):
    rows = (
        BiologicalMeasurement.objects.canonical()
        .filter(box_id__in=box_ids)
        .values(
            "id",
            "box_id",
            "measured_on",
            "origin",
            "created_at",
            "polyp_count",
            "ephyrae_count",
            "polyp_count_estimated",
            "ephyrae_count_estimated",
        )
    )
    records_by_box = defaultdict(list)
    for row in rows:
        records_by_box[row["box_id"]].append(row)
    for records in records_by_box.values():
        # A creation bonus record is the initial count: first on its day.
        records.sort(
            key=lambda row: (
                row["measured_on"],
                row["origin"] != BiologicalMeasurement.Origin.BOX_CREATION,
                row["created_at"],
                row["id"],
            )
        )
    return records_by_box


def _last_location_zones(box_ids):
    """Zone of each box's most recent recorded location period, if any."""
    locations = (
        BoxLocation.objects.filter(box_id__in=box_ids)
        .select_related("thermal_zone")
        .order_by("box_id", "-starts_at", "-id")
    )
    zones = {}
    for location in locations:
        zones.setdefault(location.box_id, location.thermal_zone)
    return zones


def _allocations_by_child(child_box_ids):
    return {
        allocation.child_box_id: allocation
        for allocation in SubcultureAllocation.objects.filter(
            child_box_id__in=child_box_ids
        ).only("child_box_id", "event_id", "allocated_polyps")
    }


def _serialize_record(row):
    return {
        "id": row["id"],
        "measured_on": row["measured_on"],
        # INVARIANT: Zero is a reading; a week without a record is simply absent.
        "polyp_count": row["polyp_count"],
        "ephyrae_count": row["ephyrae_count"],
        "polyp_count_estimated": row["polyp_count_estimated"],
        "ephyrae_count_estimated": row["ephyrae_count_estimated"],
        "is_initial": row["origin"] == BiologicalMeasurement.Origin.BOX_CREATION,
    }


def _serialize_lineage_graph_box(box, *, is_root, records, last_zone, lifecycle_events):
    zone = visible_zone(box.thermal_zone, box.organization_id)
    # SECURITY: A current or last location in another institution stays masked.
    setpoint_zone = (
        zone
        if box.thermal_zone_id is not None
        else visible_zone(last_zone, box.organization_id)
    )
    return {
        "id": box.id,
        "global_code": box.global_code,
        "local_code": box.local_code,
        "status": box.status,
        "species_name": box.strain.species.scientific_name,
        "thermal_zone_name": zone.name if zone else None,
        "organization_name": box.organization.name,
        "is_root": is_root,
        "first_record_on": records[0]["measured_on"] if records else None,
        "last_record_on": records[-1]["measured_on"] if records else None,
        "deactivated_on": box.deactivated_on,
        "setpoint_thermal_zone_name": setpoint_zone.name if setpoint_zone else None,
        # Decimal text like the other temperature fields; 0 is a real setpoint.
        "setpoint_temperature_c": (
            str(setpoint_zone.target_temperature_c)
            if setpoint_zone is not None
            and setpoint_zone.target_temperature_c is not None
            else None
        ),
        "records": [_serialize_record(row) for row in records],
        "lifecycle_events": lifecycle_events,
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
