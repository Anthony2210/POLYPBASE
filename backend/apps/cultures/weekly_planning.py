"""Weekly record status for the active Overview inventory."""

from collections import defaultdict
from datetime import datetime, time, timedelta

from django.db.models import Exists, OuterRef
from django.utils import timezone

from apps.audit.box_lookup import box_audits
from apps.audit.models import AuditLog
from apps.measurements.models import BiologicalMeasurement

from .models import Box, BoxPlannedWeekdayChange

TRANSITIONS = {
    "active->inactive": (Box.Status.ACTIVE, Box.Status.INACTIVE),
    "inactive->active": (Box.Status.INACTIVE, Box.Status.ACTIVE),
    "pending_review->active": (Box.Status.PENDING_REVIEW, Box.Status.ACTIVE),
    "pending_review->inactive": (Box.Status.PENDING_REVIEW, Box.Status.INACTIVE),
}


def _week_id(monday):
    year, week, _ = monday.isocalendar()
    return f"{year:04d}-W{week:02d}"


def _recent_transitions(*, organization_id, box_ids, since, today, tz):
    transitions = defaultdict(list)
    rows = (
        box_audits(organization_id=organization_id, box_ids=box_ids)
        .filter(
            action=AuditLog.Action.UPDATE,
            metadata__transition__in=tuple(TRANSITIONS),
            created_at__gte=datetime.combine(since, time.min, tzinfo=tz),
            created_at__lt=datetime.combine(
                today + timedelta(days=1), time.min, tzinfo=tz
            ),
        )
        .order_by("-created_at", "-pk")
        .values_list("metadata__box_id", "metadata__transition", "created_at")
    )
    for box_id, transition, created_at in rows:
        transitions[box_id].append(
            (timezone.localdate(created_at, tz), TRANSITIONS[transition])
        )
    return transitions


def _was_active(box, planned_date, transitions):
    if box.created_on > planned_date:
        return False
    # Roll back later lifecycle transitions from the known current state. Use
    # the end of the planned local day; that day's changes have taken effect.
    status = Box.Status.ACTIVE
    for changed_on, (before, after) in transitions:
        if changed_on <= planned_date:
            break
        if status != after:
            return False  # Inconsistent lifecycle evidence cannot prove a miss.
        if (before, after) == TRANSITIONS["inactive->active"]:
            return False  # An earlier active period cannot contribute a miss.
        status = before
    return status == Box.Status.ACTIVE


def _window_start(previous, tz):
    return datetime.combine(previous, time.min, tzinfo=tz)


def weekly_record_annotations(today, tz=None):
    """Probe the canonical box/week index without loading the chart history."""
    tz = tz or timezone.get_default_timezone()
    current = BiologicalMeasurement.week_start_for(today)
    previous = current - timedelta(weeks=1)
    # Bonus initial counts never complete a week; only regular records do.
    measurements = BiologicalMeasurement.objects.weekly_slot().filter(
        box_id=OuterRef("pk"), measured_on__lte=today
    )
    return {
        "recorded_current_week": Exists(measurements.filter(week_start=current)),
        "recorded_previous_week": Exists(measurements.filter(week_start=previous)),
        # Only these boxes need their dated weekday changes loaded.
        "planned_weekday_changed_recently": Exists(
            BoxPlannedWeekdayChange.objects.filter(
                box_id=OuterRef("pk"), effective_at__gte=_window_start(previous, tz)
            )
        ),
    }


def _recent_weekday_changes(*, box_ids, since, tz):
    changes = defaultdict(list)
    rows = (
        BoxPlannedWeekdayChange.objects.filter(
            box_id__in=box_ids, effective_at__gte=_window_start(since, tz)
        )
        .order_by("effective_at", "pk")
        .values_list("box_id", "effective_at", "previous_weekday")
    )
    for box_id, effective_at, previous_weekday in rows:
        changes[box_id].append((timezone.localdate(effective_at, tz), previous_weekday))
    return changes


def _weekday_in_force(box, day, changes):
    """Return the planned weekday in force at the end of the local ``day``.

    Roll back from the current value: the first change dated after ``day``
    replaced the value that was in force then (DM-026).
    """
    for changed_on, previous_weekday in changes:
        if changed_on > day:
            return previous_weekday
    return box.planned_weekday


def overview_weekly_status(*, boxes, organization_ids, today, tz):
    """Return status and counters for scoped, active boxes annotated with weekly records.

    A day D of a week is an obligation when the weekday in force at the end of
    D was D's weekday. A week is missed once an obligation deadline has passed
    with no ordinary record that week, while the box was active (DM-026).
    """
    current = BiologicalMeasurement.week_start_for(today)
    previous = current - timedelta(weeks=1)

    changed = [box.pk for box in boxes if box.planned_weekday_changed_recently]
    changes = (
        _recent_weekday_changes(box_ids=changed, since=previous, tz=tz)
        if changed
        else {}
    )

    candidates = defaultdict(list)
    for box in boxes:
        box_changes = changes.get(box.pk, ())
        for week, recorded in (
            (current, box.recorded_current_week),
            (previous, box.recorded_previous_week),
        ):
            if recorded:
                continue
            for offset in range(7):
                day = week + timedelta(days=offset)
                if not box.created_on <= day < today:
                    continue
                if _weekday_in_force(box, day, box_changes) == day.isoweekday():
                    candidates[box.pk].append((week, day))

    transitions = {}
    if candidates:
        (organization_id,) = organization_ids
        transitions = _recent_transitions(
            organization_id=organization_id,
            box_ids=candidates,
            since=previous,
            today=today,
            tz=tz,
        )
    counters = {"to_record": 0, "done": 0, "anomalies": 0}
    per_box = {}
    for box in boxes:
        missed = []
        for week, planned_date in candidates.get(box.pk, ()):
            if week not in missed and _was_active(
                box, planned_date, transitions.get(box.pk, ())
            ):
                missed.append(week)
        counters["anomalies"] += len(missed)
        if box.recorded_current_week:
            counters["done"] += 1
        if box.planned_weekday is None and current not in missed:
            status = "no_day"
        elif box.recorded_current_week:
            status = "recorded"
        elif box.planned_weekday == today.isoweekday():
            status = "due_today"
            counters["to_record"] += 1
        elif current in missed:
            # Also with no current day: clearing it keeps a due anomaly.
            status = "missed"
        else:
            status = "upcoming"
        per_box[box.pk] = {
            "weekly_status": status,
            "recorded_current_week": box.recorded_current_week,
            "missed_weeks": [_week_id(week) for week in missed],
        }

    return per_box, {
        "reference_date": today.isoformat(),
        "current_week": _week_id(current),
        "previous_week": _week_id(previous),
        "counters": counters,
    }
