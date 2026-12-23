"""Read-only plausibility checks for ``check_data_health`` (warnings only).

A plausibility check is not an invariant: it flags rows worth a look and never
changes the exit code. Same rules as the other check modules: reads only,
SQL-side filtering, a bounded number of queries, bounded examples.
"""

from collections import defaultdict
from datetime import date, timedelta

from django.db import connection
from django.db.models import Q
from django.utils import timezone

from apps.audit.expressions import AuditBoxId
from apps.audit.models import AuditLog
from apps.measurements.models import BiologicalMeasurement

from .data_health import WARNING, _finish
from .models import Box
from .weekly_planning import TRANSITIONS, _transition_local_date

# Warning threshold, in missing weeks between two consecutive weekly records.
DEFAULT_RECORD_GAP_WEEKS = 8

# Breakdown buckets, in missing weeks: (label, lowest, highest or None).
RECORD_GAP_BUCKETS = (
    ("4-7", 4, 7),
    ("8-12", 8, 12),
    ("13-26", 13, 26),
    (">26", 27, None),
)


def _record_gaps(organization_id, min_missing_weeks):
    """Gaps of at least ``min_missing_weeks`` between consecutive weekly records.

    Records are the canonical weekly-slot records (the box creation bonus
    record is excluded, like in weekly planning). One query; LAG runs in SQL
    on both SQLite and PostgreSQL, and only gap rows come back.
    """
    measurement_table = BiologicalMeasurement._meta.db_table
    box_table = Box._meta.db_table
    if connection.vendor == "postgresql":
        days = "(r.week_start - r.previous_week)"
    else:
        days = "CAST(julianday(r.week_start) - julianday(r.previous_week) AS INTEGER)"
    org_clause = ""
    params = [BiologicalMeasurement.Origin.BOX_CREATION.value]
    if organization_id is not None:
        org_clause = " AND b.organization_id = %s"
        params.append(organization_id)
    # A gap of N missing weeks spans (N + 1) * 7 days between the two Mondays.
    params.append((min_missing_weeks + 1) * 7)
    sql = f"""
        WITH r AS (
            SELECT m.box_id, b.organization_id, b.status, m.week_start,
                   LAG(m.week_start) OVER (
                       PARTITION BY m.box_id ORDER BY m.week_start
                   ) AS previous_week
            FROM {measurement_table} m
            JOIN {box_table} b ON b.id = m.box_id
            WHERE m.duplicate_of_id IS NULL AND m.origin <> %s{org_clause}
        )
        SELECT r.box_id, r.organization_id, r.status, r.previous_week,
               r.week_start, {days} AS gap_days
        FROM r
        WHERE r.previous_week IS NOT NULL AND {days} >= %s
        ORDER BY r.box_id, r.week_start
    """
    with connection.cursor() as cursor:
        cursor.execute(sql, params)
        rows = cursor.fetchall()
    gaps = []
    for box_id, organization, status, previous_week, week_start, gap_days in rows:
        gaps.append(
            {
                "box_id": box_id,
                "organization_id": organization,
                "status": status,
                "previous_week": _as_date(previous_week),
                "week_start": _as_date(week_start),
                "missing_weeks": gap_days // 7 - 1,
            }
        )
    return gaps


def _as_date(value):
    # SQLite returns the raw ISO text of a date column from a raw cursor.
    if isinstance(value, str):
        return date.fromisoformat(value)
    return value


def _lifecycle_transitions(gaps):
    """Lifecycle audit transitions of the gap boxes, newest first, in one query.

    Same evidence as weekly planning: the ``transition`` of same-institution
    box audits, dated by the local day of ``created_at``.
    """
    box_ids = sorted({gap["box_id"] for gap in gaps})
    organization_by_box = {gap["box_id"]: gap["organization_id"] for gap in gaps}
    transitions = defaultdict(list)
    if not box_ids:
        return transitions
    rows = (
        AuditLog.objects.filter(
            metadata__transition__in=tuple(TRANSITIONS),
        )
        .filter(
            Q(object_type="box", action=AuditLog.Action.UPDATE)
            | Q(
                object_type="box_donation_proposal",
                action__in=(AuditLog.Action.TRANSFER, AuditLog.Action.ARCHIVE),
            )
        )
        .annotate(audited_box_id=AuditBoxId("metadata"))
        .filter(audited_box_id__in=box_ids)
        .order_by("-created_at", "-pk")
        .values_list(
            "audited_box_id",
            "organization_id",
            "metadata__transition",
            "metadata__handed_over_on",
            "created_at",
        )
    )
    tz = timezone.get_default_timezone()
    for box_id, organization_id, transition, handed_over_on, created_at in rows:
        if organization_by_box.get(box_id) != organization_id:
            continue
        transitions[box_id].append(
            (
                _transition_local_date(transition, handed_over_on, created_at, tz),
                TRANSITIONS[transition],
            )
        )
    return transitions


def _active_through(status, transitions, first_day, end_day):
    """Whether the box was active on every day of [first_day, end_day).

    Rolls back the later lifecycle transitions from the current status, like
    weekly planning; a transition inside the range, or an inconsistent
    sequence, does not establish activity.
    """
    for changed_on, (before, after) in transitions:
        if changed_on < first_day:
            break
        if changed_on < end_day or status != after:
            return False
        status = before
    return status == Box.Status.ACTIVE


def active_record_gaps(organization_id, min_missing_weeks):
    """Record gaps during which the box was active for the whole gap."""
    gaps = _record_gaps(organization_id, min_missing_weeks)
    transitions = _lifecycle_transitions(gaps)
    return [
        gap
        for gap in gaps
        if _active_through(
            gap["status"],
            transitions.get(gap["box_id"], ()),
            gap["previous_week"] + timedelta(weeks=1),
            gap["week_start"],
        )
    ]


def record_gap_buckets(organization_id):
    """Counts of active record gaps per bucket of missing weeks."""
    counts = {label: 0 for label, _, _ in RECORD_GAP_BUCKETS}
    lowest = RECORD_GAP_BUCKETS[0][1]
    for gap in active_record_gaps(organization_id, lowest):
        for label, low, high in RECORD_GAP_BUCKETS:
            if gap["missing_weeks"] >= low and (
                high is None or gap["missing_weeks"] <= high
            ):
                counts[label] += 1
                break
    return counts


def check_weekly_record_gap(*, organization_id, example_limit, min_missing_weeks):
    """Warning: long gaps between consecutive weekly records of an active box.

    Unit: one gap between two consecutive canonical weekly records (the box
    creation bonus record excluded) with at least ``min_missing_weeks`` missing
    ISO weeks, while the box was active for the whole gap. Activity comes from
    the lifecycle audit transitions, as in weekly planning, never from the
    current status alone. A plausibility signal, not an invariant.
    """
    gaps = active_record_gaps(organization_id, min_missing_weeks)
    examples = [
        {
            "box_id": gap["box_id"],
            "after_week": gap["previous_week"].isoformat(),
            "before_week": gap["week_start"].isoformat(),
            "missing_weeks": gap["missing_weeks"],
        }
        for gap in gaps[:example_limit]
    ]
    return _finish(
        "weekly_record_gap",
        len(gaps),
        examples,
        extra={"min_missing_weeks": min_missing_weeks},
        severity=WARNING,
    )
