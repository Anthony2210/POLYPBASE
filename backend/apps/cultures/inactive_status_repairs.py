"""Preview and apply institution-scoped repairs of proven inactive history."""

import hashlib
import json
from datetime import UTC, date, datetime, time, timedelta

from django.contrib.auth import get_user_model
from django.db import transaction
from django.db.models import F, Q
from django.utils import timezone
from django.utils.dateparse import parse_datetime

from apps.accounts.permissions import user_can_administer_organization
from apps.audit.box_lookup import box_audits
from apps.audit.models import AuditLog
from apps.audit.writer import prepare_audit_action

from .box_codes import lock_local_id_registry
from .box_history import _service_recorded_movement_ids
from .inactive_status_evidence import (
    InactiveStatusRepairRefused as InactiveStatusRepairRefused,
)
from .inactive_status_evidence import (
    _proof,
    _record_conflicts,
    _require,
    movement_fact,
    prove_following_exit,
)
from .inactive_status_receipts import EVENT, effective_status_audits
from .models import (
    MOVEMENT_WEEK_TIME_ZONE as PARIS,
    Box,
    BoxLocation,
    BoxMovement,
    ThermalZone,
)
from .movement_history_locks import lock_movement_history
from .movement_insertions import occupied_week_movement

from .services import _status_values
from .transferred_boxes import refuse_transferred_box


def _instant(value):
    try:
        instant = parse_datetime(value) if isinstance(value, str) else None
    except ValueError:
        return None
    return instant if instant and timezone.is_aware(instant) else None


def _event_fact(audit):
    """A lifecycle audit as the API names it: ID, transition and Paris date."""
    at = _instant(audit.metadata.get("changed_at")) or audit.created_at
    return {
        "audit_id": audit.pk,
        "transition": audit.metadata.get("transition"),
        "date": at.astimezone(PARIS).date().isoformat(),
    }


def _period(row):
    return {
        "id": row.pk,
        "thermal_zone_id": row.thermal_zone_id,
        "starts_at": row.starts_at.isoformat(),
        "ends_at": row.ends_at.isoformat() if row.ends_at else None,
        "end_date_unknown": row.end_date_unknown,
        "notes": row.notes,
    }


def _movement(row):
    return {
        "movement_id": row.pk,
        "movement_kind": row.kind,
        "moved_at": row.moved_at.isoformat(),
        "from_thermal_zone_id": row.from_thermal_zone_id,
        "to_thermal_zone_id": row.to_thermal_zone_id,
        "origin_location_id": row.origin_location_id,
        "destination_location_id": row.destination_location_id,
        "iso_week_start": row.iso_week_start.isoformat()
        if row.iso_week_start
        else None,
        "note": row.notes,
        "author_id": row.user_id,
        "revision": row.revision,
    }


def _audit_change(row, after=None):
    return {"id": row.pk, "before": row.metadata, "after": after}


def _period_change(row, *, ends_at):
    before = _period(row)
    return {"before": before, "after": {**before, "ends_at": ends_at}}


def _active(zone_id):
    return {
        "status": Box.Status.ACTIVE,
        "thermal_zone_id": zone_id,
        "stop_reason": "",
        "stop_reason_missing_from_history": False,
        "deactivated_on": None,
    }


def _paired_changes(box, stop, resume, start, prior, periods, movements, audits):
    resume_id = resume.metadata.get("movement_id")
    movement = next((row for row in movements if row.pk == resume_id), None)
    _proof(movement is not None and type(resume_id) is int)
    following = periods.get(movement.destination_location_id)
    end = movement.moved_at
    _proof(
        movement.kind == BoxMovement.Kind.REACTIVATION
        and movement.origin_location_id is None
        and movement.from_thermal_zone_id is None
        and movement.revision == 0
        and movement.user_id == resume.user_id
        and following is not None
        and following.starts_at == end
        and not following.end_date_unknown
        and movement.to_thermal_zone_id == following.thermal_zone_id
        and resume.metadata.get("legacy_closed_location_ids") == []
        and resume.metadata.get("before") == stop.metadata.get("after")
        and resume.metadata.get("after") == _active(following.thermal_zone_id)
        and start <= stop.created_at < end <= resume.created_at
    )
    references = [
        row for row in audits if row.metadata.get("movement_id") == movement.pk
    ]
    originals = [row for row in references if row.pk != resume.pk]
    _proof(len(references) == 2 and len(originals) == 1)
    zones = {row.thermal_zone_id: True for row in periods.values()}
    _proof(
        movement.pk
        in _service_recorded_movement_ids(
            box=box,
            audits=references,
            by_movement={movement.pk: movement},
            zones=zones,
            codes={box.global_code, box.previous_global_code} - {""},
        )
    )
    _proof(
        not any(
            row not in (prior, following)
            and row.starts_at <= end
            and (row.ends_at is None or row.ends_at > start)
            for row in periods.values()
        )
    )
    _record_conflicts(
        box,
        movements,
        {prior.pk, following.pk},
        start,
        end,
        ignore=movement,
        check_records=True,
    )
    before = _movement(movement)
    original = originals[0]
    changes = [_audit_change(stop), _audit_change(resume)]
    same_zone = prior.thermal_zone_id == following.thermal_zone_id
    closure_claims = [
        row
        for row in audits
        if row.metadata.get("box_id") == box.pk
        and isinstance(row.metadata.get("closed_location_ids"), list)
        and following.pk in row.metadata["closed_location_ids"]
    ]
    _proof(
        all(
            row.action == AuditLog.Action.UPDATE
            and row.metadata.get("transition") == "active->inactive"
            and row.metadata["closed_location_ids"] == [following.pk]
            and _instant(row.metadata.get("changed_at")) == following.ends_at
            for row in closure_claims
        )
    )
    next_movement, destination = prove_following_exit(
        following, movements, periods, closure_claims
    )
    other_links = BoxMovement.objects.filter(
        Q(origin_location_id__in=(prior.pk, following.pk))
        | Q(destination_location=following)
    ).exclude(pk__in=[row.pk for row in (movement, next_movement) if row is not None])
    _proof(not other_links.exists())
    departure = None
    if next_movement is not None:
        next_before = _movement(next_movement)
        origin_id = prior.pk if same_zone else following.pk
        next_after = dict(next_before)
        if next_movement.origin_location_id != origin_id:
            next_after.update(
                origin_location_id=origin_id, revision=next_movement.revision + 1
            )
        departure = {
            "movement_id": next_movement.pk,
            "before": next_before,
            "after": next_after,
            "proven_periods_before": {
                "origin_location_id": following.pk,
                "destination_location_id": destination.pk,
            },
        }
    if same_zone:
        changes.extend(
            _audit_change(row, {**row.metadata, "closed_location_ids": [prior.pk]})
            for row in closure_claims
        )
        period_changes = [
            _period_change(prior, ends_at=_period(following)["ends_at"]),
            {"before": _period(following), "after": None},
        ]
        changes.append(_audit_change(original))
        return changes, period_changes, {"before": before, "after": None}, departure

    conflict = occupied_week_movement(movements, end, ignore=movement)
    week = BoxMovement.week_start_for(end)
    _require(
        conflict is None,
        "box_movement_week_conflict",
        "The reactivation week already contains a movement.",
        movement_id=conflict.pk if conflict else None,
        # Same fields as the other box_movement_week_conflict responses.
        conflicting_movement_id=conflict.pk if conflict else None,
        iso_week_start=week.isoformat(),
        iso_year=week.isocalendar().year,
        iso_week=week.isocalendar().week,
        blocking_movement=movement_fact(conflict) if conflict else None,
    )
    after = {
        **before,
        "movement_kind": BoxMovement.Kind.ORDINARY,
        "origin_location_id": prior.pk,
        "from_thermal_zone_id": prior.thermal_zone_id,
        "iso_week_start": BoxMovement.week_start_for(end).isoformat(),
        "revision": 1,
    }
    changes.append(
        _audit_change(original, {**original.metadata, **after, "box_id": box.pk})
    )
    return (
        changes,
        [_period_change(prior, ends_at=end.isoformat())],
        {"before": before, "after": after},
        departure,
    )


def _plan(box, actor, movements, periods, *, stop_audit_id, operation, end_on, zone_id):
    periods = {row.pk: row for row in periods}
    raw_audits = [
        row
        for row in box_audits(
            organization_id=box.organization_id,
            box_ids=[box.pk],
            codes=[
                code for code in (box.global_code, box.previous_global_code) if code
            ],
        ).order_by("created_at", "pk")
        if isinstance(row.metadata, dict)
    ]
    audits = effective_status_audits(raw_audits, box_ids={box.pk})
    lifecycle = [
        row
        for row in audits
        if row.metadata.get("box_id") == box.pk and "transition" in row.metadata
    ]
    stop = next((row for row in lifecycle if row.pk == stop_audit_id), None)
    _require(
        stop is not None
        and not any(
            row.metadata.get("event") == EVENT
            and row.metadata.get("stop_audit_id") == stop_audit_id
            for row in raw_audits
            if row.metadata.get("box_id") == box.pk
        ),
        "inactive_repair_stale",
        "The selected inactive event no longer has unrepaired evidence.",
    )
    index = lifecycle.index(stop)
    following = lifecycle[index + 1 :]
    expected_transition = (
        "pending_review->inactive"
        if operation == "qualify_active"
        else "active->inactive"
    )
    _proof(
        stop.metadata["transition"] == expected_transition
        and stop.action == AuditLog.Action.UPDATE
    )
    _require(
        not following or operation == "cancel_pair",
        "inactive_repair_pair_required",
        "A deactivation followed by reactivation must be repaired as a pair.",
        blocking_event=_event_fact(following[0]) if following else None,
    )
    _proof(
        all(
            row.thermal_zone.organization_id == box.organization_id
            for row in periods.values()
        )
    )
    before = _status_values(box)
    state = before
    movement_change = next_departure_change = None
    changes = [_audit_change(stop)]
    if operation == "qualify_active":
        _proof(
            before == stop.metadata.get("after") and box.status == Box.Status.INACTIVE
        )
        zone = ThermalZone.objects.filter(
            pk=zone_id, organization_id=box.organization_id, is_active=True
        ).first()
        _require(
            zone is not None,
            "inactive_repair_zone_invalid",
            "Choose an active location in this institution.",
        )
        qualification_day = stop.created_at.astimezone(PARIS).date()
        # Daily temperatures use UTC dates. A Paris midnight opening would
        # project the selected location onto the preceding UTC day.
        start = datetime.combine(qualification_day, time.min, tzinfo=UTC)
        _proof(
            all(
                row.starts_at < start
                and (
                    row.end_date_unknown
                    or row.ends_at is not None
                    and row.ends_at <= start
                )
                for row in periods.values()
            )
        )
        _record_conflicts(box, movements, set(), start)
        state = _active(zone.pk)
        changes = [
            _audit_change(
                stop,
                {
                    **stop.metadata,
                    "transition": "pending_review->active",
                    "after": state,
                    "changed_at": start.isoformat(),
                    "closed_location_ids": [],
                },
            )
        ]
        period_changes = [
            {
                "before": None,
                "after": {
                    "id": None,
                    "thermal_zone_id": zone.pk,
                    "starts_at": start.isoformat(),
                    "ends_at": None,
                    "end_date_unknown": False,
                    "notes": "",
                },
            }
        ]
    else:
        start = _instant(stop.metadata.get("changed_at"))
        _proof(start is not None)
        closed = [
            row
            for row in periods.values()
            if row.ends_at == start and not row.end_date_unknown
        ]
        _proof(len(closed) == 1 and closed[0].starts_at < start)
        prior = closed[0]
        named = stop.metadata.get("closed_location_ids")
        undone_ids = {
            row.metadata.get("undone_receipt_id")
            for row in audits
            if row.metadata.get("event") == "reconstructed_movement_edit_undone"
            and type(row.metadata.get("undone_receipt_id")) is int
        }
        _proof(
            named == [prior.pk]
            or any(
                row.pk not in undone_ids
                and row.metadata.get("deactivation_audit_id") == stop.pk
                and (
                    (
                        row.metadata.get("event") == "box_movement_inserted"
                        and row.metadata.get("destination_location_id") == prior.pk
                    )
                    or (
                        row.metadata.get("event")
                        in ("box_movement_removed", "reconstructed_movement_removed")
                        and row.metadata.get("retained_location_id") == prior.pk
                    )
                )
                for row in audits
            )
        )
        if operation == "cancel_pair":
            _proof(
                following and following[0].metadata["transition"] == "inactive->active"
            )
            changes, period_changes, movement_change, next_departure_change = (
                _paired_changes(
                    box,
                    stop,
                    following[0],
                    start,
                    prior,
                    periods,
                    movements,
                    audits,
                )
            )
        else:
            _proof(
                before == stop.metadata.get("after")
                and box.status == Box.Status.INACTIVE
            )
            _proof(
                not any(
                    row != prior and (row.ends_at is None or row.ends_at > start)
                    for row in periods.values()
                )
            )
            if operation == "cancel_deactivation":
                _record_conflicts(box, movements, {prior.pk}, start)
                state = _active(prior.thermal_zone_id)
                period_changes = [_period_change(prior, ends_at=None)]
            else:
                stopped_on = start.astimezone(PARIS).date()
                today = timezone.localdate(timezone=PARIS)
                _require(
                    stopped_on < end_on <= today,
                    "inactive_repair_end_invalid",
                    "Choose a later end date no later than today.",
                    stopped_on=stopped_on.isoformat(),
                    latest_end_on=today.isoformat(),
                )
                end = datetime.combine(
                    end_on + timedelta(days=1), time.min, tzinfo=PARIS
                )
                _record_conflicts(box, movements, {prior.pk}, start)
                _record_conflicts(box, [], set(), end, check_records=True)
                state = {**before, "deactivated_on": end_on.isoformat()}
                changes = [
                    _audit_change(
                        stop,
                        {
                            **stop.metadata,
                            "changed_at": end.isoformat(),
                            "after": state,
                            "closed_location_ids": [prior.pk],
                        },
                    )
                ]
                period_changes = [_period_change(prior, ends_at=end.isoformat())]
    plan = {
        "version": 1,
        "operation": operation,
        "box_id": box.pk,
        "organization_id": box.organization_id,
        "actor_id": actor.pk,
        "stop_audit_id": stop_audit_id,
        "before": before,
        "after": state,
        "audit_changes": changes,
        "period_changes": period_changes,
        "movement_change": movement_change,
        "next_departure_change": next_departure_change,
        "history_revision": box.movement_history_revision,
    }
    encoded = json.dumps(plan, sort_keys=True, separators=(",", ":")).encode()
    return {**plan, "fingerprint": hashlib.sha256(encoded).hexdigest()}


OPERATIONS = ("cancel_deactivation", "cancel_pair", "qualify_active", "extend_to_date")


def _load_box(*, organization_id, box_id, actor_id, locked):
    boxes = Box.objects.select_related("organization", "thermal_zone").filter(
        organization_id=organization_id
    )
    if locked:
        boxes = boxes.select_for_update(of=("self",))
    box = boxes.filter(pk=box_id, merged_into__isnull=True).first()
    _require(
        box is not None,
        "inactive_repair_not_found",
        "The box is not available in this institution.",
    )
    actor = get_user_model().objects.filter(pk=actor_id, is_active=True).first()
    _require(
        actor and user_can_administer_organization(actor, box.organization),
        "inactive_repair_forbidden",
        "Only an institution admin can repair inactive history.",
    )
    refuse_transferred_box(box)
    _require(
        not Box.objects.filter(merged_into=box).exists(),
        "inactive_repair_merged",
        "A box with merged history cannot be repaired.",
    )
    return box, actor


def _unlocked_history(box):
    movements = list(box.movements.order_by("moved_at", "pk"))
    periods = list(box.locations.select_related("thermal_zone").order_by("pk"))
    return movements, periods


def _prepare(
    *,
    organization_id,
    box_id,
    actor_id,
    stop_audit_id,
    operation,
    end_on=None,
    zone_id=None,
    locked=False,
):
    box, actor = _load_box(
        organization_id=organization_id,
        box_id=box_id,
        actor_id=actor_id,
        locked=locked,
    )
    _require(
        type(stop_audit_id) is int
        and operation in OPERATIONS
        and (type(end_on) is date if operation == "extend_to_date" else end_on is None)
        and (
            type(zone_id) is int if operation == "qualify_active" else zone_id is None
        ),
        "inactive_repair_invalid",
        "The repair requires a matching operation, audit, and date or location.",
    )
    if locked:
        movements, periods = lock_movement_history(box)
    else:
        movements, periods = _unlocked_history(box)
    return (
        box,
        actor,
        _plan(
            box,
            actor,
            movements,
            periods,
            stop_audit_id=stop_audit_id,
            operation=operation,
            end_on=end_on,
            zone_id=zone_id,
        ),
    )


def plan_inactive_status_repair(**selection):
    """Return a read-only plan for an admin's exact lifecycle selection."""
    return _prepare(**selection, locked=False)[2]


def list_inactive_status_repairs(*, organization_id, box_id, actor_id):
    """Return each lifecycle event with the operations the service plans today.

    Each candidate is probed through ``_plan`` so no repair rule is restated.
    The probe input of an option is the least constrained one: today for
    ``extend_to_date`` (later end dates meet fewer records and transplants) and
    any active location for ``qualify_active`` (only its existence is checked
    against the location). A listed option can still be refused for another
    date or location; the preview of that exact selection decides.
    """
    box, actor = _load_box(
        organization_id=organization_id,
        box_id=box_id,
        actor_id=actor_id,
        locked=False,
    )
    movements, periods = _unlocked_history(box)
    audits = box_audits(
        organization_id=box.organization_id,
        box_ids=[box.pk],
        codes=[code for code in (box.global_code, box.previous_global_code) if code],
    ).order_by("created_at", "pk")
    effective = effective_status_audits(
        [row for row in audits if isinstance(row.metadata, dict)], box_ids={box.pk}
    )
    probe_zone_id = (
        ThermalZone.objects.filter(organization_id=box.organization_id, is_active=True)
        .order_by("pk")
        .values_list("pk", flat=True)
        .first()
    )
    options = {
        "cancel_deactivation": {},
        "cancel_pair": {},
        "qualify_active": {"zone_id": probe_zone_id},
        "extend_to_date": {"end_on": timezone.localdate(timezone=PARIS)},
    }
    events = []
    for audit in effective:
        if audit.metadata.get("box_id") != box.pk or "transition" not in audit.metadata:
            continue
        possible = []
        for operation, option in options.items():
            if None in option.values():
                continue
            try:
                _plan(
                    box,
                    actor,
                    movements,
                    periods,
                    stop_audit_id=audit.pk,
                    operation=operation,
                    end_on=option.get("end_on"),
                    zone_id=option.get("zone_id"),
                )
            except InactiveStatusRepairRefused:
                continue
            possible.append(operation)
        if possible:
            events.append({**_event_fact(audit), "operations": possible})
    return events


def _apply_changes(box, plan):
    movement = plan["movement_change"]
    if movement and movement["after"] is None:
        box.movements.get(pk=movement["before"]["movement_id"]).delete()
    departure = plan["next_departure_change"]
    if departure is not None and departure["before"] != departure["after"]:
        after = departure["after"]
        # Release the old foreign key before deleting the joined period.
        box.movements.filter(pk=departure["movement_id"]).update(
            origin_location_id=after["origin_location_id"], revision=after["revision"]
        )
    for change in plan["period_changes"]:
        before, after = change["before"], change["after"]
        if after is None:
            box.locations.get(pk=before["id"]).delete()
        elif before is None:
            row = BoxLocation.objects.create(
                box=box,
                thermal_zone_id=after["thermal_zone_id"],
                starts_at=_instant(after["starts_at"]),
            )
            after["id"] = row.pk
        else:
            box.locations.filter(pk=before["id"]).update(
                ends_at=_instant(after["ends_at"])
            )
    if movement and (after := movement["after"]) is not None:
        row = box.movements.get(pk=after["movement_id"])
        row.kind = after["movement_kind"]
        row.from_thermal_zone_id = after["from_thermal_zone_id"]
        row.origin_location_id = after["origin_location_id"]
        row.revision = after["revision"]
        row.save(
            update_fields=["kind", "from_thermal_zone", "origin_location", "revision"]
        )
    state = dict(plan["after"])
    state["deactivated_on"] = (
        date.fromisoformat(state["deactivated_on"]) if state["deactivated_on"] else None
    )
    Box.objects.filter(pk=box.pk).update(
        **state, movement_history_revision=F("movement_history_revision") + 1
    )


@transaction.atomic
def apply_inactive_status_repair(*, expected_fingerprint, **selection):
    """Revalidate under registry, box, movement and period locks; write one receipt."""
    lock_local_id_registry()
    box, actor, plan = _prepare(**selection, locked=True)
    _require(
        plan["fingerprint"] == expected_fingerprint,
        "inactive_repair_stale",
        "The repair plan changed. Preview it again.",
    )
    _apply_changes(box, plan)
    envelope = prepare_audit_action(
        EVENT,
        action=AuditLog.Action.UPDATE,
        object_type="box",
        facts={"boxCode": box.global_code},
    )
    return AuditLog.objects.create(
        organization=box.organization,
        user=actor,
        object_type="box",
        object_id=box.global_code,
        action=AuditLog.Action.UPDATE,
        description=f"Box inactive status repaired: {box.global_code}",
        metadata={"event": EVENT, "catalogue_action": envelope, **plan},
    )
