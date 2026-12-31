"""Shared read-only access to reconstructed historical location transitions.

An institution with a ``ReconstructedMovementImport`` receipt reads solely from
its stored ``ReconstructedBoxMovement`` rows; an institution without a receipt
falls back to the live projection in ``historical_location_transitions``.
Callers remain responsible for authentication, authorization and institution
scope, and must never choose the source themselves.

Nothing here writes to the database. On PostgreSQL, an outermost call executes
its receipt check and read inside one REPEATABLE READ, READ ONLY snapshot so a
concurrent import cannot mix sources.
"""

from collections import defaultdict

from django.db.models import F, Q

from . import historical_location_transitions as projection
from .models import ReconstructedBoxMovement, ReconstructedMovementImport
from .read_only_snapshot import read_only_snapshot

_STORED_ORDER = (
    "box_id",
    "starts_on",
    "origin_reading_id",
    "ends_before",
    "destination_reading_id",
    "pk",
)


def imported_organization_ids(organization_ids):
    """Return the subset of ``organization_ids`` that have an import receipt."""
    scoped = set(organization_ids)
    if not scoped:
        return set()
    return set(
        ReconstructedMovementImport.objects.filter(
            organization_id__in=scoped
        ).values_list("organization_id", flat=True)
    )


def has_reconstructed_movement_import(*, organization_id):
    """True iff ``organization_id`` has cut over to stored reconstructed rows."""
    return ReconstructedMovementImport.objects.filter(
        organization_id=organization_id
    ).exists()


def _serialize_stored_row(row):
    """Return the exact projection shape, refreshing live scoped labels only."""
    payload = row.to_projection()
    payload["box_code"] = row.box.global_code
    payload["box_status"] = row.box.status
    if (
        payload["from_thermal_zone"] is not None
        and row.from_thermal_zone_id is not None
    ):
        payload["from_thermal_zone"] = {
            **payload["from_thermal_zone"],
            "id": row.from_thermal_zone_id,
            "name": row.from_thermal_zone.name,
        }
    if payload["to_thermal_zone"] is not None and row.to_thermal_zone_id is not None:
        payload["to_thermal_zone"] = {
            **payload["to_thermal_zone"],
            "id": row.to_thermal_zone_id,
            "name": row.to_thermal_zone.name,
        }
    return payload


def _stored_queryset(*, organization_id):
    # SECURITY: Filter every related object by the active institution so a
    # tampered cross-institution reference can never leak foreign labels.
    return (
        ReconstructedBoxMovement.objects.filter(
            organization_id=organization_id,
            box__organization_id=organization_id,
            box__merged_into__isnull=True,
            is_removed=False,
        )
        .filter(
            Q(from_thermal_zone__isnull=True)
            | Q(from_thermal_zone__organization_id=organization_id),
            Q(to_thermal_zone__isnull=True)
            | Q(to_thermal_zone__organization_id=organization_id),
        )
        .select_related("box", "from_thermal_zone", "to_thermal_zone")
        .order_by(*_STORED_ORDER)
    )


def read_reconstructed_movements(
    *, organization_id, box_ids=None, include_relink_status=False
):
    """Return scoped transitions, optionally flagging relinked origins for evidence."""
    scoped_ids = None
    if box_ids is not None:
        scoped_ids = list(box_ids)
        if not scoped_ids:
            return []
    with read_only_snapshot():
        if has_reconstructed_movement_import(organization_id=organization_id):
            rows = _stored_queryset(organization_id=organization_id)
            if scoped_ids is not None:
                rows = rows.filter(box_id__in=scoped_ids)
            transitions = []
            for row in rows:
                transition = _serialize_stored_row(row)
                if (
                    include_relink_status
                    and row.from_thermal_zone_id != row.imported_from_zone_id()
                ):
                    transition["origin_zone_relinked"] = True
                transitions.append(transition)
            return transitions
        return projection.project_historical_transitions(
            organization_id=organization_id,
            box_ids=scoped_ids,
        )


def read_reconstructed_movements_by_box(*, organization_ids, boxes):
    """Return transitions keyed by box id for authorized boxes in fixed queries.

    Each institution switches independently on its own import receipt and never
    mixes stored rows with projected rows.
    """
    allowed_orgs = set(organization_ids)
    box_ids_by_org = defaultdict(list)
    for box in boxes:
        # Both SQL paths enforce merged_into__isnull=True; avoid touching
        # box.merged_into_id in Python when callers use .only(...) on Box.
        if box.organization_id in allowed_orgs:
            box_ids_by_org[box.organization_id].append(box.pk)
    if not box_ids_by_org:
        return {}
    with read_only_snapshot():
        imported = imported_organization_ids(box_ids_by_org)
        transitions_by_box = defaultdict(list)
        if imported:
            imported_box_ids = [
                box_id for org_id in imported for box_id in box_ids_by_org[org_id]
            ]
            rows = (
                ReconstructedBoxMovement.objects.filter(
                    organization_id__in=imported,
                    box_id__in=imported_box_ids,
                    box__organization_id=F("organization_id"),
                    box__merged_into__isnull=True,
                    is_removed=False,
                )
                .filter(
                    Q(from_thermal_zone__isnull=True)
                    | Q(from_thermal_zone__organization_id=F("organization_id")),
                    Q(to_thermal_zone__isnull=True)
                    | Q(to_thermal_zone__organization_id=F("organization_id")),
                )
                .select_related("box", "from_thermal_zone", "to_thermal_zone")
                .order_by(*_STORED_ORDER)
            )
            for row in rows:
                transitions_by_box[row.box_id].append(_serialize_stored_row(row))
        for org_id in sorted(box_ids_by_org):
            if org_id in imported:
                continue
            for transition in projection.project_historical_transitions(
                organization_id=org_id,
                box_ids=box_ids_by_org[org_id],
            ):
                transitions_by_box[transition["box_id"]].append(transition)
        return dict(transitions_by_box)


def read_zone_history_rows(*, zone, direction=None):
    """Return one location's history sides from stored rows or projection."""
    with read_only_snapshot():
        if has_reconstructed_movement_import(organization_id=zone.organization_id):
            rows = _stored_queryset(organization_id=zone.organization_id).filter(
                status=ReconstructedBoxMovement.Status.ESTABLISHED,
                origin_location_id__isnull=True,
            )
            if direction == "departure":
                rows = rows.filter(from_thermal_zone_id=zone.pk)
            elif direction == "arrival":
                rows = rows.filter(to_thermal_zone_id=zone.pk)
            else:
                rows = rows.filter(
                    Q(from_thermal_zone_id=zone.pk) | Q(to_thermal_zone_id=zone.pk)
                )
            return projection.zone_sides_from_transitions(
                [_serialize_stored_row(row) for row in rows],
                zone,
                direction,
            )
        return projection.project_zone_history_rows(zone=zone, direction=direction)
