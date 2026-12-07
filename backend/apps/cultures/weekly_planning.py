"""Weekly record status for the active Overview inventory."""

from collections import defaultdict
from datetime import datetime, time, timedelta

from django.db.models import Exists, OuterRef
from django.utils import timezone

from apps.audit.box_lookup import box_audits
from apps.audit.models import AuditLog
from apps.measurements.models import BiologicalMeasurement

from .models import Box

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


def weekly_record_annotations(today):
    """Probe the canonical box/week index without loading the chart history."""
    current = BiologicalMeasurement.week_start_for(today)
    # Bonus initial counts never complete a week; only regular records do.
    measurements = BiologicalMeasurement.objects.weekly_slot().filter(
        box_id=OuterRef("pk"), measured_on__lte=today
    )
    return {
        "recorded_current_week": Exists(measurements.filter(week_start=current)),
        "recorded_previous_week": Exists(
            measurements.filter(week_start=current - timedelta(weeks=1))
        ),
    }


def overview_weekly_status(*, boxes, organization_ids, today, tz):
    """Return status and counters for scoped, active boxes annotated with weekly records."""
    current = BiologicalMeasurement.week_start_for(today)
    previous = current - timedelta(weeks=1)

    candidates = defaultdict(list)
    for box in boxes:
        if box.planned_weekday is None:
            continue
        for week, recorded in (
            (current, box.recorded_current_week),
            (previous, box.recorded_previous_week),
        ):
            planned_date = week + timedelta(days=box.planned_weekday - 1)
            if box.created_on <= planned_date < today and not recorded:
                candidates[box.pk].append((week, planned_date))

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
        missed = [
            week
            for week, planned_date in candidates.get(box.pk, ())
            if _was_active(box, planned_date, transitions.get(box.pk, ()))
        ]
        counters["anomalies"] += len(missed)
        if box.recorded_current_week:
            counters["done"] += 1
        if box.planned_weekday is None:
            status = "no_day"
        elif box.recorded_current_week:
            status = "recorded"
        elif box.planned_weekday == today.isoweekday():
            status = "due_today"
            counters["to_record"] += 1
        elif current in missed:
            status = "missed"
        else:
            status = "upcoming"
        per_box[box.pk] = {
            "weekly_status": status,
            "recorded_current_week": box.recorded_current_week,
            "missed_weeks": [_week_id(week) for week in missed],
        }

    return per_box, {
        "current_week": _week_id(current),
        "previous_week": _week_id(previous),
        "counters": counters,
    }
