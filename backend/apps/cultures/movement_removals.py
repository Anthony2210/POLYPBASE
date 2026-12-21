"""Guarded plan and apply services for removing erroneous round-trip movements."""

import hashlib
import json

from django.contrib.auth import get_user_model
from django.db import transaction
from django.db.models import Q
from django.utils import timezone
from django.utils.dateparse import parse_datetime

from apps.accounts.permissions import user_can_write_lab_data
from apps.audit.journal_projection import ensure_journal_projections
from apps.audit.models import AuditLog

from .box_codes import lock_local_id_registry
from .models import (
    MOVEMENT_WEEK_TIME_ZONE,
    Box,
    BoxLocation,
    BoxMovement,
    HistoricalBoxMovement,
)

MAX_MOVEMENTS = 20
MAX_REASON_LENGTH = 500


class MovementRemovalRefused(ValueError):
    """The requested selection cannot be removed without corrupting history."""


def parse_movement_ids(values):
    try:
        parsed = [int(value) for item in values for value in item.split(",") if item]
    except (TypeError, ValueError) as exc:
        raise MovementRemovalRefused("Movement IDs must be positive integers.") from exc
    if any(value <= 0 for value in parsed):
        raise MovementRemovalRefused("Movement IDs must be positive integers.")
    if len(parsed) < 2:
        raise MovementRemovalRefused(
            "At least two movements are required for a round trip."
        )
    if len(parsed) > MAX_MOVEMENTS:
        raise MovementRemovalRefused(
            f"At most {MAX_MOVEMENTS} movements may be selected."
        )
    if len(set(parsed)) != len(parsed):
        raise MovementRemovalRefused("Movement IDs must not be repeated.")
    return parsed


def _get_actor(actor_id):
    try:
        return get_user_model().objects.get(pk=actor_id)
    except get_user_model().DoesNotExist as exc:
        raise MovementRemovalRefused("The requested actor does not exist.") from exc


def _authorize(*, actor, box):
    if (
        not actor.is_active
        or not actor.is_authenticated
        or not user_can_write_lab_data(actor, box.organization)
    ):
        raise MovementRemovalRefused(
            "The actor must be an active user with lab write rights in the box institution."
        )


def _zone_snapshot(zone_id, zones):
    zone = zones.get(zone_id)
    if zone is None:
        return {"id": zone_id, "name": None}
    return {"id": zone.pk, "name": zone.name}


def _movement_snapshot(movement, zones):
    return {
        "id": movement.pk,
        "box_id": movement.box_id,
        "from_thermal_zone": _zone_snapshot(movement.from_thermal_zone_id, zones),
        "to_thermal_zone": _zone_snapshot(movement.to_thermal_zone_id, zones),
        "moved_at": movement.moved_at.isoformat(),
        "user_id": movement.user_id,
        "notes": movement.notes,
        "kind": movement.kind,
        "iso_week_start": movement.iso_week_start.isoformat()
        if movement.iso_week_start
        else None,
        "revision": movement.revision,
        "origin_location_id": movement.origin_location_id,
        "destination_location_id": movement.destination_location_id,
    }


def _period_snapshot(period, zones):
    return {
        "id": period.pk,
        "box_id": period.box_id,
        "thermal_zone": _zone_snapshot(period.thermal_zone_id, zones),
        "starts_at": period.starts_at.isoformat(),
        "ends_at": period.ends_at.isoformat() if period.ends_at else None,
        "end_date_unknown": period.end_date_unknown,
        "notes": period.notes,
    }


def _audit_period_references(metadata):
    if not isinstance(metadata, dict):
        return set()
    result = set()
    for key in ("closed_location_ids", "legacy_closed_location_ids"):
        values = metadata.get(key)
        if isinstance(values, list):
            result.update(value for value in values if type(value) is int)
    for key in ("origin_location_id", "destination_location_id"):
        value = metadata.get(key)
        if type(value) is int:
            result.add(value)
    return result


def _referencing_audits(*, box, movement_ids, period_ids):
    audits = AuditLog.objects.filter(
        organization_id=box.organization_id, object_type="box"
    )
    codes = {box.global_code, box.previous_global_code} - {None, ""}
    matches = []
    for audit in audits.order_by("pk"):
        metadata = audit.metadata if isinstance(audit.metadata, dict) else {}
        box_id = metadata.get("box_id")
        if box_id != box.pk and audit.object_id not in codes:
            continue
        movement_id = metadata.get("movement_id")
        if type(movement_id) is int and movement_id in movement_ids:
            matches.append(audit.pk)
            continue
        if _audit_period_references(metadata) & period_ids:
            matches.append(audit.pk)
    return matches


def _lifecycle_barrier(*, audits, box_id, start, end):
    for audit in audits:
        metadata = audit.metadata if isinstance(audit.metadata, dict) else {}
        if metadata.get("box_id") != box_id or not isinstance(
            metadata.get("transition"), str
        ):
            continue
        raw = metadata.get("changed_at")
        at = parse_datetime(raw) if isinstance(raw, str) else None
        if at is None:
            at = audit.created_at
        if timezone.is_naive(at):
            at = timezone.make_aware(at, timezone.get_current_timezone())
        if start <= at <= end:
            return audit.pk
    return None


def _fingerprint(payload):
    serialized = json.dumps(
        payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False
    )
    return hashlib.sha256(serialized.encode("utf-8")).hexdigest()


def build_movement_removal_plan(*, box_id, movement_ids, reason, actor_id):
    """Validate and snapshot one institution-scoped round-trip selection read-only."""
    movement_ids = parse_movement_ids([str(value) for value in movement_ids])
    if not isinstance(reason, str) or not reason.strip():
        raise MovementRemovalRefused("A non-empty reason is required.")
    if len(reason) > MAX_REASON_LENGTH:
        raise MovementRemovalRefused(
            f"The reason must be at most {MAX_REASON_LENGTH} characters."
        )
    actor = _get_actor(actor_id)
    box = (
        Box.objects.select_related("organization")
        .filter(pk=box_id, merged_into__isnull=True)
        .first()
    )
    if box is None:
        raise MovementRemovalRefused("The box does not exist or is merged.")
    _authorize(actor=actor, box=box)

    all_movements = list(
        BoxMovement.objects.filter(box=box)
        .select_related("from_thermal_zone", "to_thermal_zone")
        .order_by("moved_at", "pk")
    )
    by_id = {movement.pk: movement for movement in all_movements}
    if any(movement_id not in by_id for movement_id in movement_ids):
        raise MovementRemovalRefused(
            "Every movement ID must belong to the requested box."
        )
    selected = [
        movement for movement in all_movements if movement.pk in set(movement_ids)
    ]
    positions = [
        index
        for index, movement in enumerate(all_movements)
        if movement.pk in set(movement_ids)
    ]
    if len(positions) != len(movement_ids) or positions != list(
        range(positions[0], positions[-1] + 1)
    ):
        raise MovementRemovalRefused(
            "The selected movements are not consecutive for this box."
        )

    first, last = selected[0], selected[-1]
    if (
        first.from_thermal_zone_id is None
        or first.from_thermal_zone_id != last.to_thermal_zone_id
    ):
        raise MovementRemovalRefused("The selected movements do not form a round trip.")
    if any(
        m.kind not in (BoxMovement.Kind.ORDINARY, BoxMovement.Kind.UNCLASSIFIED)
        for m in selected
    ):
        raise MovementRemovalRefused(
            "Lifecycle and initial-location movements cannot be removed as an ordinary round trip."
        )

    selected_ids = {movement.pk for movement in selected}
    locations = list(BoxLocation.objects.filter(box=box).order_by("starts_at", "pk"))
    by_location = {period.pk: period for period in locations}
    chain = []
    previous_destination_id = None
    for index, movement in enumerate(selected):
        if (
            movement.origin_location_id is None
            or movement.destination_location_id is None
        ):
            raise MovementRemovalRefused(
                f"Movement {movement.pk} has no complete recorded period links."
            )
        origin = by_location.get(movement.origin_location_id)
        destination = by_location.get(movement.destination_location_id)
        if origin is None or destination is None:
            raise MovementRemovalRefused(
                f"Movement {movement.pk} links a period outside this box."
            )
        if index and movement.origin_location_id != previous_destination_id:
            raise MovementRemovalRefused(
                "The linked period chain is not exact and continuous."
            )
        if (
            origin.thermal_zone_id != movement.from_thermal_zone_id
            or origin.ends_at != movement.moved_at
            or origin.end_date_unknown
            or destination.thermal_zone_id != movement.to_thermal_zone_id
            or destination.starts_at != movement.moved_at
        ):
            raise MovementRemovalRefused(
                f"Movement {movement.pk} does not exactly match its linked periods."
            )
        chain.append((origin, destination))
        previous_destination_id = destination.pk

    origin_period = chain[0][0]
    destination_periods = [pair[1] for pair in chain]
    period_ids = {period.pk for period in [origin_period, *destination_periods]}
    deletable_period_ids = {period.pk for period in destination_periods}
    if len(period_ids) != len(selected) + 1:
        raise MovementRemovalRefused(
            "The linked period chain reuses or duplicates a period unexpectedly."
        )

    historical = HistoricalBoxMovement.objects.filter(
        Q(origin_location_id__in=period_ids) | Q(destination_location_id__in=period_ids)
    ).first()
    if historical is not None:
        raise MovementRemovalRefused(
            "A HistoricalBoxMovement protects a period in this interval."
        )
    outside_link = (
        BoxMovement.objects.filter(
            Q(origin_location_id__in=deletable_period_ids)
            | Q(destination_location_id__in=deletable_period_ids)
        )
        .exclude(pk__in=selected_ids)
        .first()
    )
    if outside_link is not None:
        raise MovementRemovalRefused(
            f"Movement {outside_link.pk} outside the selection references a period that would change."
        )

    for period in locations:
        if period.pk in period_ids:
            continue
        for at, side in ((period.starts_at, "start"), (period.ends_at, "end")):
            if at is not None and first.moved_at < at < last.moved_at:
                raise MovementRemovalRefused(
                    "Another location-period boundary lies inside the interval."
                )
    box_codes = [code for code in (box.global_code, box.previous_global_code) if code]
    audits = list(
        AuditLog.objects.filter(organization_id=box.organization_id, object_type="box")
        .filter(Q(metadata__box_id=box.pk) | Q(object_id__in=box_codes))
        .order_by("pk")
    )
    lifecycle_audit_id = _lifecycle_barrier(
        audits=audits, box_id=box.pk, start=first.moved_at, end=last.moved_at
    )
    if lifecycle_audit_id is not None:
        raise MovementRemovalRefused(
            f"Lifecycle audit {lifecycle_audit_id} lies inside the interval."
        )
    if box.thermal_zone_id != first.from_thermal_zone_id:
        raise MovementRemovalRefused(
            "The box current location is not the round-trip origin zone."
        )
    if destination_periods[-1].ends_at is not None:
        raise MovementRemovalRefused(
            "The final destination period is not the current open period."
        )
    if (
        BoxLocation.objects.filter(box=box, ends_at__isnull=True)
        .exclude(pk=destination_periods[-1].pk)
        .exists()
    ):
        raise MovementRemovalRefused(
            "The box has another open period; its current location is ambiguous."
        )

    zone_map = {
        zone.pk: zone
        for movement in selected
        for zone in (movement.from_thermal_zone, movement.to_thermal_zone)
        if zone is not None
    }
    if any(zone.organization_id != box.organization_id for zone in zone_map.values()):
        raise MovementRemovalRefused(
            "A movement references a zone outside the box institution."
        )
    movement_snapshots = [
        _movement_snapshot(movement, zone_map) for movement in selected
    ]
    before_periods = [
        _period_snapshot(period, zone_map)
        for period in [origin_period, *destination_periods]
    ]
    merged_after = dict(before_periods[0])
    merged_after["ends_at"] = (
        destination_periods[-1].ends_at.isoformat()
        if destination_periods[-1].ends_at
        else None
    )
    merged_after["end_date_unknown"] = destination_periods[-1].end_date_unknown
    after_periods = [merged_after]
    referencing_audit_ids = _referencing_audits(
        box=box, movement_ids=selected_ids, period_ids=period_ids
    )
    payload = {
        "box_id": box.pk,
        "organization_id": box.organization_id,
        "actor_id": actor.pk,
        "reason": reason.strip(),
        "movement_ids": [movement.pk for movement in selected],
        "movements": movement_snapshots,
        "periods_before": before_periods,
        "periods_after": after_periods,
        "referencing_audit_ids": referencing_audit_ids,
        "current_zone_id": box.thermal_zone_id,
    }
    payload["fingerprint"] = _fingerprint(payload)
    return payload


def apply_movement_removal_plan(
    *, box_id, movement_ids, reason, actor_id, expected_fingerprint
):
    """Apply a freshly revalidated plan atomically and project its new audit rows."""
    movement_ids = parse_movement_ids([str(value) for value in movement_ids])
    with transaction.atomic():
        lock_local_id_registry()
        box = (
            Box.objects.select_for_update(of=("self",))
            .select_related("organization")
            .filter(pk=box_id, merged_into__isnull=True)
            .first()
        )
        if box is None:
            raise MovementRemovalRefused("The box does not exist or is merged.")
        actor = _get_actor(actor_id)
        _authorize(actor=actor, box=box)

        locked_movements = list(
            BoxMovement.objects.select_for_update(of=("self",))
            .filter(box=box)
            .order_by("moved_at", "pk")
        )
        locked_periods = list(
            BoxLocation.objects.select_for_update(of=("self",))
            .filter(box=box)
            .order_by("pk")
        )
        current = build_movement_removal_plan(
            box_id=box.pk,
            movement_ids=movement_ids,
            reason=reason,
            actor_id=actor.pk,
        )
        if current["fingerprint"] != expected_fingerprint:
            raise MovementRemovalRefused(
                "The plan fingerprint is wrong or stale. Run the read-only plan again."
            )
        locked_by_id = {movement.pk: movement for movement in locked_movements}
        selected = [
            locked_by_id[movement_id] for movement_id in current["movement_ids"]
        ]
        locations_by_id = {period.pk: period for period in locked_periods}
        origin_period = locations_by_id[selected[0].origin_location_id]
        destination_periods = [
            locations_by_id[movement.destination_location_id] for movement in selected
        ]
        movement_ids_to_remove = [movement.pk for movement in selected]
        movement_snapshots_by_id = {
            snapshot["id"]: snapshot for snapshot in current["movements"]
        }
        removed_period_ids = [period.pk for period in destination_periods]
        period_changes = []
        for before in current["periods_before"]:
            if before["id"] == origin_period.pk:
                after = dict(current["periods_after"][0])
                period_changes.append(
                    {
                        "period_id": origin_period.pk,
                        "operation": "extended",
                        "before": before,
                        "after": after,
                    }
                )
            else:
                period_changes.append(
                    {
                        "period_id": before["id"],
                        "operation": "deleted",
                        "before": before,
                        "after": None,
                    }
                )

        for movement in selected:
            movement.delete()
        final_period = destination_periods[-1]
        origin_period.ends_at = final_period.ends_at
        origin_period.end_date_unknown = final_period.end_date_unknown
        origin_period.save(update_fields=["ends_at", "end_date_unknown"])
        BoxLocation.objects.filter(pk__in=removed_period_ids).delete()

        zone_map = {
            zone.pk: zone
            for movement in selected
            for zone in (movement.from_thermal_zone, movement.to_thermal_zone)
            if zone is not None
        }
        audit_rows = []
        for movement, movement_id in zip(selected, movement_ids_to_remove):
            movement_snapshot = movement_snapshots_by_id[movement_id]
            origin_zone = zone_map[movement.from_thermal_zone_id]
            destination_zone = zone_map[movement.to_thermal_zone_id]
            moved_date = (
                movement.moved_at.astimezone(MOVEMENT_WEEK_TIME_ZONE).date().isoformat()
            )
            audit_rows.append(
                AuditLog.objects.create(
                    organization=box.organization,
                    user=actor,
                    action=AuditLog.Action.DELETION,
                    object_type="box",
                    object_id=box.global_code,
                    description=f"Box movement removed: {box.global_code}",
                    metadata={
                        "event": "box_movement_removed",
                        "box_id": box.pk,
                        "movement_id": movement_id,
                        "movement_kind": movement_snapshot["kind"],
                        "removed_period_ids": removed_period_ids,
                        "movement_snapshot": movement_snapshot,
                        "period_changes": period_changes,
                        "reason": reason.strip(),
                        "plan_fingerprint": expected_fingerprint,
                        "valeurs": {
                            "ancienne_zone": origin_zone.name,
                            "nouvelle_zone": destination_zone.name,
                            "date_deplacement": moved_date,
                            "note": reason.strip(),
                        },
                    },
                )
            )
        projected = ensure_journal_projections(
            organization_id=box.organization_id,
            actor=actor,
            audit_ids=[audit.pk for audit in audit_rows],
        )
        if projected != len(audit_rows):
            raise MovementRemovalRefused(
                "The audit journal projection could not be refreshed for every removal."
            )
        return {
            "box_id": box.pk,
            "movement_ids": movement_ids_to_remove,
            "removed_period_ids": removed_period_ids,
            "audit_ids": [audit.pk for audit in audit_rows],
            "projected_count": projected,
            "plan_fingerprint": expected_fingerprint,
        }
