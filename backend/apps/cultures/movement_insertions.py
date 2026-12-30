"""Insert a date-only ordinary movement into a proven location period."""

from datetime import datetime, time

from django.db import IntegrityError, transaction
from django.db.models import Q
from django.utils import timezone
from django.utils.dateparse import parse_datetime
from django.utils.translation import gettext as _

from apps.accounts.permissions import user_can_administer_organization
from apps.audit.writer import write_box_movement_inserted

from .box_codes import lock_local_id_registry
from .missing_measurement_weeks import _first_recorded_event_date
from .models import (
    MOVEMENT_WEEK_TIME_ZONE,
    Box,
    BoxLocation,
    BoxMovement,
    HistoricalBoxMovement,
    ThermalZone,
)
from .movement_corrections import (
    BoxMovementConflict,
    BoxMovementForbidden,
    BoxMovementInvalid,
    BoxMovementNotFound,
    _period_values,
    _scoped_box,
    _zone_ref,
)
from .movement_history_locks import lock_movement_history
from .movement_period_proof import prove_movement_period_links
from .movement_removal_history import (
    RECONSTRUCTED_REMOVAL_EVENT,
    RECONSTRUCTED_UNDO_EVENT,
    REMOVAL_EVENT,
)
from .transferred_boxes import refuse_transferred_box

PARIS = MOVEMENT_WEEK_TIME_ZONE
DEACTIVATION = f"{Box.Status.ACTIVE}->{Box.Status.INACTIVE}"


class BoxMovementInsertionForbidden(BoxMovementForbidden):
    error_code = "movement_insertion_forbidden"


def _authorize(user, box):
    if not (
        user
        and user.is_authenticated
        and user.is_active
        and user_can_administer_organization(user, box.organization)
    ):
        raise BoxMovementInsertionForbidden(
            _("Only an institution admin can insert a past movement.")
        )


def _transitions(audits):
    result = []
    for audit in audits:
        transition = audit.metadata.get("transition")
        if transition is None:
            continue
        raw = audit.metadata.get("changed_at")
        try:
            at = audit.created_at if raw is None else parse_datetime(raw)
            before, after = transition.split("->")
        except (AttributeError, TypeError, ValueError):
            at = None
        if (
            at is None
            or timezone.is_naive(at)
            or before not in Box.Status.values
            or after not in Box.Status.values
        ):
            raise BoxMovementConflict(
                _("The box lifecycle cannot be established."),
                error_code="movement_lifecycle_unproven",
            )
        result.append((at, audit, before, after))
    return sorted(result, key=lambda event: (event[0], event[1].pk))


def _status_at(box, transitions, at):
    status = box.status
    for changed_at, _audit, before, after in reversed(transitions):
        if changed_at <= at:
            if status != after:
                raise BoxMovementConflict(
                    _("The box lifecycle cannot be established."),
                    error_code="movement_lifecycle_unproven",
                )
            break
        if status != after:
            raise BoxMovementConflict(
                _("The box lifecycle cannot be established."),
                error_code="movement_lifecycle_unproven",
            )
        status = before
    return status


def _week_conflict(movement, week):
    iso = week.isocalendar()
    return BoxMovementConflict(
        _("This ISO week already contains a movement."),
        error_code="box_movement_week_conflict",
        conflicting_movement_id=movement.pk,
        iso_week_start=week.isoformat(),
        iso_year=iso.year,
        iso_week=iso.week,
    )


def _period_conflict():
    return BoxMovementConflict(
        _("The location period or its boundary cannot be established."),
        error_code="movement_period_unproven",
    )


def _lifecycle_barrier():
    return BoxMovementConflict(
        _("The insertion would cross a box lifecycle event."),
        error_code="movement_lifecycle_barrier",
    )


def _deactivation_proof(box, origin, barriers, audits):
    if (
        box.status != Box.Status.INACTIVE
        or box.thermal_zone_id is not None
        or len(barriers) != 1
    ):
        return None
    at, audit, before, after = barriers[0]
    if (
        at != origin.ends_at
        or f"{before}->{after}" != DEACTIVATION
        or not audit.metadata.get("changed_at")
    ):
        return None
    if audit.metadata.get("closed_location_ids") == [origin.pk]:
        return audit.pk
    # A previous insertion may have split the period originally named by the
    # deactivation, or a removal merged it into the period before. Their
    # immutable receipts explicitly transfer that endpoint.
    undone_ids = {
        row.metadata.get("undone_receipt_id")
        for row in audits
        if row.metadata.get("event") == RECONSTRUCTED_UNDO_EVENT
        and type(row.metadata.get("undone_receipt_id")) is int
    }
    if any(
        row.pk not in undone_ids
        and row.metadata.get("deactivation_audit_id") == audit.pk
        and (
            (
                row.metadata.get("event") == "box_movement_inserted"
                and row.metadata.get("destination_location_id") == origin.pk
            )
            or (
                row.metadata.get("event")
                in (REMOVAL_EVENT, RECONSTRUCTED_REMOVAL_EVENT)
                and row.metadata.get("retained_location_id") == origin.pk
            )
        )
        for row in audits
    ):
        return audit.pk
    return None


def _prove_split(box, origin, next_movement, periods, transitions, audits, at):
    end = origin.ends_at
    barriers = [
        event
        for event in transitions
        if event[0] == at or (event[0] > at and (end is None or event[0] <= end))
    ]
    deactivation_id = None
    next_period = None
    if next_movement is not None:
        if barriers or next_movement.kind not in (
            BoxMovement.Kind.ORDINARY,
            BoxMovement.Kind.UNCLASSIFIED,
        ):
            raise _lifecycle_barrier()
        proof = prove_movement_period_links(next_movement, periods)
        if proof is None or proof[0].pk != origin.pk:
            raise _period_conflict()
        _, next_period = proof
    elif end is not None:
        deactivation_id = _deactivation_proof(box, origin, barriers, audits)
        if deactivation_id is None:
            raise _lifecycle_barrier() if barriers else _period_conflict()
        if any(period.starts_at >= end for period in periods.values()):
            raise _period_conflict()
    elif barriers:
        raise _lifecycle_barrier()
    elif (
        box.status != Box.Status.ACTIVE or box.thermal_zone_id != origin.thermal_zone_id
    ):
        raise _period_conflict()

    return next_period, deactivation_id


def movement_day_instant(day):
    """A date-only movement is stored at noon Europe/Paris."""
    return datetime.combine(day, time(12), tzinfo=PARIS)


def lifecycle_audits(box):
    """Load the box's effective lifecycle and its proven status transitions."""
    from apps.audit.models import AuditLog

    from .inactive_status_receipts import EVENT, effective_status_audits

    audits = list(
        AuditLog.objects.filter(
            organization_id=box.organization_id,
            object_type="box",
            metadata__box_id=box.pk,
        ).filter(
            Q(metadata__transition__isnull=False)
            | Q(
                metadata__event__in=(
                    "box_movement_inserted",
                    REMOVAL_EVENT,
                    RECONSTRUCTED_REMOVAL_EVENT,
                    RECONSTRUCTED_UNDO_EVENT,
                    EVENT,
                )
            )
        )
    )
    audits = effective_status_audits(audits, box_ids={box.pk})
    return audits, _transitions(audits)


def refuse_before_first_record(box, transitions, day, today):
    first_day = box.entered_on
    if first_day is None:
        first_measurement = (
            box.biological_measurements.canonical()
            .filter(measured_on__lte=today)
            .order_by("measured_on")
            .values_list("measured_on", flat=True)
            .first()
        )
        first_day = _first_recorded_event_date(
            box=box,
            earliest_measurement_date=first_measurement,
            transitions=[
                (instant.astimezone(PARIS).date(), after)
                for instant, _, _, after in transitions
            ],
            today=today,
            tz=PARIS,
        )
    if first_day is not None and day < first_day:
        raise BoxMovementConflict(
            _("The movement date is before the first box record."),
            error_code="movement_before_creation",
        )


def occupied_week_movement(movements, at, *, ignore=None):
    """Return the movement of any kind that already occupies the ISO week of at."""
    week = BoxMovement.week_start_for(at)
    return next(
        (
            movement
            for movement in movements
            if movement != ignore
            and BoxMovement.week_start_for(movement.moved_at) == week
        ),
        None,
    )


def refuse_inactive_date(box, transitions, at):
    if _status_at(box, transitions, at) != Box.Status.ACTIVE:
        raise BoxMovementConflict(
            _("The box was not active on the movement date."),
            error_code="movement_box_inactive",
        )


def touches_reconstructed_evidence(period_ids):
    return HistoricalBoxMovement.objects.filter(
        Q(origin_location_id__in=period_ids) | Q(destination_location_id__in=period_ids)
    ).exists()


def _plan(box, movements, periods, day, destination):
    today = timezone.localdate(timezone=PARIS)
    if day > today:
        raise BoxMovementConflict(
            _("The movement date is in the future."),
            error_code="movement_date_in_future",
        )
    at = movement_day_instant(day)
    audits, transitions = lifecycle_audits(box)
    refuse_before_first_record(box, transitions, day, today)
    blocking = occupied_week_movement(movements, at)
    if blocking is not None:
        raise _week_conflict(blocking, BoxMovement.week_start_for(at))
    refuse_inactive_date(box, transitions, at)

    candidates = [
        period
        for period in periods
        if not period.end_date_unknown
        and period.starts_at < at
        and (period.ends_at is None or at < period.ends_at)
    ]
    if len(candidates) != 1:
        raise _period_conflict()
    origin = candidates[0]
    end = origin.ends_at
    if any(
        period.pk != origin.pk
        and (end is None or period.starts_at < end)
        and (period.ends_at is None or period.ends_at > origin.starts_at)
        for period in periods
    ):
        raise _period_conflict()
    if any(origin.starts_at < movement.moved_at <= at for movement in movements):
        raise _period_conflict()
    later = [movement for movement in movements if movement.moved_at > at]
    next_movement = later[0] if later else None
    if len(later) > 1 and later[0].moved_at == later[1].moved_at:
        raise _period_conflict()
    if any(
        (m.origin_location_id == origin.pk and m != next_movement)
        or (
            m.destination_location_id == origin.pk
            and (
                m.moved_at != origin.starts_at
                or m.to_thermal_zone_id != origin.thermal_zone_id
            )
        )
        for m in movements
    ):
        raise _period_conflict()
    next_period, deactivation_id = _prove_split(
        box,
        origin,
        next_movement,
        {period.pk: period for period in periods},
        transitions,
        audits,
        at,
    )
    if next_period is not None and any(
        m != next_movement and m.destination_location_id == next_period.pk
        for m in movements
    ):
        raise _period_conflict()
    touched_period_ids = (
        [origin.pk] if next_period is None else [origin.pk, next_period.pk]
    )
    if touches_reconstructed_evidence(touched_period_ids):
        raise BoxMovementConflict(
            _("The insertion would alter reconstructed movement evidence."),
            error_code="movement_historical_evidence",
        )
    if any(
        period.thermal_zone.organization_id != box.organization_id
        for period in (origin, next_period)
        if period
    ):
        raise BoxMovementNotFound("ThermalZone")
    if next_movement and next_movement.to_thermal_zone_id == destination.pk:
        raise BoxMovementConflict(
            _("The next movement already goes to this location."),
            error_code="movement_same_destination_as_next",
            next_movement={
                "id": next_movement.pk,
                "date": next_movement.moved_at.astimezone(PARIS).date().isoformat(),
                "destination": _zone_ref(destination, box.organization_id),
            },
        )
    if origin.thermal_zone_id == destination.pk:
        raise BoxMovementConflict(
            _("The destination must differ from the origin zone."),
            error_code="movement_same_zone",
        )
    return at, origin, next_movement, next_period, deactivation_id


def _departure(movement):
    return {
        "from_thermal_zone_id": movement.from_thermal_zone_id,
        "origin_location_id": movement.origin_location_id,
        "destination_location_id": movement.destination_location_id,
        "revision": movement.revision,
    }


def _apply_insertion(box, user, destination, notes, plan):
    at, origin, next_movement, next_period, deactivation_id = plan
    previous_end = origin.ends_at
    current_changed = previous_end is None
    origin_before = _period_values(origin, box.organization_id)
    origin.ends_at = at
    origin.save(update_fields=["ends_at"])
    destination_period = BoxLocation.objects.create(
        box=box,
        thermal_zone=destination,
        starts_at=at,
        ends_at=previous_end,
        notes=notes,
    )
    departure_change = None
    if next_movement:
        before = _departure(next_movement)
        next_movement.from_thermal_zone = destination
        next_movement.origin_location = destination_period
        next_movement.destination_location = next_period
        next_movement.revision += 1
        next_movement.save(
            update_fields=[
                "from_thermal_zone",
                "origin_location",
                "destination_location",
                "revision",
            ]
        )
        departure_change = {
            "movement_id": next_movement.pk,
            "before": before,
            "proven_periods_before": {
                "origin_location_id": origin.pk,
                "destination_location_id": next_period.pk,
            },
            "after": _departure(next_movement),
        }
    # The next departure must release its unique origin link first.
    movement = BoxMovement.objects.create(
        box=box,
        from_thermal_zone=origin.thermal_zone,
        to_thermal_zone=destination,
        origin_location=origin,
        destination_location=destination_period,
        moved_at=at,
        kind=BoxMovement.Kind.ORDINARY,
        user=user,
        notes=notes,
    )
    if current_changed:
        box.thermal_zone = destination
        box.save(update_fields=["thermal_zone"])

    write_box_movement_inserted(
        box=box,
        actor=user,
        metadata={
            "movement_id": movement.pk,
            "movement_kind": movement.kind,
            "iso_week_start": movement.iso_week_start.isoformat(),
            "origin_location_id": origin.pk,
            "destination_location_id": destination_period.pk,
            "from_thermal_zone_id": origin.thermal_zone_id,
            "from_thermal_zone_name": origin.thermal_zone.name,
            "to_thermal_zone_id": destination.pk,
            "to_thermal_zone_name": destination.name,
            "moved_at": at.isoformat(),
            "note": notes,
            "split_period": {
                "before": origin_before,
                "after": _period_values(origin, box.organization_id),
            },
            "destination_period": _period_values(
                destination_period, box.organization_id
            ),
            "next_departure_change": departure_change,
            "current_thermal_zone_change": {
                "before": _zone_ref(origin.thermal_zone, box.organization_id),
                "after": _zone_ref(destination, box.organization_id),
            }
            if current_changed
            else None,
            "deactivation_audit_id": deactivation_id,
        },
    )
    return current_changed


def insert_box_movement(*, box_id, organization_ids, user, data):
    """Authorize an admin and atomically insert a movement with its audit receipt.

    ``organization_ids`` is the active institution scope. A callable ``data``
    defers HTTP body parsing until both the box and permissions are resolved.
    Returns whether the current location changed.
    """
    from .serializers import BoxMovementInsertionSerializer

    organization_ids = tuple(organization_ids)
    box = _scoped_box(box_id=box_id, organization_ids=organization_ids)
    _authorize(user, box)
    serializer = BoxMovementInsertionSerializer(data=data() if callable(data) else data)
    if not serializer.is_valid():
        raise BoxMovementInvalid(serializer.errors)
    values = serializer.validated_data
    with transaction.atomic():
        lock_local_id_registry()
        box = _scoped_box(
            box_id=box_id, organization_ids=organization_ids, for_update=True
        )
        _authorize(user, box)
        refuse_transferred_box(box)
        movements, periods = lock_movement_history(box)
        destination = ThermalZone.objects.filter(
            pk=values["to_thermal_zone_id"],
            organization_id=box.organization_id,
        ).first()
        if destination is None:
            raise BoxMovementNotFound("ThermalZone")
        if box.movement_history_revision != values["expected_revision"]:
            raise BoxMovementConflict(
                _("The movement history has changed. Refresh the box."),
                error_code="box_movement_history_changed",
                expected_revision=values["expected_revision"],
                current_revision=box.movement_history_revision,
            )
        plan = _plan(box, movements, periods, values["date"], destination)
        if plan[1].ends_at is None and not destination.is_active:
            raise BoxMovementConflict(
                _("The current destination must be active."),
                error_code="movement_destination_inactive",
            )
        try:
            with transaction.atomic():
                return _apply_insertion(box, user, destination, values["notes"], plan)
        except IntegrityError:
            week = BoxMovement.week_start_for(plan[0])
            conflict = BoxMovement.objects.filter(
                box=box, kind=BoxMovement.Kind.ORDINARY, iso_week_start=week
            ).first()
            if conflict is not None:
                raise _week_conflict(conflict, week) from None
            raise
