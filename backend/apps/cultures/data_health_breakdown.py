"""Read-only category counts for ``check_data_health --breakdown``.

Counts only, never values, names or notes: each dimension maps a category (a
fixed label, a month ``YYYY-MM`` or an ISO week Monday) to a number of rows.
Every dimension is one grouped SQL query (or a fold of a check's own bounded
result rows), run inside the caller's read-only snapshot.
"""

from collections import Counter

from django.db.models import Case, Count, Exists, F, OuterRef, Q, Value, When
from django.db.models.functions import TruncMonth

from apps.measurements.models import BiologicalMeasurement

from .data_health import _boxes
from .data_health_history import movements_without_audit, weekly_candidate_groups
from .data_health_plausibility import record_gap_buckets
from .models import Box, BoxLocation, BoxMovement


def _month(value):
    return "unknown" if value is None else f"{value:%Y-%m}"


def _counts(rows, key):
    """Fold grouped rows ``{..., "n": count}`` into ``{category: count}``."""
    counter = Counter()
    for row in rows:
        counter[key(row)] += row["n"]
    return dict(sorted(counter.items()))


def _by_month(qs, field_name):
    rows = (
        qs.annotate(month=TruncMonth(field_name))
        .values("month")
        .annotate(n=Count("pk"))
        .order_by()
    )
    return _counts(rows, lambda row: _month(row["month"]))


def _non_positive_periods(organization_id):
    qs = BoxLocation.objects.filter(ends_at__isnull=False, ends_at__lte=F("starts_at"))
    if organization_id is not None:
        qs = qs.filter(box__organization_id=organization_id)
    rows = list(
        qs.annotate(
            length=Case(
                When(ends_at=F("starts_at"), then=Value("zero")),
                default=Value("negative"),
            ),
            linked=Exists(
                BoxMovement.objects.filter(
                    Q(origin_location_id=OuterRef("pk"))
                    | Q(destination_location_id=OuterRef("pk"))
                )
            ),
            movement_at_start=Exists(
                BoxMovement.objects.filter(
                    box_id=OuterRef("box_id"), moved_at=OuterRef("starts_at")
                )
            ),
            month=TruncMonth("starts_at"),
        )
        .values("length", "linked", "movement_at_start", "month")
        .annotate(n=Count("pk"))
        .order_by()
    )
    return {
        "by_length": _counts(rows, lambda row: row["length"]),
        "by_movement_link": _counts(
            rows, lambda row: "linked" if row["linked"] else "unlinked"
        ),
        "by_movement_at_start": _counts(
            rows,
            lambda row: (
                "movement_at_start"
                if row["movement_at_start"]
                else "no_movement_at_start"
            ),
        ),
        "by_start_month": _counts(rows, lambda row: _month(row["month"])),
    }


def _inactive_with_location(organization_id):
    open_period = BoxLocation.objects.filter(
        box_id=OuterRef("pk"), ends_at__isnull=True, end_date_unknown=False
    )
    boxes = _boxes(organization_id).filter(status=Box.Status.INACTIVE)
    by_kind = (
        boxes.annotate(has_open=Exists(open_period))
        .annotate(
            kind=Case(
                When(
                    thermal_zone__isnull=False,
                    has_open=True,
                    then=Value("pointer_and_open_period"),
                ),
                When(thermal_zone__isnull=False, then=Value("pointer_only")),
                When(has_open=True, then=Value("open_period_only")),
                default=Value(""),
            )
        )
        .exclude(kind="")
        .values("kind")
        .annotate(n=Count("pk"))
        .order_by()
    )
    periods = BoxLocation.objects.filter(
        box__status=Box.Status.INACTIVE, ends_at__isnull=True, end_date_unknown=False
    )
    if organization_id is not None:
        periods = periods.filter(box__organization_id=organization_id)
    return {
        "by_kind": _counts(by_kind, lambda row: row["kind"]),
        "open_period_by_start_month": _by_month(periods, "starts_at"),
    }


def _weekly_candidates(organization_id):
    groups = list(weekly_candidate_groups(organization_id))
    weeks = Counter(group["week"].isoformat() for group in groups)
    mixes = Counter(
        "with_ordinary" if group["classified"] else "unclassified_only"
        for group in groups
    )
    return {"by_week": dict(sorted(weeks.items())), "by_kind_mix": dict(mixes)}


def _unclassified(organization_id):
    qs = BoxMovement.objects.filter(kind=BoxMovement.Kind.UNCLASSIFIED)
    if organization_id is not None:
        qs = qs.filter(box__organization_id=organization_id)
    return {"by_moved_at_month": _by_month(qs, "moved_at")}


def _movement_without_audit(organization_id):
    qs = movements_without_audit(organization_id)
    by_kind = qs.values("kind").annotate(n=Count("pk")).order_by()
    classified = qs.exclude(kind=BoxMovement.Kind.UNCLASSIFIED)
    return {
        "by_kind": _counts(by_kind, lambda row: row["kind"]),
        "classified_by_moved_at_month": _by_month(classified, "moved_at"),
    }


def _null_strobila(organization_id):
    qs = BiologicalMeasurement.objects.filter(strobila_count__isnull=True)
    if organization_id is not None:
        qs = qs.filter(box__organization_id=organization_id)
    rows = qs.values("origin").annotate(n=Count("pk")).order_by()
    return {"null_strobila_by_origin": _counts(rows, lambda row: row["origin"])}


def data_health_breakdown(*, organization_id):
    """Category counts per check family, scoped like the checks themselves."""
    return {
        "non_positive_location_period": _non_positive_periods(organization_id),
        "inactive_with_location": _inactive_with_location(organization_id),
        "weekly_movement_candidates": _weekly_candidates(organization_id),
        "unclassified_movements": _unclassified(organization_id),
        "movement_without_audit": _movement_without_audit(organization_id),
        "measurement_null_vs_zero": _null_strobila(organization_id),
        "weekly_record_gap": {"by_missing_weeks": record_gap_buckets(organization_id)},
    }
