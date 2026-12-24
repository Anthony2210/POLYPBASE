"""Refusals and contradictory observations for inactive-status repairs."""

from datetime import date

from django.db.models import Q


from apps.measurements.models import BiologicalMeasurement

from .box_history import _measurement_overlap_possible
from .models import (
    MOVEMENT_WEEK_TIME_ZONE as PARIS,
    BoxMovement,
    HistoricalBoxMovement,
    SubcultureEvent,
)
from .movement_period_proof import prove_movement_period_links


class InactiveStatusRepairRefused(ValueError):
    """A stable code with the IDs and dated facts of what blocks the repair."""

    def __init__(self, code, detail, **blocking):
        super().__init__(detail)
        self.code = code
        self.blocking = blocking


def _require(condition, code, detail, **blocking):
    if not condition:
        raise InactiveStatusRepairRefused(code, detail, **blocking)


def movement_fact(movement):
    """The blocking movement as the API names it: ID, kind and Paris date."""
    return {
        "id": movement.pk,
        "kind": movement.kind,
        "date": movement.moved_at.astimezone(PARIS).date().isoformat(),
    }


def _proof(condition):
    _require(
        condition,
        "inactive_repair_unproven",
        "The lifecycle and location evidence do not agree.",
    )


def prove_following_exit(following, movements, periods, lifecycle_closures):
    """Prove what ends the reactivation stay without reordering history."""
    next_movement = next(
        (row for row in movements if row.moved_at > following.starts_at), None
    )
    if following.ends_at is None:
        _proof(next_movement is None and not lifecycle_closures)
        return None, None
    _proof(following.ends_at > following.starts_at)
    if next_movement is not None and next_movement.moved_at <= following.ends_at:
        _proof(
            next_movement.moved_at == following.ends_at
            and sum(row.moved_at == following.ends_at for row in movements) == 1
            and next_movement.kind
            in (BoxMovement.Kind.ORDINARY, BoxMovement.Kind.UNCLASSIFIED)
            and not lifecycle_closures
        )
        endpoints = prove_movement_period_links(next_movement, periods)
        _proof(endpoints is not None and endpoints[0] == following)
        return next_movement, endpoints[1]
    _proof(len(lifecycle_closures) == 1)
    return None, None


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
        blocking_movement=movement_fact(movement) if movement else None,
    )
    evidence = HistoricalBoxMovement.objects.filter(
        Q(box=box)
        | Q(origin_location_id__in=periods)
        | Q(destination_location_id__in=periods)
    )
    for row in evidence:
        try:
            monday = date.fromisocalendar(row.iso_year, row.iso_week, 1)
        except ValueError:
            _proof(False)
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
                blocking_historical_movement={
                    "id": row.pk,
                    "iso_year": row.iso_year,
                    "iso_week": row.iso_week,
                    "week_start": monday.isoformat(),
                },
            )
    if not check_records:
        return
    start_day = start.astimezone(PARIS).date()
    records = BiologicalMeasurement.objects.filter(
        Q(box=box)
        | Q(environment_source_box=box, box__organization_id=box.organization_id),
        week_start__gte=BoxMovement.week_start_for(start),
    )
    if end is not None:
        records = records.filter(week_start__lte=BoxMovement.week_start_for(end))
    for record in records.order_by("pk"):
        overlaps = (
            _measurement_overlap_possible([record], start, end)
            if end is not None
            else record.temporal_precision
            != BiologicalMeasurement.TemporalPrecision.EXACT_DATE
            or record.measured_on >= start_day
        )
        if overlaps:
            _require(
                False,
                "inactive_repair_record_conflict",
                "A biological record overlaps the affected interval.",
                record_id=record.pk,
                blocking_record={
                    "id": record.pk,
                    "date": record.measured_on.isoformat(),
                    "week_start": record.week_start.isoformat(),
                    "temporal_precision": record.temporal_precision,
                },
            )
    exact_transplant = Q(occurred_at__gte=start)
    date_only_transplant = Q(occurred_at__isnull=True, event_date__gte=start_day)
    if end is not None:
        exact_transplant &= Q(occurred_at__lte=end)
        date_only_transplant &= Q(event_date__lte=end.astimezone(PARIS).date())
    transplant = (
        SubcultureEvent.objects.filter(
            Q(parent_box=box)
            | Q(allocations__child_box=box)
            | Q(lineages__child_box=box),
            parent_box__organization_id=box.organization_id,
        )
        .filter(exact_transplant | date_only_transplant)
        .order_by("pk")
        .first()
    )
    _require(
        transplant is None,
        "inactive_repair_transplant_conflict",
        "A transplant overlaps the affected interval.",
        transplant_id=transplant.pk if transplant else None,
        blocking_transplant=(
            {
                "id": transplant.pk,
                "date": (
                    transplant.occurred_at.astimezone(PARIS).date()
                    if transplant.occurred_at
                    else transplant.event_date
                ).isoformat(),
            }
            if transplant
            else None
        ),
    )
