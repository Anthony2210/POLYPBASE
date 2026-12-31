"""Read-only projection of past ISO weeks missing an ordinary measurement.

Reuses the Overview weekly-planning rules (``weekly_planning.py``) for missed
obligations, planned weekday history (DM-026), and lifecycle transitions, and
reuses the measurement write catch-up rules (``apps.measurements.services``)
for per-user fillability. Never mutates state or writes audits.

INVARIANT: Zero is a real scientific measurement; only the absence of an
ordinary canonical measurement (``BiologicalMeasurement.objects.weekly_slot()``)
leaves a week unrecorded.
"""

from datetime import datetime, time, timedelta

from django.db.models import Min, Q
from django.utils import timezone

from apps.accounts.models import OrganizationMembership
from apps.measurements.models import BiologicalMeasurement
from apps.measurements.services import get_active_measurement_role
from apps.organizations.calendar import institution_zone

from .inactive_status_receipts import reopened_measurement_days
from .models import (
    MOVEMENT_WEEK_TIME_ZONE,
    Box,
    BoxLocation,
    BoxMovement,
    SubcultureEvent,
)
from .read_only_snapshot import read_only_snapshot
from .weekly_planning import (
    _recent_transitions,
    _recent_weekday_changes,
    _was_active,
    _week_id,
    _week_obligation_days,
)

WRITABLE_ROLES = frozenset(
    {
        OrganizationMembership.Role.ADMIN,
        OrganizationMembership.Role.LAB_TECHNICIAN,
    }
)


def week_needs_admin(*, week_start, today):
    """Whether only an Admin may fill this ISO week: it is older than the
    technician catch-up window (the current and previous ISO weeks).

    The interface reads this to offer such weeks to Admins on desktop only;
    the measurement write rules stay the authority.
    """
    min_technician_week = BiologicalMeasurement.week_start_for(today) - timedelta(
        weeks=1
    )
    return week_start < min_technician_week


def evaluate_week_fillability(
    *,
    box,
    week_start,
    role,
    today,
    has_measurement=False,
    reopened_days=None,
):
    """Return ``(can_fill, cannot_fill_reason)`` for one ISO week and user role.

    Follows the exact precedence of ``create_biological_measurement`` in
    ``apps.measurements.services``: active write role, box status (including
    an inactive box's repaired window), date bounds, the technician catch-up
    window, then a free weekly slot.
    """
    if role not in WRITABLE_ROLES:
        return False, "role_read_only"
    latest_valid_day = min(week_start + timedelta(days=6), today)
    if box.status == Box.Status.INACTIVE:
        if reopened_days is None:
            return False, "inactive"
        start, end = reopened_days
        latest_valid_day = min(latest_valid_day, end - timedelta(days=1))
        if max(week_start, start) > latest_valid_day:
            return False, "inactive"
    if box.status == Box.Status.TRANSFERRED:
        return False, "box_transferred"
    if week_start > today:
        return False, "in_future"
    if box.entered_on is not None and latest_valid_day < box.entered_on:
        return False, "before_creation"
    if role == OrganizationMembership.Role.LAB_TECHNICIAN and week_needs_admin(
        week_start=week_start, today=today
    ):
        return False, "too_old_for_technician"
    if has_measurement:
        return False, "already_recorded"
    return True, None


def _first_recorded_event_date(
    *,
    box,
    earliest_measurement_date,
    transitions,
    today,
    tz,
):
    """Return the earliest local date of a recorded event for a box without ``entered_on``.

    SECURITY: Foreign location periods (zones outside ``box.organization_id``)
    are excluded so foreign stays never leak dates or shift the box range.
    Recorded movements retain their timestamp without exposing zone references,
    following the #116 masking rule.
    """
    candidates = []
    if earliest_measurement_date is not None:
        candidates.append(earliest_measurement_date)
    if transitions:
        candidates.append(min(changed_on for changed_on, _ in transitions))

    # Movement and location dates stay on Europe/Paris by decision; records,
    # transitions, and subcultures follow the institution calendar.
    movement_end_of_today = datetime.combine(
        today + timedelta(days=1), time.min, tzinfo=MOVEMENT_WEEK_TIME_ZONE
    )

    earliest_location = BoxLocation.objects.filter(
        box_id=box.pk,
        thermal_zone__organization_id=box.organization_id,
        starts_at__lt=movement_end_of_today,
    ).aggregate(first=Min("starts_at"))["first"]
    if earliest_location is not None:
        candidates.append(
            timezone.localdate(earliest_location, MOVEMENT_WEEK_TIME_ZONE)
        )

    earliest_movement = BoxMovement.objects.filter(
        box_id=box.pk,
        moved_at__lt=movement_end_of_today,
    ).aggregate(first=Min("moved_at"))["first"]
    if earliest_movement is not None:
        candidates.append(
            timezone.localdate(earliest_movement, MOVEMENT_WEEK_TIME_ZONE)
        )

    earliest_subculture = SubcultureEvent.objects.filter(
        Q(parent_box_id=box.pk)
        | Q(
            allocations__child_box_id=box.pk,
            parent_box__organization_id=box.organization_id,
        )
        | Q(
            lineages__child_box_id=box.pk,
            parent_box__organization_id=box.organization_id,
        ),
        event_date__lte=today,
    ).aggregate(first=Min("event_date"))["first"]
    if earliest_subculture is not None:
        candidates.append(earliest_subculture)

    return min(candidates) if candidates else None


def box_missing_measurement_weeks(*, box, user, today=None, tz=None):
    """Return missing past ISO weeks and current-week status for one scoped box.

    The caller must already have authorized the active institution and resolved
    ``box`` inside it. Runs in a fixed number of queries inside a read-only
    snapshot on PostgreSQL.
    """
    with read_only_snapshot():
        return _box_missing_measurement_weeks(box=box, user=user, today=today, tz=tz)


def _box_missing_measurement_weeks(*, box, user, today=None, tz=None):
    tz = tz or institution_zone(box.organization)
    today = today or timezone.localdate(timezone=tz)
    current_week_start = BiologicalMeasurement.week_start_for(today)
    previous_week_start = current_week_start - timedelta(weeks=1)

    role = get_active_measurement_role(user=user, organization=box.organization_id)

    # One query captures ordinary weekly-slot weeks, bonus-only weeks, and the
    # earliest canonical measurement date (used when entered_on is unknown).
    measurement_rows = list(
        BiologicalMeasurement.objects.canonical()
        .filter(box_id=box.pk, measured_on__lte=today)
        .values_list("week_start", "measured_on", "origin")
    )
    ordinary_weeks = set()
    bonus_weeks = set()
    earliest_measurement_date = None
    for week_start, measured_on, origin in measurement_rows:
        if earliest_measurement_date is None or measured_on < earliest_measurement_date:
            earliest_measurement_date = measured_on
        if origin == BiologicalMeasurement.Origin.BOX_CREATION:
            bonus_weeks.add(week_start)
        else:
            ordinary_weeks.add(week_start)

    weekday_changes = _recent_weekday_changes(box_ids=[box.pk], since=None, tz=tz).get(
        box.pk, ()
    )
    change_dates = [changed_on for changed_on, _ in weekday_changes]

    transitions = _recent_transitions(
        organization_id=box.organization_id,
        box_ids=[box.pk],
        since=None,
        today=today,
        tz=tz,
    ).get(box.pk, ())

    if box.entered_on is not None:
        start_date = box.entered_on
    else:
        start_date = _first_recorded_event_date(
            box=box,
            earliest_measurement_date=earliest_measurement_date,
            transitions=transitions,
            today=today,
            tz=tz,
        )

    range_start_week = (
        BiologicalMeasurement.week_start_for(start_date)
        if start_date is not None
        else None
    )

    reopened_days = reopened_measurement_days(box)
    current_has_measurement = current_week_start in ordinary_weeks
    current_can_fill, current_reason = evaluate_week_fillability(
        box=box,
        week_start=current_week_start,
        role=role,
        today=today,
        has_measurement=current_has_measurement,
        reopened_days=reopened_days,
    )
    current_week = {
        "week_start": current_week_start.isoformat(),
        "iso_week": _week_id(current_week_start),
        "status": "current",
        "has_measurement": current_has_measurement,
        "has_bonus_record": current_week_start in bonus_weeks,
        "can_fill": current_can_fill,
        "cannot_fill_reason": current_reason,
        "admin_only": False,
    }

    missing_weeks = []
    if (
        box.status != Box.Status.TRANSFERRED
        and start_date is not None
        and range_start_week <= previous_week_start
        and (box.planned_weekday is not None or weekday_changes)
    ):
        week_start = previous_week_start
        while week_start >= range_start_week:
            if week_start not in ordinary_weeks:
                obligation_days = _week_obligation_days(
                    box,
                    week_start,
                    weekday_changes,
                    start_date=start_date,
                    end_exclusive=current_week_start,
                    change_dates=change_dates,
                )
                if any(
                    _was_active(
                        box,
                        day,
                        transitions,
                        start_date=start_date,
                        current_status=box.status,
                    )
                    for day in obligation_days
                ):
                    can_fill, reason = evaluate_week_fillability(
                        box=box,
                        week_start=week_start,
                        role=role,
                        today=today,
                        has_measurement=False,
                        reopened_days=reopened_days,
                    )
                    missing_weeks.append(
                        {
                            "week_start": week_start.isoformat(),
                            "iso_week": _week_id(week_start),
                            "has_bonus_record": week_start in bonus_weeks,
                            "can_fill": can_fill,
                            "cannot_fill_reason": reason,
                            "admin_only": week_needs_admin(
                                week_start=week_start, today=today
                            ),
                        }
                    )
            week_start -= timedelta(weeks=1)

    return {
        "box_id": box.pk,
        "reference_date": today.isoformat(),
        "range_start_week": range_start_week.isoformat() if range_start_week else None,
        "range_end_week": previous_week_start.isoformat(),
        "current_week": current_week,
        "missing_weeks": missing_weeks,
    }
