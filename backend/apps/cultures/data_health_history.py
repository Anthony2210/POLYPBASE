"""Read-only history data health checks for ``check_data_health``.

Movement, measurement, cross-reference and audit checks, split from
``data_health`` to keep each module reviewable. Same rules: ORM reads only,
SQL-side aggregation, bounded examples, sources documented per check.

Legacy movements: migration 0013 stamped every movement written before kinds
existed as ``unclassified``, and the movement service always writes an explicit
kind, so ``kind=unclassified`` identifies that legacy set. Provenance is never
inferred afterwards and no audit is written for it after the fact, so the
legacy part of a movement check is reported as a warning; classified rows stay
errors.
"""

from datetime import datetime

from django.db import connection
from django.db.models import (
    Count,
    Exists,
    F,
    OuterRef,
    Q,
    Subquery,
    TextField,
    Value,
    Window,
)
from django.db.models.expressions import RawSQL
from django.db.models.fields.json import KeyTextTransform
from django.db.models.functions import Cast, Concat, Coalesce

from apps.accounts.models import OrganizationMembership
from apps.audit.models import AuditLog
from apps.measurements.models import BiologicalMeasurement, ProbeLocationAssignment

from .data_health import ERROR, WARNING, _FAR_FUTURE, _boxes, _finish, _ids
from .historical_location_transitions import (
    _zones_by_temperature,
    project_historical_transitions,
)
from .inactive_status_receipts import (
    EVENT as STATUS_REPAIR_EVENT,
    effective_status_audits,
)
from .models import (
    BoxPlannedWeekdayChange,
    BoxLocation,
    BoxMovement,
    HistoricalBoxMovement,
    ParisMovementWeekStart,
    ReconstructedBoxMovement,
    ReconstructedMovementImport,
)
from .movement_removal_history import (
    RECONSTRUCTED_CORRECTION_EVENT,
    RECONSTRUCTED_REMOVAL_EVENT,
    RECONSTRUCTED_UNDO_EVENT,
)

WEEK_CANDIDATE_KINDS = (BoxMovement.Kind.ORDINARY, BoxMovement.Kind.UNCLASSIFIED)

# Direct entry keeps the default 0 for strobila_count. NULL means "not
# observed": historical sources, and the box creation bonus record, which
# never observes strobilae (zero invariant; the bonus is never given a 0).
STROBILA_REQUIRED_ORIGINS = (BiologicalMeasurement.Origin.DIRECT_ENTRY,)


def weekly_candidate_groups(organization_id):
    """Box and Paris week groups holding more than one candidate movement.

    Each group carries ``classified``: its number of ordinary movements.
    """
    qs = BoxMovement.objects.filter(kind__in=WEEK_CANDIDATE_KINDS)
    if organization_id is not None:
        qs = qs.filter(box__organization_id=organization_id)
    return (
        qs.annotate(week=ParisMovementWeekStart("moved_at"))
        .values("box_id", "week")
        .annotate(
            rows=Count("pk"),
            classified=Count("pk", filter=~Q(kind=BoxMovement.Kind.UNCLASSIFIED)),
        )
        .filter(rows__gt=1)
        .order_by("box_id", "week")
    )


def _weekly_candidates(name, groups, example_limit, severity):
    groups = list(groups)
    shown = groups[:example_limit]
    # One query for the movement ids of every example group, not one per group.
    ids_by_group = {}
    if shown:
        rows = (
            BoxMovement.objects.filter(
                box_id__in={group["box_id"] for group in shown},
                kind__in=WEEK_CANDIDATE_KINDS,
            )
            .annotate(week=ParisMovementWeekStart("moved_at"))
            .filter(week__in={group["week"] for group in shown})
            .order_by("pk")
            .values_list("box_id", "week", "pk")
        )
        for box_id, week, pk in rows:
            ids_by_group.setdefault((box_id, week), []).append(pk)
    examples = [
        {
            "box_id": group["box_id"],
            "week": group["week"].isoformat(),
            "movement_ids": ids_by_group.get((group["box_id"], group["week"]), [])[
                :example_limit
            ],
        }
        for group in shown
    ]
    return _finish(name, len(groups), examples, severity=severity)


def check_weekly_movement_candidates(*, organization_id, example_limit):
    """Paris ISO weeks holding more than one candidate, at least one ordinary.

    Source: movement_week_diagnostics.weekly_candidates, the decision "one
    ordinary movement per ISO week in Europe/Paris" and the partial unique
    constraint unique_ordinary_box_movement_per_iso_week (unclassified rows are
    candidates because their provenance is unknown). A week holding only
    unclassified rows is legacy_weekly_movement_candidates.
    """
    groups = weekly_candidate_groups(organization_id).filter(classified__gt=0)
    return _weekly_candidates(
        "weekly_movement_candidates", groups, example_limit, ERROR
    )


def check_legacy_weekly_movement_candidates(*, organization_id, example_limit):
    """Warning: Paris ISO weeks holding several movements, all unclassified.

    Same source as weekly_movement_candidates; every row of the week is legacy,
    its provenance is never inferred, so it is reported as a warning.
    """
    groups = weekly_candidate_groups(organization_id).filter(classified=0)
    return _weekly_candidates(
        "legacy_weekly_movement_candidates", groups, example_limit, WARNING
    )


def check_unclassified_movements(*, organization_id, example_limit):
    """Warning: movements whose provenance is not established (legacy set).

    Source: movement_week_diagnostics.unclassified_movements (BoxMovement.Kind
    documentation: never inferred afterwards).
    """
    qs = BoxMovement.objects.filter(kind=BoxMovement.Kind.UNCLASSIFIED)
    if organization_id is not None:
        qs = qs.filter(box__organization_id=organization_id)
    return _ids("unclassified_movements", qs, example_limit, severity=WARNING)


def check_movement_week_key_mismatch(*, organization_id, example_limit):
    """Ordinary movements whose stored iso_week_start is not the Paris Monday.

    Source: movement_week_diagnostics.week_key_mismatches and the database CHECK
    box_movement_week_matches_moved_at (technical writes can bypass save()).
    """
    qs = BoxMovement.objects.filter(kind=BoxMovement.Kind.ORDINARY).exclude(
        iso_week_start=ParisMovementWeekStart("moved_at")
    )
    if organization_id is not None:
        qs = qs.filter(box__organization_id=organization_id)
    return _ids("movement_week_key_mismatch", qs, example_limit)


def check_movement_foreign_period_link(*, organization_id, example_limit):
    """Movements linked to a location period of another box.

    Source: movement_week_diagnostics.movement_period_mismatches
    (linked_period_of_another_box).
    """
    qs = BoxMovement.objects.filter(
        Q(origin_location__isnull=False) & ~Q(origin_location__box_id=F("box_id"))
        | Q(destination_location__isnull=False)
        & ~Q(destination_location__box_id=F("box_id"))
    )
    if organization_id is not None:
        qs = qs.filter(box__organization_id=organization_id)
    return _ids("movement_foreign_period_link", qs, example_limit)


def check_movement_period_mismatch(*, organization_id, example_limit):
    """Movements whose linked periods, or exact period matches, do not agree.

    Source: movement_week_diagnostics.movement_period_mismatches
    (linked_period_differs, unlinked_without_unique_exact_match) and
    boxes-lifecycle ("new movements reference the periods they wrote").
    """
    linked = BoxMovement.objects.filter(
        Q(destination_location__isnull=False)
        & ~Q(
            destination_location__starts_at=F("moved_at"),
            destination_location__thermal_zone_id=F("to_thermal_zone_id"),
        )
        | Q(origin_location__isnull=False)
        & ~Q(
            origin_location__ends_at=F("moved_at"),
            origin_location__end_date_unknown=False,
            origin_location__thermal_zone_id=F("from_thermal_zone_id"),
        )
    )
    unlinked = (
        BoxMovement.objects.filter(destination_location__isnull=True)
        .annotate(
            start_matches=Count(
                "box__locations",
                filter=Q(
                    box__locations__starts_at=F("moved_at"),
                    box__locations__thermal_zone_id=F("to_thermal_zone_id"),
                ),
            ),
            end_matches=Count(
                "box__locations",
                filter=Q(
                    box__locations__ends_at=F("moved_at"),
                    box__locations__end_date_unknown=False,
                    box__locations__thermal_zone_id=F("from_thermal_zone_id"),
                ),
            ),
        )
        .filter(
            ~Q(start_matches=1)
            | (Q(from_thermal_zone__isnull=False) & ~Q(end_matches=1))
        )
    )
    if organization_id is not None:
        linked = linked.filter(box__organization_id=organization_id)
        unlinked = unlinked.filter(box__organization_id=organization_id)
    count = linked.count() + unlinked.count()
    examples = list(linked.order_by("pk").values_list("pk", flat=True)[:example_limit])
    examples += list(
        unlinked.order_by("pk").values_list("pk", flat=True)[
            : max(0, example_limit - len(examples))
        ]
    )
    return _finish("movement_period_mismatch", count, examples[:example_limit])


def check_measurement_week_duplicates(*, organization_id, example_limit):
    """Weekly-slot measurements sharing one box and ISO week.

    Source: check_biological_measurement_duplicates, the decision "one canonical
    reading per box and ISO week" and the partial unique constraint
    unique_biological_measurement_per_box_week, whose condition excludes
    ``duplicate_of`` rows and ``origin=box_creation``. The check uses the same
    ``weekly_slot()`` queryset: a Box-creation bonus never occupies the weekly
    slot, so a bonus and a regular record in one week are not a duplicate.

    Unit: one offending weekly-slot measurement row, counted identically with and
    without --organization-id.
    """
    qs = BiologicalMeasurement.objects.weekly_slot()
    if organization_id is not None:
        qs = qs.filter(box__organization_id=organization_id)
    qs = qs.annotate(
        week_rows=Window(
            expression=Count("pk"), partition_by=[F("box_id"), F("week_start")]
        )
    ).filter(week_rows__gt=1)
    examples = [
        {
            "id": row["pk"],
            "box_id": row["box_id"],
            "week_start": row["week_start"].isoformat(),
        }
        for row in qs.order_by("pk").values("pk", "box_id", "week_start")[
            :example_limit
        ]
    ]
    return _finish("measurement_week_duplicates", qs.count(), examples)


def check_measurement_null_vs_zero(*, organization_id, example_limit):
    """Direct-entry measurements with a NULL strobila count instead of a real 0.

    Source: the zero invariant in docs/reference/measurements-temperatures-probes
    and the BiologicalMeasurement.strobila_count comment: routine entry keeps
    the default 0 and the API rejects null; NULL means "not observed" for
    historical sources and for the box creation bonus record, which is not
    checked here.
    """
    qs = BiologicalMeasurement.objects.filter(
        origin__in=STROBILA_REQUIRED_ORIGINS, strobila_count__isnull=True
    )
    if organization_id is not None:
        qs = qs.filter(box__organization_id=organization_id)
    return _ids("measurement_null_vs_zero", qs, example_limit)


def check_foreign_zone_reference(*, organization_id, example_limit):
    """Zone references pointing into another institution.

    Source: movement_week_diagnostics.foreign_zone_relations,
    HistoricalBoxMovement.clean (zones must belong to the box institution) and
    institution scoping on Box/ThermalZone.
    """
    relations = (
        (
            "Box.thermal_zone",
            _boxes(organization_id)
            .exclude(thermal_zone__isnull=True)
            .exclude(thermal_zone__organization_id=F("organization_id")),
        ),
        (
            "BoxLocation.thermal_zone",
            BoxLocation.objects.exclude(
                thermal_zone__organization_id=F("box__organization_id")
            ),
        ),
        (
            "BoxMovement.from_thermal_zone",
            BoxMovement.objects.exclude(from_thermal_zone__isnull=True).exclude(
                from_thermal_zone__organization_id=F("box__organization_id")
            ),
        ),
        (
            "BoxMovement.to_thermal_zone",
            BoxMovement.objects.exclude(
                to_thermal_zone__organization_id=F("box__organization_id")
            ),
        ),
        (
            "HistoricalBoxMovement.from_thermal_zone",
            HistoricalBoxMovement.objects.exclude(
                from_thermal_zone__organization_id=F("box__organization_id")
            ),
        ),
        (
            "HistoricalBoxMovement.to_thermal_zone",
            HistoricalBoxMovement.objects.exclude(
                to_thermal_zone__organization_id=F("box__organization_id")
            ),
        ),
    )
    count = 0
    examples = []
    for label, qs in relations:
        if organization_id is not None and label != "Box.thermal_zone":
            qs = qs.filter(box__organization_id=organization_id)
        count += qs.count()
        for pk in qs.order_by("pk").values_list("pk", flat=True)[:example_limit]:
            examples.append({"relation": label, "id": pk})
    return _finish("foreign_zone_reference", count, examples[:example_limit])


def check_reconstructed_movement_references(*, organization_id, example_limit):
    """Check stored scope and links, without recomputing the historical projection."""
    receipt = ReconstructedMovementImport.objects.filter(
        organization_id=OuterRef("organization_id")
    )
    rows = ReconstructedBoxMovement.objects.filter(
        ~Exists(receipt)
        | ~Q(box__organization_id=F("organization_id"))
        | ~Q(origin_reading__biological_measurement__box_id=F("box_id"))
        | ~Q(destination_reading__biological_measurement__box_id=F("box_id"))
        | (
            Q(from_thermal_zone__isnull=False)
            & ~Q(from_thermal_zone__organization_id=F("organization_id"))
        )
        | (
            Q(to_thermal_zone__isnull=False)
            & ~Q(to_thermal_zone__organization_id=F("organization_id"))
        )
    )
    if organization_id is not None:
        rows = rows.filter(organization_id=organization_id)
    return _ids("reconstructed_movement_references", rows, example_limit)


def check_reconstructed_movement_period_snapshot(*, organization_id, example_limit):
    """Flag pairs that no longer resolve without treating authorized merges as corruption."""
    periods = BoxLocation.objects.filter(box_id=OuterRef("box_id"))
    origin = periods.filter(
        pk=OuterRef("origin_location_id"),
        thermal_zone_id=OuterRef("from_thermal_zone_id"),
    )
    destination = periods.filter(
        pk=OuterRef("destination_location_id"),
        thermal_zone_id=OuterRef("to_thermal_zone_id"),
    )
    rows = ReconstructedBoxMovement.objects.filter(
        is_removed=False, origin_location_id__isnull=False
    ).filter(~Exists(origin) | ~Exists(destination))
    if organization_id is not None:
        rows = rows.filter(organization_id=organization_id)
    return _ids(
        "reconstructed_movement_period_snapshot", rows, example_limit, severity=WARNING
    )


def _reconstructed_source_snapshot(transition):
    """Source reading and zone-mapping facts, independent of Admin period edits."""
    return {
        "id": transition["id"],
        "policy": transition["policy"],
        "provenance": transition["provenance"],
        "box_id": transition["box_id"],
        "from_environment_c": transition["from_environment_c"],
        "to_environment_c": transition["to_environment_c"],
        "from_thermal_zone_id": (
            transition["from_thermal_zone"]["id"]
            if transition["from_thermal_zone"] is not None
            else None
        ),
        "to_thermal_zone_id": (
            transition["to_thermal_zone"]["id"]
            if transition["to_thermal_zone"] is not None
            else None
        ),
        "origin_observation": {
            key: value
            for key, value in transition["origin_observation"].items()
            if key != "sources"
        },
        "destination_observation": {
            key: value
            for key, value in transition["destination_observation"].items()
            if key != "sources"
        },
        "interval": transition["interval"],
        "physical_occurrence_known": transition["physical_occurrence_known"],
    }


def _reconstructed_drift_snapshot(transition):
    """Comparable transition facts, excluding mutable display labels and source text."""
    return {
        **_reconstructed_source_snapshot(transition),
        "status": transition["status"],
        "representation": transition["representation"],
        "blockers": transition["blockers"],
        "adds_location_history": transition["adds_location_history"],
    }


def _source_period_state(snapshot):
    if snapshot is None:
        return None
    return (
        snapshot["box_id"],
        snapshot["thermal_zone"]["id"],
        datetime.fromisoformat(snapshot["starts_at"]),
    )


def _source_period_overrides(organization_id):
    """Reverse only active receipt changes to inputs of the historical zone map."""
    receipts = AuditLog.objects.filter(
        organization_id=organization_id,
        object_type="box",
        metadata__event__in=(
            RECONSTRUCTED_CORRECTION_EVENT,
            RECONSTRUCTED_REMOVAL_EVENT,
            RECONSTRUCTED_UNDO_EVENT,
        ),
    ).order_by("-pk")
    undone_ids = set()
    changes = []
    for receipt_id, metadata in receipts.values_list("pk", "metadata"):
        if metadata["event"] == RECONSTRUCTED_UNDO_EVENT:
            undone_ids.add(metadata.get("undone_receipt_id"))
        elif receipt_id not in undone_ids:
            for change in metadata.get("period_changes", []):
                before = _source_period_state(change["before"])
                after = _source_period_state(change["after"])
                if before != after:
                    changes.append((change["period_id"], before, after))
    if not changes:
        return {}

    box_ids = set(
        _boxes(organization_id)
        .filter(pk__in={before[0] for _, before, _ in changes})
        .values_list("pk", flat=True)
    )
    live = {
        period_id: (box_id, zone_id, starts_at)
        for period_id, box_id, zone_id, starts_at in BoxLocation.objects.filter(
            box__organization_id=organization_id,
            pk__in={period_id for period_id, _, _ in changes},
        ).values_list("pk", "box_id", "thermal_zone_id", "starts_at")
    }
    overrides = {}
    for period_id, before, after in changes:
        # A later source change wins unless the mapping inputs still match the
        # receipt's after-state. Walk newest first to unwind successive edits.
        current = overrides.get(period_id, live.get(period_id))
        if before[0] in box_ids and current == after:
            overrides[period_id] = before
    return {period_id: state[1:] for period_id, state in overrides.items()}


def check_reconstructed_movement_source_drift(*, organization_id, example_limit):
    """Warn when stored transitions differ from a fresh live projection after import.

    Stored rows remain authoritative for readers; this check only reports
    differences (changed, stored_only, projected_only) using IDs and fixed labels.
    Authorized Admin edits on stored rows are never reported as source drift.
    """
    receipts = ReconstructedMovementImport.objects.order_by("organization_id")
    if organization_id is not None:
        receipts = receipts.filter(organization_id=organization_id)
    imported_orgs = list(receipts.values_list("organization_id", flat=True))
    if not imported_orgs:
        return _finish("reconstructed_movement_source_drift", 0, (), severity=WARNING)
    stored_by_org = {}
    edited_boxes_by_org = {}
    for row in ReconstructedBoxMovement.objects.filter(
        organization_id__in=imported_orgs
    ).order_by("organization_id", "box_id", "pk"):
        stored_by_org.setdefault(row.organization_id, {})[row.source_key] = row
        if row.has_active_admin_edit():
            edited_boxes_by_org.setdefault(row.organization_id, set()).add(row.box_id)
    differences = []
    for org_id in imported_orgs:
        stored = stored_by_org.get(org_id, {})
        edited_boxes = edited_boxes_by_org.get(org_id, set())
        period_overrides = _source_period_overrides(org_id)
        zone_map = (
            _zones_by_temperature(org_id, period_overrides=period_overrides)
            if period_overrides
            else None
        )
        projected = {
            row["id"]: row
            for row in project_historical_transitions(
                organization_id=org_id, zones_by_temperature=zone_map
            )
        }
        for key in sorted(set(stored) | set(projected)):
            stored_row = stored.get(key)
            projected_row = projected.get(key)
            if stored_row is None:
                differences.append(
                    (
                        projected_row["box_id"],
                        0,
                        "projected_only",
                        {
                            "box_id": projected_row["box_id"],
                            "difference": "projected_only",
                        },
                    )
                )
            elif projected_row is None:
                differences.append(
                    (
                        stored_row.box_id,
                        stored_row.pk,
                        "stored_only",
                        {
                            "id": stored_row.pk,
                            "box_id": stored_row.box_id,
                            "difference": "stored_only",
                        },
                    )
                )
            else:
                baseline = stored_row.imported_projection()
                compare = (
                    _reconstructed_source_snapshot
                    if stored_row.box_id in edited_boxes
                    else _reconstructed_drift_snapshot
                )
                if compare(baseline) != compare(projected_row):
                    differences.append(
                        (
                            stored_row.box_id,
                            stored_row.pk,
                            "changed",
                            {
                                "id": stored_row.pk,
                                "box_id": stored_row.box_id,
                                "difference": "changed",
                            },
                        )
                    )
    differences.sort(key=lambda item: (item[0], item[1], item[2]))
    return _finish(
        "reconstructed_movement_source_drift",
        len(differences),
        [item[3] for item in differences[:example_limit]],
        severity=WARNING,
    )


def check_foreign_strain_reference(*, organization_id, example_limit):
    """Boxes referencing a strain owned by another institution.

    Source: taxonomy.scoping.eligible_strains (a foreign owned strain is never
    eligible; unowned legacy strains stay eligible through prior use).
    """
    qs = (
        _boxes(organization_id)
        .exclude(strain__organization__isnull=True)
        .exclude(strain__organization_id=F("organization_id"))
    )
    return _ids("foreign_strain_reference", qs, example_limit)


def check_measurement_foreign_reference(*, organization_id, example_limit):
    """Measurement evidence or attribution crossing an institution boundary.

    Source: BiologicalMeasurement.clean/_validate_evidence_relations and
    _validate_attribution_accounts: environment source box and duplicate_of must
    belong to the same institution (and week), observer accounts must be members
    of the box institution.
    """
    qs = BiologicalMeasurement.objects.filter(
        Q(environment_source_box__isnull=False)
        & ~Q(environment_source_box__organization_id=F("box__organization_id"))
        | Q(duplicate_of__isnull=False)
        & (
            ~Q(duplicate_of__box__organization_id=F("box__organization_id"))
            | ~Q(duplicate_of__week_start=F("week_start"))
        )
        | Q(original_observer__isnull=False)
        & ~Exists(
            OrganizationMembership.objects.filter(
                user_id=OuterRef("original_observer_id"),
                organization_id=OuterRef("box__organization_id"),
            )
        )
        | Q(imported_by__isnull=False)
        & ~Exists(
            OrganizationMembership.objects.filter(
                user_id=OuterRef("imported_by_id"),
                organization_id=OuterRef("box__organization_id"),
            )
        )
    )
    if organization_id is not None:
        qs = qs.filter(box__organization_id=organization_id)
    return _ids("measurement_foreign_reference", qs, example_limit)


def _movement_key_text(annotation="movement_key"):
    """AuditLog metadata movement_id as text, NULL-safe.

    The JSON key is always compared as text against a pk cast to text: on
    PostgreSQL a ``jsonb = bigint`` comparison is an operator error.
    """
    return Coalesce(
        KeyTextTransform("movement_id", "metadata"),
        Value(""),
        output_field=TextField(),
    )


def movements_without_audit(organization_id):
    """Movements with no audit entry referencing them in the same institution.

    The audited (institution, movement id) pairs are extracted once and matched
    with a single uncorrelated anti-join, so the cost is O(audit rows +
    movements), not one correlated subquery per movement.
    """
    audited_pairs = (
        AuditLog.objects.filter(metadata__has_key="movement_id")
        .annotate(movement_key=_movement_key_text())
        .annotate(
            pair=Concat(
                F("organization_id"),
                Value(":"),
                F("movement_key"),
                output_field=TextField(),
            )
        )
        .values("pair")
    )
    qs = (
        BoxMovement.objects.annotate(pk_text=Cast("pk", TextField()))
        .annotate(
            pair=Concat(
                F("box__organization_id"),
                Value(":"),
                F("pk_text"),
                output_field=TextField(),
            )
        )
        .exclude(pair__in=audited_pairs)
    )
    if organization_id is not None:
        qs = qs.filter(box__organization_id=organization_id)
    return qs


def check_movement_without_audit(*, organization_id, example_limit):
    """Classified movements with no same-institution audit referencing them.

    Source: location diagnostic MOVEMENT_WITHOUT_LINKED_AUDIT (AuditLog metadata
    movement_id, scoped to the box institution). Unclassified movements are
    legacy_movement_without_audit.
    """
    qs = movements_without_audit(organization_id).exclude(
        kind=BoxMovement.Kind.UNCLASSIFIED
    )
    return _ids("movement_without_audit", qs, example_limit)


def check_legacy_movement_without_audit(*, organization_id, example_limit):
    """Warning: unclassified (legacy) movements with no audit referencing them.

    Same source as movement_without_audit. No audit is written for them after
    the fact, so they are reported as a warning.
    """
    qs = movements_without_audit(organization_id).filter(
        kind=BoxMovement.Kind.UNCLASSIFIED
    )
    return _ids("legacy_movement_without_audit", qs, example_limit, severity=WARNING)


# Product decision (December 14, 2026): the production audit entries of test
# movements entered on October 5-16, 2026, before the box histories were
# imported. The product owner deleted those movements by hand; the audit
# entries are kept on purpose and the movements are not recreated. Only these
# exact audit ids are reported as a warning: any other audit entry referencing
# a missing movement, including one for a surviving legacy movement deleted
# later, stays an error.
KNOWN_DELETED_TEST_MOVEMENT_AUDIT_IDS = frozenset(
    (1693, *range(1695, 1704), *range(1705, 1733), 1742, *range(1755, 1759))
    + (1768, 1785, 1788, 1828, 1837, 1840, 1843, 1846, 1854, 1864, 1871)
    + (1874, 1877, 1881, 1890, 1899, 1920, 1933, 1936, 1963, 1966, 2015)
    + (2018, 2021, 2024, 2040, 2043, 2127, 2130, 2147, 2600)
)


def _intentional_removal_audits(organization_id):
    queryset = AuditLog.objects.filter(
        object_type="box", metadata__event="box_movement_removed"
    )
    if organization_id is not None:
        queryset = queryset.filter(organization_id=organization_id)
    return queryset


def audits_with_dangling_movement_reference(organization_id):
    """Audit entries referencing a movement that is neither present nor removed.

    The movement id list is one uncorrelated subquery of pks cast to text; the
    JSON key is compared as text (a ``jsonb = bigint`` comparison would be an
    operator error on PostgreSQL).
    """
    movement_ids = BoxMovement.objects.annotate(pk_text=Cast("pk", TextField())).values(
        "pk_text"
    )
    qs = (
        AuditLog.objects.filter(metadata__has_key="movement_id")
        .annotate(movement_key=_movement_key_text())
        .exclude(movement_key__in=movement_ids)
    )
    if organization_id is not None:
        qs = qs.filter(organization_id=organization_id)
    return qs


def _effective_dangling_audit_ids(candidates, organization_id):
    """Apply receipts to the dangling candidates, not to other references to their IDs."""
    receipts = AuditLog.objects.filter(
        object_type="box",
        action=AuditLog.Action.UPDATE,
        metadata__event=STATUS_REPAIR_EVENT,
    )
    if organization_id is not None:
        receipts = receipts.filter(organization_id=organization_id)
    columns = ("pk", "metadata", "organization_id", "object_type", "action")
    # Fetch only SQL-selected candidates and scoped receipts in one query. A
    # receipt may also appear on the candidate side if its metadata is malformed.
    candidates = candidates.order_by().values(*columns, dangling_candidate=Value(True))
    receipts = receipts.order_by().values(*columns, dangling_candidate=Value(False))
    audits, candidate_ids, box_ids = {}, set(), set()
    for row in candidates.union(receipts, all=True):
        candidate = row.pop("dangling_candidate")
        if candidate:
            candidate_ids.add(row["pk"])
        elif type(row["metadata"].get("box_id")) is int:
            box_ids.add(row["metadata"]["box_id"])
        audits[row["pk"]] = AuditLog(**row)
    return sorted(
        audit.pk
        for audit in effective_status_audits(list(audits.values()), box_ids=box_ids)
        if audit.pk in candidate_ids
    )


def check_audit_dangling_movement_reference(*, organization_id, example_limit):
    """Audit entries referencing a movement id that is not persisted.

    Source: location diagnostic AUDITED_MOVEMENT_NOT_FOUND. The known deleted
    test movements are legacy_audit_dangling_movement_reference.
    """
    removed_ids = (
        _intentional_removal_audits(organization_id)
        .annotate(removed_movement_key=_movement_key_text())
        .values("removed_movement_key")
    )
    qs = (
        audits_with_dangling_movement_reference(organization_id)
        .exclude(pk__in=KNOWN_DELETED_TEST_MOVEMENT_AUDIT_IDS)
        .exclude(movement_key__in=removed_ids)
    )
    ids = _effective_dangling_audit_ids(qs, organization_id)
    return _finish("audit_dangling_movement_reference", len(ids), ids[:example_limit])


def check_legacy_audit_dangling_movement_reference(*, organization_id, example_limit):
    """Warning: the known audit entries of deleted test movements.

    Same source as audit_dangling_movement_reference, restricted to
    KNOWN_DELETED_TEST_MOVEMENT_AUDIT_IDS (product decision above).
    """
    qs = audits_with_dangling_movement_reference(organization_id).filter(
        pk__in=KNOWN_DELETED_TEST_MOVEMENT_AUDIT_IDS
    )
    ids = _effective_dangling_audit_ids(qs, organization_id)
    return _finish(
        "legacy_audit_dangling_movement_reference",
        len(ids),
        ids[:example_limit],
        severity=WARNING,
    )


def check_audit_dangling_location_reference(*, organization_id, example_limit):
    """Audit entries listing closed location ids that are not persisted.

    Source: location diagnostic AUDITED_LOCATION_NOT_FOUND (metadata keys
    closed_location_ids and legacy_closed_location_ids).

    Only array values are expanded (a legacy non-array value must never crash
    the command); only integer entries are compared, as bigint against the
    primary key so PostgreSQL uses the index. Entries that are not in-range
    integers are skipped and counted separately in ``skipped_non_integer_values``.
    """
    audit_table = AuditLog._meta.db_table
    location_table = BoxLocation._meta.db_table
    org_clause = ""
    if organization_id is not None:
        org_clause = " AND a.organization_id = %s"
    if connection.vendor == "postgresql":
        # Guard each key separately: jsonb_array_elements() rejects non-arrays.
        elements = (
            "CASE WHEN jsonb_typeof(a.metadata -> 'closed_location_ids') = 'array'"
            " THEN a.metadata -> 'closed_location_ids' ELSE '[]'::jsonb END"
            " || CASE WHEN jsonb_typeof(a.metadata -> 'legacy_closed_location_ids') = 'array'"
            " THEN a.metadata -> 'legacy_closed_location_ids' ELSE '[]'::jsonb END"
        )
        # In-range integer text only: the ::bigint cast must never overflow or
        # see a fraction. CASE keeps the cast unevaluated for other values.
        integer_guard = "j.value #>> '{}' ~ '^-?[0-9]{1,18}$'"
        params = [organization_id] if organization_id is not None else []
        sql = f"""
            SELECT DISTINCT a.id
            FROM {audit_table} a,
            LATERAL jsonb_array_elements({elements}) AS j(value)
            WHERE jsonb_typeof(j.value) = 'number'
              AND {integer_guard}{org_clause}
              AND NOT EXISTS (
                  SELECT 1 FROM {location_table} l
                  WHERE l.id = CASE WHEN {integer_guard}
                                    THEN (j.value #>> '{{}}')::bigint END
              )
              AND NOT EXISTS (
                  SELECT 1 FROM {audit_table} r,
                  LATERAL jsonb_array_elements(
                      CASE WHEN jsonb_typeof(r.metadata -> 'removed_period_ids') = 'array'
                           THEN r.metadata -> 'removed_period_ids' ELSE '[]'::jsonb END
                  ) AS d(value)
                  WHERE r.organization_id = a.organization_id
                    AND r.metadata ->> 'event' IN ('box_movement_removed', 'reconstructed_movement_removed')
                    AND NOT EXISTS (
                        SELECT 1 FROM {audit_table} u
                        WHERE u.organization_id = r.organization_id
                          AND u.metadata ->> 'event' = 'reconstructed_movement_edit_undone'
                          AND u.metadata ->> 'undone_receipt_id' = r.id::text
                    )
                    AND jsonb_typeof(d.value) = 'number'
                    AND d.value #>> '{{}}' = j.value #>> '{{}}'
              )
        """
        skipped_sql = f"""
            SELECT count(*)
            FROM {audit_table} a,
            LATERAL jsonb_array_elements({elements}) AS j(value)
            WHERE NOT (jsonb_typeof(j.value) = 'number' AND {integer_guard}){org_clause}
        """
    else:
        params = (
            [organization_id, organization_id] if organization_id is not None else []
        )
        sql = f"""
            SELECT DISTINCT a.id FROM {audit_table} a, json_each(a.metadata -> 'closed_location_ids') j
            WHERE json_type(a.metadata -> 'closed_location_ids') = 'array' AND j.type = 'integer'{org_clause}
              AND NOT EXISTS (SELECT 1 FROM {location_table} l WHERE l.id = j.value)
              AND NOT EXISTS (
                  SELECT 1 FROM {audit_table} r,
                  json_each(CASE WHEN json_type(r.metadata, '$.removed_period_ids') = 'array'
                                 THEN json_extract(r.metadata, '$.removed_period_ids') ELSE '[]' END) d
                  WHERE r.organization_id = a.organization_id
                    AND json_extract(r.metadata, '$.event') IN ('box_movement_removed', 'reconstructed_movement_removed')
                    AND NOT EXISTS (
                        SELECT 1 FROM {audit_table} u
                        WHERE u.organization_id = r.organization_id
                          AND json_extract(u.metadata, '$.event') = 'reconstructed_movement_edit_undone'
                          AND json_extract(u.metadata, '$.undone_receipt_id') = r.id
                    )
                    AND d.type = 'integer' AND d.value = j.value
              )
            UNION
            SELECT DISTINCT a.id FROM {audit_table} a, json_each(a.metadata -> 'legacy_closed_location_ids') j
            WHERE json_type(a.metadata -> 'legacy_closed_location_ids') = 'array' AND j.type = 'integer'{org_clause}
              AND NOT EXISTS (SELECT 1 FROM {location_table} l WHERE l.id = j.value)
              AND NOT EXISTS (
                  SELECT 1 FROM {audit_table} r,
                  json_each(CASE WHEN json_type(r.metadata, '$.removed_period_ids') = 'array'
                                 THEN json_extract(r.metadata, '$.removed_period_ids') ELSE '[]' END) d
                  WHERE r.organization_id = a.organization_id
                    AND json_extract(r.metadata, '$.event') IN ('box_movement_removed', 'reconstructed_movement_removed')
                    AND NOT EXISTS (
                        SELECT 1 FROM {audit_table} u
                        WHERE u.organization_id = r.organization_id
                          AND json_extract(u.metadata, '$.event') = 'reconstructed_movement_edit_undone'
                          AND json_extract(u.metadata, '$.undone_receipt_id') = r.id
                    )
                    AND d.type = 'integer' AND d.value = j.value
              )
        """
        skipped_sql = f"""
            SELECT
              (SELECT count(*) FROM {audit_table} a, json_each(a.metadata -> 'closed_location_ids') j
               WHERE json_type(a.metadata -> 'closed_location_ids') = 'array'
                 AND j.type <> 'integer'{org_clause})
            + (SELECT count(*) FROM {audit_table} a, json_each(a.metadata -> 'legacy_closed_location_ids') j
               WHERE json_type(a.metadata -> 'legacy_closed_location_ids') = 'array'
                 AND j.type <> 'integer'{org_clause})
        """
    candidates = AuditLog.objects.filter(pk__in=RawSQL(sql, params))
    ids = _effective_dangling_audit_ids(candidates, organization_id)
    with connection.cursor() as cursor:
        cursor.execute(skipped_sql, params)
        skipped = cursor.fetchone()[0]
    return _finish(
        "audit_dangling_location_reference",
        len(ids),
        ids[:example_limit],
        extra={"skipped_non_integer_values": skipped},
    )


def check_planned_weekday_history_mismatch(*, organization_id, example_limit):
    """Warning: box whose current planned weekday differs from its latest history.

    A box with a planned weekday and no history row counts too. Weekly planning
    rolls back from the current value, so such a box may show past obligations
    with the wrong day. The likely cause is a change written by code without
    the history, for example between migration 0027 and the deploy. The time
    of the change can be recovered from its audit entry (event
    ``box_planned_weekday_updated``). Reported only: never repaired
    automatically. Source: DM-026 and Overview weekly planning.
    """
    history = BoxPlannedWeekdayChange.objects.filter(box_id=OuterRef("pk"))
    latest = history.order_by(F("effective_at").desc(nulls_last=True), "-pk")
    qs = (
        _boxes(organization_id)
        .annotate(
            has_history=Exists(history),
            latest_weekday=Subquery(latest.values("planned_weekday")[:1]),
        )
        .filter(
            Q(has_history=False, planned_weekday__isnull=False)
            | Q(
                has_history=True,
                planned_weekday__isnull=False,
                latest_weekday__isnull=True,
            )
            | Q(planned_weekday__isnull=True, latest_weekday__isnull=False)
            | (
                Q(planned_weekday__isnull=False, latest_weekday__isnull=False)
                & ~Q(planned_weekday=F("latest_weekday"))
            )
        )
    )
    return _ids("planned_weekday_history_mismatch", qs, example_limit, severity=WARNING)


def check_probe_assignment_current(*, organization_id, example_limit):
    from django.utils import timezone

    from apps.measurements.models import Probe

    now = timezone.now()
    current = ProbeLocationAssignment.objects.filter(
        probe_id=OuterRef("pk"), valid_from__lte=now
    ).filter(Q(valid_to__isnull=True) | Q(valid_to__gt=now))
    probes = Probe.objects.all()
    if organization_id is not None:
        probes = probes.filter(organization_id=organization_id)
    matching_current = current.filter(thermal_zone_id=OuterRef("thermal_zone_id"))
    rows = probes.annotate(has_matching_current=Exists(matching_current)).filter(
        has_matching_current=False
    )
    return _finish(
        "probe_assignment_current_mismatch",
        rows.count(),
        list(rows.order_by("pk").values_list("pk", flat=True)[:example_limit]),
    )


def check_probe_assignment_cross_institution(*, organization_id, example_limit):
    rows = ProbeLocationAssignment.objects.exclude(
        probe__organization_id=F("thermal_zone__organization_id")
    )
    if organization_id is not None:
        rows = rows.filter(probe__organization_id=organization_id)
    return _finish(
        "probe_assignment_cross_institution",
        rows.count(),
        list(rows.order_by("pk").values_list("pk", flat=True)[:example_limit]),
    )


def check_probe_assignment_overlap(*, organization_id, example_limit):
    later = (
        ProbeLocationAssignment.objects.exclude(pk=OuterRef("pk"))
        .filter(
            probe_id=OuterRef("probe_id"),
            thermal_zone_id=OuterRef("thermal_zone_id"),
        )
        .filter(valid_from__lt=Coalesce(OuterRef("valid_to"), _FAR_FUTURE))
        .filter(Q(valid_to__isnull=True) | Q(valid_to__gt=OuterRef("valid_from")))
    )
    rows = ProbeLocationAssignment.objects.annotate(has_overlap=Exists(later)).filter(
        has_overlap=True
    )
    if organization_id is not None:
        rows = rows.filter(probe__organization_id=organization_id)
    return _finish(
        "probe_assignment_overlap",
        rows.count(),
        list(rows.order_by("pk").values_list("pk", flat=True)[:example_limit]),
    )


HISTORY_CHECKS = (
    check_probe_assignment_current,
    check_probe_assignment_cross_institution,
    check_probe_assignment_overlap,
    check_weekly_movement_candidates,
    check_legacy_weekly_movement_candidates,
    check_unclassified_movements,
    check_movement_week_key_mismatch,
    check_movement_foreign_period_link,
    check_movement_period_mismatch,
    check_measurement_week_duplicates,
    check_measurement_null_vs_zero,
    check_foreign_zone_reference,
    check_reconstructed_movement_references,
    check_reconstructed_movement_period_snapshot,
    check_reconstructed_movement_source_drift,
    check_foreign_strain_reference,
    check_measurement_foreign_reference,
    check_movement_without_audit,
    check_legacy_movement_without_audit,
    check_audit_dangling_movement_reference,
    check_legacy_audit_dangling_movement_reference,
    check_audit_dangling_location_reference,
    check_planned_weekday_history_mismatch,
)
