"""Preview and apply institution-scoped repairs of proven inactive history."""

import hashlib
import json
from datetime import date, datetime, time

from django.contrib.auth import get_user_model
from django.db import transaction
from django.db.models import F, Q
from django.utils import timezone
from django.utils.dateparse import parse_datetime

from apps.accounts.permissions import user_can_administer_organization
from apps.audit.box_lookup import box_audits
from apps.audit.models import AuditLog
from apps.audit.writer import prepare_audit_action
from apps.measurements.models import BiologicalMeasurement

from .box_codes import lock_local_id_registry
from .box_history import _measurement_overlap_possible, _service_recorded_movement_ids
from .inactive_status_receipts import EVENT, effective_status_audits
from .models import (
    MOVEMENT_WEEK_TIME_ZONE as PARIS,
    Box,
    BoxLocation,
    BoxMovement,
    HistoricalBoxMovement,
    SubcultureEvent,
    ThermalZone,
)
from .movement_history_locks import lock_movement_history
from .movement_insertions import occupied_week_movement
from .movement_removal_history import audit_references_removed_history
from .services import _status_values
from .transferred_boxes import refuse_transferred_box


class InactiveStatusRepairRefused(ValueError):
    """The stable code and blocking IDs are for the future API adapter."""

    def __init__(self, code, detail, **blocking):
        super().__init__(detail)
        self.code = code
        self.blocking = blocking


def _require(condition, code, detail, **blocking):
    if not condition:
        raise InactiveStatusRepairRefused(code, detail, **blocking)


def _proof(condition):
    _require(
        condition,
        "inactive_repair_unproven",
        "The lifecycle and location evidence do not agree.",
    )


def _instant(value):
    try:
        instant = parse_datetime(value) if isinstance(value, str) else None
    except ValueError:
        return None
    return instant if instant and timezone.is_aware(instant) else None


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


def _record_conflicts(
    box, movements, periods, start, end=None, *, ignore=None, check_records=False
):
    movement = next(
        (
            row
            for row in movements
            if row != ignore
            and row.moved_at >= start
            and (end is None or row.moved_at <= end)
        ),
        None,
    )
    _require(
        movement is None,
        "inactive_repair_movement_conflict",
        "Another movement conflicts with the repair.",
        movement_id=movement.pk if movement else None,
    )
    evidence = HistoricalBoxMovement.objects.filter(
        Q(box=box)
        | Q(origin_location_id__in=periods)
        | Q(destination_location_id__in=periods)
    )
    for row in evidence:
        monday = date.fromisocalendar(row.iso_year, row.iso_week, 1)
        if (
            row.origin_location_id in periods
            or row.destination_location_id in periods
            or (
                monday >= BoxMovement.week_start_for(start)
                and (end is None or monday <= BoxMovement.week_start_for(end))
            )
        ):
            _require(
                False,
                "inactive_repair_historical_movement",
                "A reconstructed movement conflicts with the repair.",
                movement_id=row.pk,
            )
    if not check_records:
        return
    start_day = start.astimezone(PARIS).date()
    end_day = (end or timezone.now()).astimezone(PARIS).date()
    records = BiologicalMeasurement.objects.filter(
        Q(box=box)
        | Q(environment_source_box=box, box__organization_id=box.organization_id),
        week_start__gte=BoxMovement.week_start_for(start),
        week_start__lte=BoxMovement.week_start_for(end) if end else end_day,
    )
    for record in records:
        if _measurement_overlap_possible([record], start, end or timezone.now()):
            _require(
                False,
                "inactive_repair_record_conflict",
                "A biological record overlaps the affected interval.",
                record_id=record.pk,
            )
    transplant = (
        SubcultureEvent.objects.filter(
            Q(parent_box=box)
            | Q(allocations__child_box=box)
            | Q(lineages__child_box=box),
            parent_box__organization_id=box.organization_id,
        )
        .filter(
            Q(occurred_at__gte=start, occurred_at__lte=end or timezone.now())
            | Q(occurred_at__isnull=True, event_date__range=(start_day, end_day))
        )
        .order_by("pk")
        .first()
    )
    _require(
        transplant is None,
        "inactive_repair_transplant_conflict",
        "A transplant overlaps the affected interval.",
        transplant_id=transplant.pk if transplant else None,
    )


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
    if prior.thermal_zone_id == following.thermal_zone_id:
        remaining_links = BoxMovement.objects.filter(
            Q(origin_location=following) | Q(destination_location=following)
        ).exclude(pk=movement.pk)
        _require(
            not remaining_links.exists()
            and not any(
                row not in (stop, resume, original)
                and audit_references_removed_history(row, set(), {following.pk})
                for row in audits
            ),
            "inactive_repair_period_in_use",
            "Another movement or lifecycle event depends on the reactivation period.",
        )
        period_changes = [
            _period_change(prior, ends_at=_period(following)["ends_at"]),
            {"before": _period(following), "after": None},
        ]
        changes.append(_audit_change(original))
        return changes, period_changes, {"before": before, "after": None}

    conflict = occupied_week_movement(movements, end, ignore=movement)
    _require(
        conflict is None,
        "box_movement_week_conflict",
        "The reactivation week already contains a movement.",
        movement_id=conflict.pk if conflict else None,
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
            and any(
                change["id"] == stop_audit_id
                for change in row.metadata["audit_changes"]
            )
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
    )
    _proof(
        all(
            row.thermal_zone.organization_id == box.organization_id
            for row in periods.values()
        )
    )
    before = _status_values(box)
    state = before
    movement_change = None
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
        start = datetime.combine(
            stop.created_at.astimezone(PARIS).date(), time.min, tzinfo=PARIS
        )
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
        _proof(
            named == [prior.pk]
            or any(
                row.metadata.get("event") == "box_movement_inserted"
                and row.metadata.get("deactivation_audit_id") == stop.pk
                and row.metadata.get("destination_location_id") == prior.pk
                for row in audits
            )
        )
        if operation == "cancel_pair":
            _proof(
                following and following[0].metadata["transition"] == "inactive->active"
            )
            changes, period_changes, movement_change = _paired_changes(
                box,
                stop,
                following[0],
                start,
                prior,
                periods,
                movements,
                audits,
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
                _require(
                    start.astimezone(PARIS).date()
                    < end_on
                    <= timezone.localdate(timezone=PARIS),
                    "inactive_repair_end_invalid",
                    "Choose a later end date no later than today.",
                )
                end = datetime.combine(end_on, time.min, tzinfo=PARIS)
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
        "history_revision": box.movement_history_revision,
    }
    encoded = json.dumps(plan, sort_keys=True, separators=(",", ":")).encode()
    return {**plan, "fingerprint": hashlib.sha256(encoded).hexdigest()}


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
    actor = get_user_model().objects.filter(pk=actor_id, is_active=True).first()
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
    _require(
        actor and user_can_administer_organization(actor, box.organization),
        "inactive_repair_forbidden",
        "Only an institution admin can repair inactive history.",
    )
    refuse_transferred_box(box)
    _require(
        type(stop_audit_id) is int
        and operation
        in ("cancel_deactivation", "cancel_pair", "qualify_active", "extend_to_date")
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
        movements = list(box.movements.order_by("moved_at", "pk"))
        periods = list(box.locations.select_related("thermal_zone").order_by("pk"))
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
    return _prepare(**selection)[2]


def _apply_changes(box, plan):
    movement = plan["movement_change"]
    if movement and movement["after"] is None:
        box.movements.get(pk=movement["before"]["movement_id"]).delete()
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
