"""Admin preview and apply for removing one wrong movement of a box.

The selected movement goes from location X to Y: its origin period (X) is kept
and absorbs its destination period (Y), so the box stays in X until the next
recorded boundary. If the next movement would then go from X to X, it is
removed together with the selection: the server decides this and the preview
says so. A surviving next departure keeps its date, destination, author and
note; only its origin location, period links and revision change. Removing the
last movement returns the current location to X. A destination period closed by
the box's audited deactivation passes that exact endpoint to X.

Only ordinary movements and movements of unproven origin can be removed. Every
period link is proven exactly (``prove_movement_period_links``); none is
guessed. Measurements and existing audits are never rewritten: each removed
movement gets its own ``box_movement_removed`` receipt, and readers hide only
what those receipts name.

The caller supplies the active institution. The box is looked up in it, the
actor must administer it (rechecked under the lock), and the lock order is the
one every movement writer uses: Local ID registry, Box, its movements, then its
periods. The preview writes nothing; apply rebuilds the plan under the locks
and refuses a changed history.
"""

from datetime import date

from django.db import transaction
from django.db.models import Q

from apps.accounts.permissions import user_can_administer_organization
from apps.audit.box_lookup import box_audits
from apps.audit.models import AuditLog

from .box_codes import lock_local_id_registry
from .inactive_status_evidence import movement_fact
from .inactive_status_receipts import effective_status_audits
from .inactive_status_repairs import _event_fact
from .models import (
    MOVEMENT_WEEK_TIME_ZONE as PARIS,
    Box,
    BoxLocation,
    BoxMovement,
    HistoricalBoxMovement,
)
from .movement_corrections import (
    BoxMovementConflict,
    BoxMovementForbidden,
    BoxMovementInvalid,
    BoxMovementNotFound,
    _scoped_box,
    _zone_ref,
)
from .movement_history_locks import lock_movement_history
from .movement_insertions import _deactivation_proof, _departure, lifecycle_audits
from .movement_period_proof import prove_movement_period_links
from .movement_removal_history import (
    MAX_MOVEMENT_REMOVAL_REASON_LENGTH,
    REMOVAL_EVENT,
    audit_references_removed_history,
    without_intentionally_removed_references,
)
from .movement_removals import (
    _fingerprint,
    _movement_snapshot,
    _period_snapshot,
    write_removal_audits,
)
from .transferred_boxes import refuse_transferred_box

REMOVABLE_KINDS = (BoxMovement.Kind.ORDINARY, BoxMovement.Kind.UNCLASSIFIED)
PLAN_VERSION = 1


class BoxMovementRemovalForbidden(BoxMovementForbidden):
    error_code = "movement_removal_forbidden"


def _authorize(user, box):
    if not (
        user
        and user.is_authenticated
        and user.is_active
        and user_can_administer_organization(user, box.organization)
    ):
        raise BoxMovementRemovalForbidden(
            "Only an institution admin can remove a movement."
        )


def clean_reason(reason):
    """The optional reason, stripped; ``None`` is an empty reason."""
    if reason is None:
        return ""
    if not isinstance(reason, str) or len(reason) > MAX_MOVEMENT_REMOVAL_REASON_LENGTH:
        raise BoxMovementInvalid(
            {
                "reason": [
                    "The reason must be text of at most "
                    f"{MAX_MOVEMENT_REMOVAL_REASON_LENGTH} characters."
                ]
            },
            error_code="movement_removal_invalid",
        )
    return reason.strip()


def _conflict(code, detail, **facts):
    return BoxMovementConflict(detail, error_code=code, **facts)


def _unproven(movement):
    return _conflict(
        "movement_period_unproven",
        "The location period or its boundary cannot be established.",
        blocking_movement=movement_fact(movement),
    )


def _require_removable(movement, *, returning):
    if movement.kind in REMOVABLE_KINDS:
        return
    raise _conflict(
        "movement_removal_pair_kind" if returning else "movement_removal_kind",
        "The next movement would return to the same location but cannot be removed."
        if returning
        else "Only an ordinary movement or a movement of unproven origin can be removed.",
        blocking_movement=movement_fact(movement),
    )


def _prove(movement, by_period, *, origin=None):
    proof = prove_movement_period_links(movement, by_period)
    if proof is None or (origin is not None and proof[0].pk != origin.pk):
        raise _unproven(movement)
    return proof


def _historical_fact(row):
    try:
        week_start = date.fromisocalendar(row.iso_year, row.iso_week, 1).isoformat()
    except ValueError:
        week_start = None
    return {
        "id": row.pk,
        "iso_year": row.iso_year,
        "iso_week": row.iso_week,
        "week_start": week_start,
    }


def _walk(movements, by_period, selected):
    """Prove the removed movements, the kept period and what closes it."""
    instants = [movement.moved_at for movement in movements]

    def alone(movement):
        # Two movements at one instant leave their order unproven.
        if instants.count(movement.moved_at) != 1:
            raise _unproven(movement)
        return movement

    _require_removable(alone(selected), returning=False)
    retained, absorbed = _prove(selected, by_period)
    later = iter([m for m in movements if m.moved_at > selected.moved_at])
    removed, absorbed_periods = [selected], [absorbed]
    closer = closer_destination = None
    following = next(later, None)
    if following is not None and following.moved_at == absorbed.ends_at:
        _, destination = _prove(alone(following), by_period, origin=absorbed)
        if following.to_thermal_zone_id == retained.thermal_zone_id:
            # INVARIANT: never leave a movement from a location to itself.
            _require_removable(following, returning=True)
            removed.append(following)
            absorbed_periods.append(destination)
            following = next(later, None)
            if following is not None and following.moved_at == destination.ends_at:
                _, closer_destination = _prove(
                    alone(following), by_period, origin=destination
                )
                closer = following
        else:
            closer, closer_destination = following, destination
    return retained, removed, absorbed_periods, closer, closer_destination


def _check_span(box, movements, periods, retained, removed, absorbed, closer):
    end_period = absorbed[-1]
    end = end_period.ends_at
    kept_ids = {retained.pk, *(p.pk for p in absorbed)}
    removed_set = set(removed)
    if any(
        period.pk not in kept_ids
        and (end is None or period.starts_at < end)
        and (period.ends_at is None or period.ends_at > retained.starts_at)
        for period in periods
    ):
        raise _unproven(removed[0])
    for movement in movements:
        if movement in removed_set or movement == closer:
            continue
        inside = movement.moved_at > retained.starts_at and (
            end is None or movement.moved_at < end
        )
        linked = (
            movement.origin_location_id in kept_ids
            or movement.destination_location_id in kept_ids - {retained.pk}
            or (
                movement.destination_location_id == retained.pk
                and (
                    movement.moved_at != retained.starts_at
                    or movement.to_thermal_zone_id != retained.thermal_zone_id
                )
            )
        )
        if inside or linked:
            raise _unproven(movement)
    if end is None:
        later = [m for m in movements if m.moved_at > removed[-1].moved_at]
        if (
            later
            or end_period.end_date_unknown
            or box.status != Box.Status.ACTIVE
            or box.thermal_zone_id != end_period.thermal_zone_id
        ):
            raise _unproven(removed[-1])


def _lifecycle_end(box, movements, removed, end_period, closer):
    """Return the deactivation audit that keeps the end, refusing other events."""
    audits, transitions = lifecycle_audits(box)
    end = end_period.ends_at
    start = removed[0].moved_at
    barriers = [
        event
        for event in transitions
        if event[0] >= start and (end is None or event[0] <= end)
    ]
    if end is None or closer is not None:
        if barriers:
            raise _lifecycle_barrier(barriers[0][1])
        return None
    later = [m for m in movements if m.moved_at > end]
    deactivation_id = None
    if not later:
        deactivation_id = _deactivation_proof(box, end_period, barriers, audits)
    if deactivation_id is None:
        if barriers:
            raise _lifecycle_barrier(barriers[0][1])
        if later:
            raise _lifecycle_barrier_movement(later[0])
        raise _unproven(removed[-1])
    return deactivation_id


def _lifecycle_barrier(audit):
    return _conflict(
        "movement_lifecycle_barrier",
        "The removal would cross a box lifecycle event.",
        blocking_event=_event_fact(audit),
    )


def _lifecycle_barrier_movement(movement):
    return _conflict(
        "movement_lifecycle_barrier",
        "The removal would cross a box lifecycle event.",
        blocking_movement=movement_fact(movement),
    )


def _kept_references(box, removed, absorbed, closer, deactivation_id):
    """Exact audit IDs that name a merged period but stay true after removal.

    Only audits the readers still show are classified: those of a movement
    removed earlier are already hidden by that removal's receipt.
    """
    codes = [code for code in (box.global_code, box.previous_global_code) if code]
    effective = effective_status_audits(
        [
            row
            for row in box_audits(
                organization_id=box.organization_id, box_ids=[box.pk], codes=codes
            ).order_by("pk")
            if isinstance(row.metadata, dict)
        ],
        box_ids={box.pk},
        keep_receipts=True,
    )
    audits = without_intentionally_removed_references(effective)
    removed_ids = {movement.pk for movement in removed}
    period_ids = {period.pk for period in absorbed}
    kept = set() if deactivation_id is None else {deactivation_id}
    for audit in audits:
        metadata = audit.metadata
        if not audit_references_removed_history(audit, removed_ids, period_ids):
            continue
        movement_id = metadata.get("movement_id")
        if type(movement_id) is int and movement_id in removed_ids:
            continue  # Hidden with the removed movement.
        if closer is not None and movement_id == closer.pk:
            kept.add(audit.pk)
        elif audit.pk != deactivation_id:
            facts = (
                {"blocking_event": _event_fact(audit)}
                if isinstance(metadata.get("transition"), str)
                else {}
            )
            raise _conflict(
                "movement_removal_reference_unproven",
                "Another recorded event refers to a location period that would change.",
                **facts,
            )
    return sorted(kept)


def _plan(*, box, actor, movements, periods, movement_id):
    by_period = {period.pk: period for period in periods}
    selected = next((row for row in movements if row.pk == movement_id), None)
    if selected is None:
        raise BoxMovementNotFound("BoxMovement")
    retained, removed, absorbed, closer, closer_destination = _walk(
        movements, by_period, selected
    )
    _check_span(box, movements, periods, retained, removed, absorbed, closer)
    end_period = absorbed[-1]
    deactivation_id = _lifecycle_end(box, movements, removed, end_period, closer)
    touched = [retained, *absorbed]
    historical = (
        HistoricalBoxMovement.objects.filter(
            Q(origin_location_id__in=[p.pk for p in touched])
            | Q(destination_location_id__in=[p.pk for p in touched])
        )
        .order_by("pk")
        .first()
    )
    if historical is not None:
        raise _conflict(
            "movement_historical_evidence",
            "The removal would alter reconstructed movement evidence.",
            blocking_historical_movement=_historical_fact(historical),
        )
    zones = [period.thermal_zone for period in touched]
    if closer is not None:
        zones.append(closer.to_thermal_zone)
    # SECURITY: a stay elsewhere is refused without naming that location.
    if any(zone.organization_id != box.organization_id for zone in zones):
        raise _conflict(
            "movement_removal_location_hidden",
            "A location of this history belongs to another institution.",
        )
    location_changes = end_period.ends_at is None and (
        box.thermal_zone_id != retained.thermal_zone_id
    )
    if location_changes and not retained.thermal_zone.is_active:
        raise _conflict(
            "movement_destination_inactive",
            "The current destination must be active.",
            location=_zone_ref(retained.thermal_zone, box.organization_id),
        )
    kept_ids = _kept_references(box, removed, absorbed, closer, deactivation_id)

    zone_map = {zone.pk: zone for zone in zones}
    for movement in removed:
        zone_map[movement.from_thermal_zone_id] = movement.from_thermal_zone
        zone_map[movement.to_thermal_zone_id] = movement.to_thermal_zone
    retained_after = _period_snapshot(retained, zone_map)
    retained_after["ends_at"] = (
        end_period.ends_at.isoformat() if end_period.ends_at else None
    )
    retained_after["end_date_unknown"] = end_period.end_date_unknown
    period_changes = [
        {
            "period_id": retained.pk,
            "operation": "extended",
            "before": _period_snapshot(retained, zone_map),
            "after": retained_after,
        },
        *(
            {
                "period_id": period.pk,
                "operation": "deleted",
                "before": _period_snapshot(period, zone_map),
                "after": None,
            }
            for period in absorbed
        ),
    ]
    departure = None
    if closer is not None:
        before = _departure(closer)
        departure = {
            "movement_id": closer.pk,
            "before": before,
            "proven_periods_before": {
                "origin_location_id": end_period.pk,
                "destination_location_id": closer_destination.pk,
            },
            "after": {
                "from_thermal_zone_id": retained.thermal_zone_id,
                "origin_location_id": retained.pk,
                "destination_location_id": closer_destination.pk,
                "revision": closer.revision + 1,
            },
        }
    current_change = (
        {
            "before": _zone_ref(box.thermal_zone, box.organization_id),
            "after": _zone_ref(retained.thermal_zone, box.organization_id),
        }
        if location_changes
        else None
    )
    payload = {
        "version": PLAN_VERSION,
        "box_id": box.pk,
        "organization_id": box.organization_id,
        "actor_id": actor.pk,
        "requested_movement_id": selected.pk,
        "movement_history_revision": box.movement_history_revision,
        "status": box.status,
        "current_zone_id": box.thermal_zone_id,
        "movements": [_movement_snapshot(m, zone_map) for m in removed],
        "retained_location_id": retained.pk,
        "period_changes": period_changes,
        "next_departure_change": departure,
        "deactivation_audit_id": deactivation_id,
        "kept_reference_audit_ids": kept_ids,
        "current_thermal_zone_change": current_change,
    }
    payload["fingerprint"] = _fingerprint(payload)
    context = {
        "removed": removed,
        "retained": retained,
        "absorbed": absorbed,
        "closer": closer,
        "closer_destination": closer_destination,
    }
    return payload, context


def _location(zone_id, zones, organization_id):
    zone = zones.get(zone_id)
    return _zone_ref(zone, organization_id) if zone is not None else None


def explain_removal(box, plan, context):
    """The preview contract: what is removed, changed and kept, with dates."""
    zones = {}
    for movement in context["removed"]:
        zones[movement.from_thermal_zone_id] = movement.from_thermal_zone
        zones[movement.to_thermal_zone_id] = movement.to_thermal_zone
    for period in (context["retained"], *context["absorbed"]):
        zones[period.thermal_zone_id] = period.thermal_zone
    closer = context["closer"]
    if closer is not None:
        zones[closer.to_thermal_zone_id] = closer.to_thermal_zone
        zones[closer.from_thermal_zone_id] = closer.from_thermal_zone
    org = box.organization_id

    def movement(row, role):
        return {
            "id": row.pk,
            "role": role,
            "kind": row.kind,
            "moved_at": row.moved_at.isoformat(),
            "date": row.moved_at.astimezone(PARIS).date().isoformat(),
            "from_location": _location(row.from_thermal_zone_id, zones, org),
            "to_location": _location(row.to_thermal_zone_id, zones, org),
            "note": row.notes,
        }

    def period(snapshot):
        if snapshot is None:
            return None
        return {
            "id": snapshot["id"],
            "location": _location(snapshot["thermal_zone"]["id"], zones, org),
            "starts_at": snapshot["starts_at"],
            "ends_at": snapshot["ends_at"],
            "end_date_unknown": snapshot["end_date_unknown"],
        }

    removed = context["removed"]
    next_movement = None
    if closer is not None:
        next_movement = {
            **movement(closer, "next_departure"),
            "effect": "origin_changed"
            if plan["next_departure_change"]["before"]["from_thermal_zone_id"]
            != plan["next_departure_change"]["after"]["from_thermal_zone_id"]
            else "relinked",
            "from_location": {
                "before": _location(closer.from_thermal_zone_id, zones, org),
                "after": _location(context["retained"].thermal_zone_id, zones, org),
            },
        }
    deactivation = None
    if plan["deactivation_audit_id"] is not None:
        audit = AuditLog.objects.get(
            organization_id=org, pk=plan["deactivation_audit_id"]
        )
        deactivation = _event_fact(audit)
    change = plan["current_thermal_zone_change"]
    current = _zone_ref(box.thermal_zone, org)
    return {
        "box_id": box.pk,
        "movement_id": plan["requested_movement_id"],
        "fingerprint": plan["fingerprint"],
        "removed_movements": [
            movement(row, "selected" if index == 0 else "return_to_same_location")
            for index, row in enumerate(removed)
        ],
        "removed_together": len(removed) > 1,
        "next_movement": next_movement,
        "current_location": {
            "before": current,
            "after": change["after"] if change else current,
            "changed": change is not None,
        },
        "periods": [
            {
                "effect": "changed" if row["operation"] == "extended" else "removed",
                "before": period(row["before"]),
                "after": period(row["after"]),
            }
            for row in plan["period_changes"]
        ],
        "deactivation_kept": deactivation,
    }


def _load(*, organization_id, box_id, actor, for_update):
    box = _scoped_box(
        box_id=box_id, organization_ids=(organization_id,), for_update=for_update
    )
    _authorize(actor, box)
    return box


def plan_admin_movement_removal(*, organization_id, box_id, movement_id, actor):
    """Read-only preview for an Admin of the active institution; writes nothing."""
    box = _load(
        organization_id=organization_id, box_id=box_id, actor=actor, for_update=False
    )
    refuse_transferred_box(box)
    movements = list(
        BoxMovement.objects.filter(box=box)
        .select_related("from_thermal_zone", "to_thermal_zone")
        .order_by("moved_at", "pk")
    )
    periods = list(
        BoxLocation.objects.filter(box=box)
        .select_related("thermal_zone")
        .order_by("pk")
    )
    plan, context = _plan(
        box=box,
        actor=actor,
        movements=movements,
        periods=periods,
        movement_id=movement_id,
    )
    return explain_removal(box, plan, context)


def _receipts(box, actor, movement_id, fingerprint):
    return list(
        AuditLog.objects.filter(
            organization_id=box.organization_id,
            user=actor,
            object_type="box",
            action=AuditLog.Action.DELETION,
            metadata__event=REMOVAL_EVENT,
            metadata__box_id=box.pk,
            metadata__requested_movement_id=movement_id,
            metadata__plan_fingerprint=fingerprint,
        ).order_by("pk")
    )


def _result(receipts, *, replayed, current_location_changed):
    return {
        "movement_ids": [row.metadata["movement_id"] for row in receipts],
        "audit_ids": [row.pk for row in receipts],
        "fingerprint": receipts[0].metadata["plan_fingerprint"],
        "current_location_changed": current_location_changed,
        "replayed": replayed,
    }


def _stale():
    return _conflict(
        "movement_removal_stale",
        "The movement history changed since the preview. Preview it again.",
    )


@transaction.atomic
def apply_admin_movement_removal(
    *, organization_id, box_id, movement_id, actor, expected_fingerprint, reason=""
):
    """Revalidate under the movement locks, remove, relink and write the receipts.

    The same actor repeating an applied request gets the original receipts
    with ``replayed: True`` and nothing is written again.
    """
    lock_local_id_registry()
    box = _load(
        organization_id=organization_id, box_id=box_id, actor=actor, for_update=True
    )
    reason = clean_reason(reason)
    refuse_transferred_box(box)
    movements, periods = lock_movement_history(box)
    applied = _receipts(box, actor, movement_id, expected_fingerprint)
    if applied:
        changed = any(
            row.metadata.get("current_thermal_zone_change") for row in applied
        )
        return _result(applied, replayed=True, current_location_changed=changed)
    if not any(row.pk == movement_id for row in movements):
        removed_before = AuditLog.objects.filter(
            organization_id=box.organization_id,
            metadata__event=REMOVAL_EVENT,
            metadata__box_id=box.pk,
            metadata__movement_id=movement_id,
        ).exists()
        if removed_before:
            raise _stale()
        raise BoxMovementNotFound("BoxMovement")
    plan, context = _plan(
        box=box,
        actor=actor,
        movements=movements,
        periods=periods,
        movement_id=movement_id,
    )
    if plan["fingerprint"] != expected_fingerprint:
        raise _stale()

    removed = context["removed"]
    retained = context["retained"]
    absorbed = context["absorbed"]
    closer = context["closer"]
    end_period = absorbed[-1]
    # Release the removed movements' one-to-one links before relinking.
    for movement in removed:
        BoxMovement.objects.filter(pk=movement.pk).delete()
    if closer is not None:
        closer.from_thermal_zone = retained.thermal_zone
        closer.origin_location = retained
        closer.destination_location = context["closer_destination"]
        closer.revision += 1
        closer.save(
            update_fields=[
                "from_thermal_zone",
                "origin_location",
                "destination_location",
                "revision",
            ]
        )
    ends_at, end_date_unknown = end_period.ends_at, end_period.end_date_unknown
    BoxLocation.objects.filter(pk__in=[period.pk for period in absorbed]).delete()
    retained.ends_at = ends_at
    retained.end_date_unknown = end_date_unknown
    retained.save(update_fields=["ends_at", "end_date_unknown"])
    if plan["current_thermal_zone_change"] is not None:
        box.thermal_zone = retained.thermal_zone
        box.save(update_fields=["thermal_zone"])

    removed_ids = [movement.pk for movement in removed]
    operation = {
        "requested_movement_id": movement_id,
        "removed_movement_ids": removed_ids,
        "retained_location_id": retained.pk,
        "kept_reference_audit_ids": plan["kept_reference_audit_ids"],
    }
    # Facts of the whole operation sit on the last receipt only, so readers
    # replay the departure change and the kept deactivation end exactly once.
    final = {
        "retained_period": plan["period_changes"][0]["after"],
        "next_departure_change": plan["next_departure_change"],
        "deactivation_audit_id": plan["deactivation_audit_id"],
        "current_thermal_zone_change": plan["current_thermal_zone_change"],
    }
    receipts = write_removal_audits(
        box=box,
        actor=actor,
        movements=removed,
        snapshots=plan["movements"],
        removed_period_ids=[period.pk for period in absorbed],
        period_changes=plan["period_changes"],
        reason=reason,
        fingerprint=expected_fingerprint,
        extra_metadata=[
            {**operation, **(final if index == len(removed) - 1 else {})}
            for index in range(len(removed))
        ],
    )
    return _result(
        receipts,
        replayed=False,
        current_location_changed=plan["current_thermal_zone_change"] is not None,
    )
