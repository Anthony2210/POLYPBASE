"""Typed biological history: operations are not editable measurements."""

from django.db.models import F

from apps.accounts.identity import serialize_user_identity

from .models import BoxLineage, SubcultureAllocation


def _author(user, name=None):
    return {
        "id": user.pk if user else None,
        "username": name or (user.get_username() if user else None),
    }


def _allocations(event, organization_id):
    return [
        {
            "id": row.pk,
            "position": row.position,
            "child_box_id": row.child_box_id,
            "child_global_code": row.child_global_code,
            "allocated_polyps": row.allocated_polyps,
        }
        for row in event.allocations.all()
        if row.child_box.organization_id == organization_id
    ]


def incoming_subcultures(box):
    """Return same-institution source events without creating new chart points."""
    relations = (
        BoxLineage.objects.filter(
            child_box=box,
            parent_box__organization_id=box.organization_id,
            subculture_event__parent_box_id=F("parent_box_id"),
        )
        .select_related(
            "parent_box",
            "subculture_event__user",
            "child_box__subculture_initialization",
        )
        .order_by("-subculture_event__event_date", "-subculture_event_id")
    )
    rows = []
    for relation in relations:
        event = relation.subculture_event
        allocation = getattr(relation.child_box, "subculture_initialization", None)
        rows.append(
            {
                "id": event.pk,
                "effective_date": event.event_date.isoformat(),
                "timestamp": event.occurred_at.isoformat()
                if event.occurred_at
                else None,
                "user_identity": serialize_user_identity(event.user),
                "allocated_polyps": allocation.allocated_polyps
                if allocation and allocation.event_id == event.pk
                else None,
                "parent": {
                    "id": relation.parent_box_id,
                    "global_code": relation.parent_box.global_code,
                },
                "notes": event.notes,
            }
        )
    return rows


def subculture_snapshot(event):
    """Project a stored mother snapshot for a caller-authorized event."""
    return {
        "id": event.pk,
        "effective_date": event.event_date.isoformat(),
        "state_sequence": event.parent_state_sequence,
        "polyp_count_before": event.parent_polyp_count_before,
        "polyp_count_after": event.parent_polyp_count_after,
    }


def biological_timeline(box, *, context, measurements=None):
    from .serializers import BiologicalMeasurementSerializer

    entries = []
    # Callers holding already annotated canonical records (the detail
    # serializer's period computation) pass them; others read the relation.
    timeline_measurements = (
        measurements if measurements is not None else box.biological_measurements.all()
    )
    has_bonus_record = False
    for measurement in timeline_measurements:
        if measurement.duplicate_of_id is not None:
            continue
        if measurement.origin == "box_creation":
            has_bonus_record = True
        measurement_serializer = BiologicalMeasurementSerializer(
            measurement, context=context
        )
        entries.append(
            {
                "kind": "measurement",
                "id": measurement.pk,
                "identity": f"measurement:{measurement.pk}",
                "author": _author(measurement.user),
                "timestamp": measurement.created_at.isoformat(),
                "user_identity": serialize_user_identity(measurement.user),
                "effective_date": measurement.measured_on.isoformat(),
                "polyp_count_before": None,
                "polyp_count_after": measurement.polyp_count,
                "allocated_polyps": None,
                "allocations": [],
                "children": [],
                "can_edit": getattr(measurement_serializer, "get_can_edit")(
                    measurement
                ),
                "state_sequence": measurement.polyp_state_sequence,
            }
        )
    events = box.source_subculture_events.select_related("user").prefetch_related(
        "allocations__child_box", "lineages__child_box"
    )
    for event in events:
        allocations = _allocations(event, box.organization_id)
        child_rows = (
            event.allocations.all()
            if event.occurred_at is not None
            else event.lineages.all()
        )
        children = [
            {"id": row.child_box_id, "global_code": row.child_box.global_code}
            for row in child_rows
            if row.child_box.organization_id == box.organization_id
        ]
        entries.append(
            {
                "kind": "subculture",
                **subculture_snapshot(event),
                "identity": f"subculture:{event.pk}",
                "author": _author(event.user, event.author_name),
                "user_identity": serialize_user_identity(event.user),
                "timestamp": event.occurred_at.isoformat()
                if event.occurred_at
                else None,
                "allocated_polyps": event.allocated_polyp_count,
                "parent_state_snapshot": event.parent_state_snapshot,
                "allocations": allocations,
                "children": children,
                "can_edit": False,
                "reason": event.reason,
                "notes": event.notes,
            }
        )
    allocation = (
        SubcultureAllocation.objects.select_related(
            "event", "event__user", "event__parent_box"
        )
        .filter(
            child_box=box,
            event__parent_box__organization_id=box.organization_id,
            event__occurred_at__isnull=False,
            allocated_polyps__isnull=False,
        )
        .first()
    )
    # A bonus initial record (transplant) already carries the allocation as the
    # child's first point: never emit the initialization entry on top of it.
    if allocation and not has_bonus_record:
        event = allocation.event
        entries.append(
            {
                "kind": "subculture_initialization",
                "id": allocation.pk,
                "identity": f"subculture_initialization:{allocation.pk}",
                "event_id": event.pk,
                "author": _author(event.user, event.author_name),
                "user_identity": serialize_user_identity(event.user),
                "timestamp": event.occurred_at.isoformat(),
                "effective_date": event.event_date.isoformat(),
                "state_sequence": allocation.child_state_sequence,
                "polyp_count_before": None,
                "polyp_count_after": allocation.allocated_polyps,
                "allocated_polyps": allocation.allocated_polyps,
                "allocations": [],
                "children": [],
                "parent": {
                    "id": event.parent_box_id,
                    "global_code": event.parent_box.global_code,
                },
                "can_edit": False,
            }
        )
    return sorted(
        entries,
        key=lambda entry: (
            entry["effective_date"],
            entry["state_sequence"] or 0,
            entry["timestamp"] or "",
            entry["identity"],
        ),
        reverse=True,
    )
