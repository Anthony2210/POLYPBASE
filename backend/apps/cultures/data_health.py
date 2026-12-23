"""Read-only data health checks for the nightly ``check_data_health`` command.

This module holds the engine (``run_data_health``), the box, location and graph
checks; ``data_health_history`` holds the movement, measurement, cross-reference
and audit checks, and ``apps.taxonomy.data_health`` the strain identity checks.

Every check comes from an existing source, never from a new business rule:

- the ``diagnose_*`` / ``check_*`` management commands and their diagnostic
  modules (``location_history_diagnostics``, ``movement_week_diagnostics``,
  ``taxonomy.diagnostics``);
- model constraints and ``clean()`` rules;
- ``docs/DECISIONS.md`` and ``docs/reference``.

The checks only issue ORM reads (plus standard-SQL SELECTs for graph cycle
detection and JSON audit reference extraction). They run inside the shared
read-only snapshot of ``read_only_snapshot``: on
PostgreSQL an outermost call uses one REPEATABLE READ, READ ONLY transaction, so
an accidental write fails in the database. All aggregations are done in SQL;
no check loops over a full table in Python. Each check reports a count and at
most ``example_limit`` example ids, never names or free text, so the output can
be emailed safely.

Each check has a severity. An ``error`` check with a non-zero count fails the
run (exit code 1). A ``warning`` check is reported the same way but never
changes the exit code: it covers documented legacy rows that are never
reclassified afterwards (movements of unknown provenance written before kinds
existed) and plausibility signals that are not invariants.
"""

from dataclasses import dataclass, field
from datetime import datetime, timezone as dt_timezone
from functools import partial

from django.db import connection
from django.db.models import Count, Exists, F, OuterRef, Q
from django.db.models.functions import Coalesce

from .read_only_snapshot import read_only_snapshot
from .models import (
    Box,
    BoxLineage,
    BoxLocation,
    BoxOwnershipEpisode,
    GlobalBoxIdentity,
    PortableLineageEdge,
)

SCHEMA_VERSION = 1

DEFAULT_EXAMPLE_LIMIT = 10

ERROR = "error"
WARNING = "warning"

_OPEN_PERIOD_FILTER = Q(
    locations__ends_at__isnull=True, locations__end_date_unknown=False
)

# Coalesce bound for "open end" in overlap comparisons; far enough to compare
# greater than any stored instant on both SQLite and PostgreSQL.
_FAR_FUTURE = datetime(9999, 12, 31, 23, 59, 59, tzinfo=dt_timezone.utc)


@dataclass(frozen=True)
class CheckResult:
    name: str
    count: int
    examples: tuple
    # Optional per-check extras (for example a count of malformed values that
    # were skipped), merged into the JSON entry after the common keys.
    extra: dict = field(default_factory=dict)
    # ERROR fails the run; WARNING is reported but never changes the exit code.
    severity: str = ERROR

    @property
    def ok(self):
        return self.count == 0

    @property
    def failing(self):
        return not self.ok and self.severity == ERROR

    @property
    def warning(self):
        return not self.ok and self.severity == WARNING

    def to_dict(self):
        return {
            "name": self.name,
            "severity": self.severity,
            "ok": self.ok,
            "count": self.count,
            "examples": list(self.examples),
            **self.extra,
        }


def _finish(name, count, examples, extra=None, severity=ERROR):
    return CheckResult(
        name=name,
        count=count,
        examples=tuple(examples),
        extra=extra or {},
        severity=severity,
    )


def _ids(name, qs, example_limit, severity=ERROR):
    """Count and example ids of a queryset of offending rows, bounded in SQL."""
    return _finish(
        name,
        qs.count(),
        qs.order_by("pk").values_list("pk", flat=True)[:example_limit],
        severity=severity,
    )


def _boxes(organization_id):
    qs = Box.objects.all()
    if organization_id is not None:
        qs = qs.filter(organization_id=organization_id)
    return qs


def check_active_box_without_location(*, organization_id, example_limit):
    """Active boxes with no current zone and no open period.

    Source: boxes-lifecycle (creation and reactivation require an active zone in
    the institution; deactivation releases the pointer) and the location
    diagnostic CURRENT_POINTER_MISMATCH. The documented pending_review -> active
    review exception stays reportable on purpose.
    """
    qs = (
        _boxes(organization_id)
        .filter(
            status=Box.Status.ACTIVE,
            thermal_zone__isnull=True,
        )
        .annotate(open_periods=Count("locations", filter=_OPEN_PERIOD_FILTER))
        .filter(open_periods=0)
    )
    return _ids("active_box_without_location", qs, example_limit)


def _pointer_base(organization_id):
    return _boxes(organization_id).annotate(
        open_periods=Count("locations", filter=_OPEN_PERIOD_FILTER),
    )


def check_box_location_pointer_inconsistency(*, organization_id, example_limit):
    """Current zone pointer inconsistent with open periods or box status.

    Source: movement_week_diagnostics.current_pointer_inconsistencies and the
    location diagnostic CURRENT_POINTER_MISMATCH / INACTIVE_WITH_CURRENT_LOCATION.

    Unit: one affected box, counted identically with and without
    --organization-id; a box matching several variants is counted once and
    lists every matching issue.
    """
    base = _pointer_base(organization_id).annotate(
        open_pointer=Exists(
            BoxLocation.objects.filter(
                box_id=OuterRef("pk"),
                ends_at__isnull=True,
                end_date_unknown=False,
                thermal_zone_id=OuterRef("thermal_zone_id"),
            )
        )
    )
    qs = base.filter(
        Q(thermal_zone__isnull=True, open_periods__gt=0)
        | Q(thermal_zone__isnull=False, open_periods=0)
        | Q(thermal_zone__isnull=False, open_periods__gt=0, open_pointer=False)
        | (
            Q(status__in=(Box.Status.INACTIVE, Box.Status.TRANSFERRED))
            & (Q(thermal_zone__isnull=False) | Q(open_periods__gt=0))
        )
    )
    count = qs.count()
    examples = []
    for row in qs.order_by("pk").values(
        "pk", "status", "thermal_zone_id", "open_periods", "open_pointer"
    )[:example_limit]:
        issues = []
        if row["thermal_zone_id"] is None and row["open_periods"] > 0:
            issues.append("open_period_without_pointer")
        if row["thermal_zone_id"] is not None and row["open_periods"] == 0:
            issues.append("pointer_without_open_period")
        if (
            row["thermal_zone_id"] is not None
            and row["open_periods"] > 0
            and not row["open_pointer"]
        ):
            issues.append("pointer_differs_from_open_periods")
        if row["status"] == Box.Status.INACTIVE and (
            row["thermal_zone_id"] is not None or row["open_periods"] > 0
        ):
            issues.append("inactive_with_location")
        if row["status"] == Box.Status.TRANSFERRED and (
            row["thermal_zone_id"] is not None or row["open_periods"] > 0
        ):
            issues.append("transferred_with_location")
        examples.append({"id": row["pk"], "issues": issues})
    return _finish("box_location_pointer_inconsistency", count, examples)


def check_multiple_open_periods(*, organization_id, example_limit):
    """Boxes with more than one open location period.

    Source: location diagnostic MULTIPLE_OPEN_PERIODS.
    """
    qs = _pointer_base(organization_id).filter(open_periods__gt=1)
    return _ids("multiple_open_periods", qs, example_limit)


def check_overlapping_location_periods(*, organization_id, example_limit):
    """Location periods covering a common instant (known ends only).

    Source: location diagnostic OVERLAPPING_PERIODS. Periods with an unknown end
    or a non-positive duration are reported by their own checks instead.
    """
    sibling = (
        BoxLocation.objects.filter(box_id=OuterRef("box_id"))
        .exclude(pk=OuterRef("pk"))
        .exclude(end_date_unknown=True)
        .exclude(ends_at__lte=F("starts_at"))
        .filter(starts_at__lt=Coalesce(OuterRef("ends_at"), _FAR_FUTURE))
        .filter(Q(ends_at__gt=OuterRef("starts_at")) | Q(ends_at__isnull=True))
    )
    qs = BoxLocation.objects.exclude(end_date_unknown=True).exclude(
        ends_at__lte=F("starts_at")
    )
    if organization_id is not None:
        qs = qs.filter(box__organization_id=organization_id)
    qs = qs.annotate(has_overlap=Exists(sibling)).filter(has_overlap=True)
    return _ids("overlapping_location_periods", qs, example_limit)


def check_non_positive_location_period(*, organization_id, example_limit):
    """Closed periods ending at or before their start.

    Source: location diagnostic NON_POSITIVE_DURATION and BoxLocation.clean
    ("the end date must be after the start date"); no database CHECK covers it.
    """
    qs = BoxLocation.objects.filter(ends_at__isnull=False, ends_at__lte=F("starts_at"))
    if organization_id is not None:
        qs = qs.filter(box__organization_id=organization_id)
    return _ids("non_positive_location_period", qs, example_limit)


def _cycle_query(table, from_column, to_column, organization_id, org_join_sql):
    """Distinct start nodes of cycles in a directed edge table, in standard SQL.

    Both SQLite and PostgreSQL support WITH RECURSIVE and LIKE; the walk never
    revisits a node (path guard) and stops when it returns to its start.
    """
    params = []
    org_clause = ""
    if organization_id is not None:
        org_clause = f" AND {org_join_sql}"
        params.append(organization_id)
    # CAST(... AS TEXT): PostgreSQL has no text || bigint operator, and the
    # path guard concatenates integer ids into a text path.
    sql = f"""
        WITH RECURSIVE walk(start_id, node_id, path, depth) AS (
            SELECT e.{to_column}, e.{from_column},
                   '/' || CAST(e.{to_column} AS TEXT) || '/'
                       || CAST(e.{from_column} AS TEXT) || '/', 1
            FROM {table} e
            WHERE e.{from_column} IS NOT NULL{org_clause}
            UNION ALL
            SELECT w.start_id, e.{from_column},
                   w.path || CAST(e.{from_column} AS TEXT) || '/', w.depth + 1
            FROM walk w
            JOIN {table} e ON e.{to_column} = w.node_id
            WHERE w.depth < 100000
              AND w.node_id <> w.start_id
              AND (
                w.path NOT LIKE '%%/' || CAST(e.{from_column} AS TEXT) || '/%%'
                OR e.{from_column} = w.start_id
              )
        )
        SELECT DISTINCT start_id FROM walk WHERE node_id = start_id AND depth > 1
    """
    with connection.cursor() as cursor:
        cursor.execute(sql, params)
        return [row[0] for row in cursor.fetchall()]


def check_lineage_cycle(*, organization_id, example_limit):
    """Cycles in the box lineage graph and in the portable lineage graph.

    Source: transfer_v2_protocol rejects a combined lineage graph with a cycle,
    and box_aliases.canonical_box_id rejects merge cycles; BoxLineage only has a
    parent != child CHECK, so longer cycles need this scan.
    """
    lineage_table = BoxLineage._meta.db_table
    portable_table = PortableLineageEdge._meta.db_table
    box_org_join = "EXISTS (SELECT 1 FROM {box_table} b WHERE b.id = e.{to_column} AND b.organization_id = %s)".format(
        box_table=Box._meta.db_table, to_column="child_box_id"
    )
    if organization_id is not None:
        lineage_org = box_org_join
        portable_org = "e.organization_id = %s"
    else:
        lineage_org = "1=1"
        portable_org = "1=1"
    lineage_ids = _cycle_query(
        lineage_table, "parent_box_id", "child_box_id", organization_id, lineage_org
    )
    portable_ids = _cycle_query(
        portable_table,
        "source_node_id",
        "target_node_id",
        organization_id,
        portable_org,
    )
    examples = [
        {"graph": "BoxLineage", "id": pk} for pk in lineage_ids[:example_limit]
    ] + [
        {"graph": "PortableLineageEdge", "id": pk}
        for pk in portable_ids[: max(0, example_limit - len(lineage_ids))]
    ]
    return _finish(
        "lineage_cycle", len(lineage_ids) + len(portable_ids), examples[:example_limit]
    )


def check_merge_cycle(*, organization_id, example_limit):
    """Cycles in the merged_into alias chain.

    Source: box_aliases.canonical_box_id rejects cycles; the merged_box_is_retired
    CHECK does not prevent two boxes merging into each other.
    """
    table = Box._meta.db_table
    org_join = "EXISTS (SELECT 1 FROM {box_table} b WHERE b.id = e.id AND b.organization_id = %s)".format(
        box_table=table
    )
    ids = _cycle_query(table, "merged_into_id", "id", organization_id, org_join)
    return _finish("merge_cycle", len(ids), ids[:example_limit])


def check_unlinked_box_identity(*, organization_id, example_limit):
    """Donation identities not linked to an operational Global ID (warning).

    Source: migration cultures.0029 leaves legacy chains unlinked when their
    Box has no Global ID or the match is ambiguous, and enrollment links every
    new chain. ``active_boxes_without_global_id`` counts the active Boxes that
    could not join a donation chain today. Counts only: no example ids. A
    scoped run counts chains with an episode in that institution.
    """
    chains = GlobalBoxIdentity.objects.filter(box_identity__isnull=True)
    if organization_id is not None:
        chains = chains.filter(
            pk__in=BoxOwnershipEpisode.objects.filter(
                organization_id=organization_id
            ).values("identity_id")
        )
    active_without_global_id = (
        _boxes(organization_id)
        .filter(
            status=Box.Status.ACTIVE,
            merged_into__isnull=True,
            global_identity__isnull=True,
        )
        .count()
    )
    return _finish(
        "unlinked_box_identity",
        chains.count(),
        (),
        extra={"active_boxes_without_global_id": active_without_global_id},
        severity=WARNING,
    )


def check_ownership_identity_mismatch(*, organization_id, example_limit):
    """SQL equivalent of the identity comparison in verify_ownership_chain."""
    episodes = BoxOwnershipEpisode.objects.all()
    if organization_id is not None:
        episodes = episodes.filter(organization_id=organization_id)
    chain_missing = Q(identity__box_identity__isnull=True)
    box_missing = Q(local_box__global_identity__isnull=True)
    matching = Q(local_box__global_identity_id=F("identity__box_identity_id"))
    mismatches = episodes.filter(
        (chain_missing & ~box_missing)
        | (box_missing & ~chain_missing)
        | (~chain_missing & ~box_missing & ~matching)
    )
    return _ids("identity_mismatch", mismatches, example_limit, severity=WARNING)


def check_closed_episode_box_not_transferred(*, organization_id, example_limit):
    """Live boxes whose latest ownership episode ended but not marked transferred.

    Source: transferred_boxes (a row whose latest episode ended no longer holds
    the Box, and every write on it is refused as on a transferred Box). The
    status and the ownership chain disagree; nothing is repaired here.
    """
    latest_ended = Exists(
        BoxOwnershipEpisode.objects.filter(
            local_box_id=OuterRef("pk"), ended_at__isnull=False
        ).exclude(
            Exists(
                BoxOwnershipEpisode.objects.filter(
                    local_box_id=OuterRef("local_box_id"),
                    sequence__gt=OuterRef("sequence"),
                )
            )
        )
    )
    qs = (
        _boxes(organization_id)
        .filter(merged_into__isnull=True)
        .exclude(status=Box.Status.TRANSFERRED)
        .filter(latest_ended)
    )
    return _ids("closed_episode_box_not_transferred", qs, example_limit)


def check_box_without_global_id(*, organization_id, example_limit):
    """Report unmerged boxes that still use numeric QR links, without assigning IDs."""
    legacy_boxes = _boxes(organization_id).filter(
        merged_into__isnull=True, global_identity__isnull=True
    )
    return _ids("box_without_global_id", legacy_boxes, example_limit, severity=WARNING)


ENGINE_CHECKS = (
    check_active_box_without_location,
    check_box_location_pointer_inconsistency,
    check_multiple_open_periods,
    check_overlapping_location_periods,
    check_non_positive_location_period,
    check_lineage_cycle,
    check_merge_cycle,
    check_unlinked_box_identity,
    check_ownership_identity_mismatch,
    check_closed_episode_box_not_transferred,
    check_box_without_global_id,
)


def run_data_health(
    *,
    organization_id=None,
    example_limit=DEFAULT_EXAMPLE_LIMIT,
    record_gap_weeks=None,
    breakdown=False,
):
    """Run every check in one read-only snapshot and return a JSON-safe report.

    ``organization_id=None`` checks all institutions; an explicit id scopes the
    institution-dimensioned checks to that institution. ``record_gap_weeks``
    is the warning threshold, in missing weeks, of ``weekly_record_gap``.
    ``breakdown=True`` adds per-category counts (never values or names),
    computed inside the same read-only snapshot.
    """
    from apps.cultures.data_health_breakdown import data_health_breakdown
    from apps.cultures.data_health_history import HISTORY_CHECKS
    from apps.cultures.data_health_plausibility import (
        DEFAULT_RECORD_GAP_WEEKS,
        check_weekly_record_gap,
    )
    from apps.taxonomy.data_health import TAXONOMY_CHECKS

    if record_gap_weeks is None:
        record_gap_weeks = DEFAULT_RECORD_GAP_WEEKS
    checks = (
        ENGINE_CHECKS
        + HISTORY_CHECKS
        + (partial(check_weekly_record_gap, min_missing_weeks=record_gap_weeks),)
        + TAXONOMY_CHECKS
    )
    with read_only_snapshot() as database_read_only:
        results = [
            check(organization_id=organization_id, example_limit=example_limit)
            for check in checks
        ]
        categories = (
            data_health_breakdown(organization_id=organization_id)
            if breakdown
            else None
        )
    failing = [result for result in results if result.failing]
    warnings = [result for result in results if result.warning]
    report = {
        "schema_version": SCHEMA_VERSION,
        "read_only": True,
        "database_read_only_transaction": database_read_only,
        "scope": {"organization_id": organization_id},
        "checks": [result.to_dict() for result in results],
        "summary": {
            "checks": len(results),
            "failing": len(failing),
            "warnings": len(warnings),
            "status": "FAILURES" if failing else "OK",
        },
    }
    if categories is not None:
        report["breakdown"] = categories
    return report
