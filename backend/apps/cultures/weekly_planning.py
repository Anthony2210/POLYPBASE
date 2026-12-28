"""Weekly record status for the active Overview inventory."""

from bisect import bisect_right
from collections import defaultdict
from datetime import date, datetime, time, timedelta

from django.db.models import Exists, OuterRef, Q
from django.utils import timezone

from apps.audit.box_lookup import DONATION_LIFECYCLE_AUDIT_FILTER
from apps.audit.expressions import AuditBoxId
from apps.audit.models import AuditLog
from apps.measurements.models import BiologicalMeasurement

from .box_history import _aware_audit_datetime, effective_box_audits
from .inactive_status_receipts import EVENT as STATUS_REPAIR_EVENT
from .inactive_status_receipts import repaired_last_tracked_on
from .models import Box, BoxPlannedWeekdayChange

_ORDINARY_TRANSITIONS = {
    "active->inactive": (Box.Status.ACTIVE, Box.Status.INACTIVE),
    "inactive->active": (Box.Status.INACTIVE, Box.Status.ACTIVE),
    "pending_review->active": (Box.Status.PENDING_REVIEW, Box.Status.ACTIVE),
    "pending_review->inactive": (Box.Status.PENDING_REVIEW, Box.Status.INACTIVE),
}
TRANSITIONS = {
    **_ORDINARY_TRANSITIONS,
    # From handover the Box is out of the institution; cancelling or marking
    # "not received" after handover returns it active.
    "active->transferred": (Box.Status.ACTIVE, Box.Status.TRANSFERRED),
    "transferred->active": (Box.Status.TRANSFERRED, Box.Status.ACTIVE),
}
# Transitions that start an active period: an earlier one cannot add a miss.
_REACTIVATIONS = frozenset(
    {TRANSITIONS["inactive->active"], TRANSITIONS["transferred->active"]}
)


def _week_id(monday):
    year, week, _ = monday.isocalendar()
    return f"{year:04d}-W{week:02d}"


LIFECYCLE_AUDIT_FILTER = (
    Q(object_type="box", action=AuditLog.Action.UPDATE)
    & (
        Q(metadata__transition__in=tuple(_ORDINARY_TRANSITIONS))
        | Q(metadata__event=STATUS_REPAIR_EVENT)
    )
) | DONATION_LIFECYCLE_AUDIT_FILTER


def effective_transition_days(audits_by_box, *, tz, since=None, today=None):
    """Project scoped lifecycle days newest first, keeping legacy audit dates."""
    transitions = {}
    for box_id, audits in audits_by_box.items():
        dated = []
        for audit in effective_box_audits(audits, box_id=box_id):
            transition = audit.metadata.get("transition")
            if not isinstance(transition, str) or transition not in TRANSITIONS:
                continue
            at = audit.created_at
            if getattr(audit, "is_status_repair_overlay", False):
                at = _aware_audit_datetime(audit.metadata.get("changed_at")) or at
            last = repaired_last_tracked_on(audit)
            day = (
                last + timedelta(days=1)
                if last is not None
                else timezone.localdate(at, tz)
            )
            if transition == "active->transferred":
                handed_over_on = audit.metadata.get("handed_over_on")
                if isinstance(handed_over_on, str):
                    try:
                        day = date.fromisoformat(handed_over_on)
                    except ValueError:
                        pass
            # Current status is already inactive when today is the last tracked day.
            if (since is None or day >= since) and (
                today is None or day <= today or last == today
            ):
                dated.append((day, at, audit.pk, TRANSITIONS[transition]))
        transitions[box_id] = [
            (day, transition) for day, _, _, transition in sorted(dated, reverse=True)
        ]
    return transitions


def _recent_transitions(*, organization_id, box_ids, since, today, tz):
    queryset = (
        AuditLog.objects.filter(LIFECYCLE_AUDIT_FILTER, organization_id=organization_id)
        .alias(box_identity=AuditBoxId("metadata"))
        .filter(box_identity__in=box_ids)
    )
    window = Q(
        created_at__lt=datetime.combine(today + timedelta(days=1), time.min, tzinfo=tz)
    )
    if since is not None:
        window &= Q(created_at__gte=datetime.combine(since, time.min, tzinfo=tz))
    # A receipt is written later than the event it replaces, and the original
    # can predate the window. Widen only for candidate boxes with a receipt.
    repaired_box_ids = (
        queryset.filter(metadata__event=STATUS_REPAIR_EVENT)
        .annotate(repaired_box_id=AuditBoxId("metadata"))
        .order_by()
        .values("repaired_box_id")
    )
    rows = queryset.filter(window | Q(box_identity__in=repaired_box_ids)).order_by()
    audits_by_box = defaultdict(list)
    for audit in rows.only(
        "metadata", "created_at", "organization_id", "object_type", "action"
    ):
        box_id = audit.metadata.get("box_id")
        if type(box_id) is int:
            audits_by_box[box_id].append(audit)
    return effective_transition_days(audits_by_box, tz=tz, since=since, today=today)


def first_eligible_day(box):
    """Return the first day a box can incur a weekly record obligation.

    No record is expected before the box entry date (``entered_on``), nor before
    its creation date (``created_on``). When ``entered_on`` is empty, fall back
    to ``created_on``.
    """
    entered_on = getattr(box, "entered_on", None)
    if entered_on is None:
        return box.created_on
    return max(box.created_on, entered_on)


def _was_active(
    box,
    planned_date,
    transitions,
    *,
    start_date=None,
    current_status=Box.Status.ACTIVE,
):
    first_day = first_eligible_day(box) if start_date is None else start_date
    if first_day > planned_date:
        return False
    # Roll back later lifecycle transitions from the known current state. Use
    # the end of the planned local day; that day's changes have taken effect.
    status = current_status
    for changed_on, (before, after) in transitions:
        if changed_on <= planned_date:
            break
        if status != after:
            return False  # Inconsistent lifecycle evidence cannot prove a miss.
        if (before, after) in _REACTIVATIONS:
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
    queryset = BoxPlannedWeekdayChange.objects.filter(box_id__in=box_ids)
    if since is not None:
        queryset = queryset.filter(effective_at__gte=_window_start(since, tz))
    else:
        queryset = queryset.filter(effective_at__isnull=False)
    rows = queryset.order_by("effective_at", "pk").values_list(
        "box_id", "effective_at", "previous_weekday"
    )
    for box_id, effective_at, previous_weekday in rows:
        changes[box_id].append((timezone.localdate(effective_at, tz), previous_weekday))
    return changes


def _weekday_in_force(box, day, changes, *, change_dates=None):
    """Return the planned weekday in force at the end of the local ``day``.

    Roll back from the current value: the first change dated after ``day``
    replaced the value that was in force then (DM-026).
    """
    if change_dates is not None:
        index = bisect_right(change_dates, day)
        return changes[index][1] if index < len(changes) else box.planned_weekday
    for changed_on, previous_weekday in changes:
        if changed_on > day:
            return previous_weekday
    return box.planned_weekday


def _week_obligation_days(
    box,
    week_start,
    changes,
    *,
    start_date,
    end_exclusive,
    change_dates=None,
):
    """Return days D of ``week_start`` with a planned-weekday obligation (DM-026)."""
    days = []
    for offset in range(7):
        day = week_start + timedelta(days=offset)
        if not start_date <= day < end_exclusive:
            continue
        if (
            _weekday_in_force(box, day, changes, change_dates=change_dates)
            == day.isoweekday()
        ):
            days.append(day)
    return days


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
            for day in _week_obligation_days(
                box,
                week,
                box_changes,
                start_date=first_eligible_day(box),
                end_exclusive=today,
            ):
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
