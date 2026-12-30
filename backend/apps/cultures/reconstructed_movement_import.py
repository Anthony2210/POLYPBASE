"""Plan and atomically materialize the institution's historical movement projection."""

import re
from collections import Counter
from dataclasses import dataclass

from django.contrib.auth import get_user_model
from django.db import connection, transaction

from apps.accounts.models import OrganizationMembership
from apps.accounts.permissions import user_can_administer_organization
from apps.audit.writer import write_reconstructed_movement_import
from apps.measurements.models import (
    BiologicalMeasurement,
    HistoricalTemperatureEvidence,
    HistoricalTemperatureReading,
)
from apps.organizations.models import Organization

from .historical_location_transitions import (
    POLICY,
    project_historical_transitions,
    rule_applies,
)
from .historical_movements import fingerprint
from .models import (
    Box,
    BoxLocation,
    BoxMovement,
    HistoricalBoxMovement,
    ReconstructedBoxMovement,
    ReconstructedMovementImport,
    ThermalZone,
)
from .read_only_snapshot import read_only_snapshot


class MovementImportRefused(ValueError):
    """An operator-facing refusal that does not disclose source data."""


@dataclass(frozen=True)
class ImportPlan:
    fingerprint: str
    counts: dict
    transitions: list[dict]

    def summary(self):
        return {"policy": POLICY, "fingerprint": self.fingerprint, **self.counts}


def _get_organization(organization_id, *, lock=False):
    if not rule_applies(organization_id):
        raise MovementImportRefused("This institution has no reconstruction policy.")
    organizations = Organization.objects.filter(pk=organization_id, is_active=True)
    if lock:
        organizations = organizations.select_for_update(no_key=True)
    organization = organizations.first()
    if organization is None:
        raise MovementImportRefused("The institution must exist and be active.")
    return organization


def _build_plan(organization_id):
    box_ids = list(
        Box.objects.filter(organization_id=organization_id, merged_into__isnull=True)
        .order_by("pk")
        .values_list("pk", flat=True)
    )
    transitions = project_historical_transitions(organization_id=organization_id)
    statuses = Counter(transition["status"] for transition in transitions)
    blockers = Counter(
        blocker for transition in transitions for blocker in transition["blockers"]
    )
    counts = {
        "boxes": len(box_ids),
        "boxes_without_transitions": len(box_ids)
        - len({row["box_id"] for row in transitions}),
        "transitions": len(transitions),
        "statuses": {
            status: statuses[status]
            for status in ReconstructedBoxMovement.Status.values
        },
        "blockers": dict(sorted(blockers.items())),
        "proven_period_pairs": sum(
            (row["representation"] or {}).get("kind") == "location_periods"
            for row in transitions
        ),
    }
    digest = fingerprint(
        {
            "format": "reconstructed_movement_import_v1",
            "organization_id": organization_id,
            "policy": POLICY,
            "box_ids": box_ids,
            "transitions": transitions,
        }
    )
    return ImportPlan(digest, counts, transitions)


def preview_reconstructed_movements(*, organization_id):
    """Read a coherent plan in the requested institution; the caller must be an operator."""
    snapshot = (
        read_only_snapshot()
        if connection.vendor == "postgresql"
        else transaction.atomic()
    )
    with snapshot:
        _get_organization(organization_id)
        return _build_plan(organization_id).summary()


def _lock_actor(organization, actor_id):
    # Match the organization -> membership -> user order used by Admin operations.
    list(
        OrganizationMembership.objects.select_for_update(no_key=True)
        .filter(
            organization=organization,
            user_id=actor_id,
        )
        .values_list("pk", flat=True)
    )
    actor = (
        get_user_model()
        .objects.select_for_update(no_key=True)
        .filter(pk=actor_id)
        .first()
    )
    if (
        actor is None
        or not actor.is_active
        or not user_can_administer_organization(actor, organization)
    ):
        raise MovementImportRefused(
            "Apply requires an active Admin of this institution."
        )
    return actor


def _lock_projection_sources():
    if connection.vendor != "postgresql":
        # SQLite readers that lose their snapshot to a writer cannot upgrade it to write.
        return
    # Row locks would allow new readings, movements or periods to enter the plan.
    # Fence source writes (not reads), including inserts, until this one-off import commits.
    sources = (
        Box,
        BoxLocation,
        BoxMovement,
        HistoricalBoxMovement,
        ThermalZone,
        BiologicalMeasurement,
        HistoricalTemperatureReading,
        HistoricalTemperatureEvidence,
    )
    tables = ", ".join(
        connection.ops.quote_name(table)
        for table in sorted(model._meta.db_table for model in sources)
    )
    with connection.cursor() as cursor:
        cursor.execute(f"LOCK TABLE {tables} IN SHARE MODE")


def apply_reconstructed_movements(*, organization_id, actor_id, expected_fingerprint):
    """Apply an operator-approved plan as a scoped Admin, including its audit receipt."""
    if not re.fullmatch(r"[0-9a-f]{64}", expected_fingerprint or ""):
        raise MovementImportRefused(
            "Apply requires the 64-character fingerprint from a plan."
        )
    with transaction.atomic(durable=True):
        if connection.vendor == "postgresql":
            with connection.cursor() as cursor:
                # A waiter must see the winning receipt once it obtains the institution lock.
                cursor.execute("SET TRANSACTION ISOLATION LEVEL READ COMMITTED")
                cursor.execute("SET LOCAL lock_timeout = '2s'")
        organization = _get_organization(organization_id, lock=True)
        actor = _lock_actor(organization, actor_id)
        receipt = ReconstructedMovementImport.objects.filter(
            organization=organization
        ).first()
        if receipt is not None:
            if expected_fingerprint != receipt.fingerprint:
                raise MovementImportRefused(
                    "This institution already imported a different plan."
                )
            return _receipt_summary(receipt, result="already_imported")

        _lock_projection_sources()
        plan = _build_plan(organization_id)
        if plan.fingerprint != expected_fingerprint:
            raise MovementImportRefused(
                "The plan is stale; generate and review a new plan."
            )

        ReconstructedBoxMovement.objects.bulk_create(
            [
                ReconstructedBoxMovement.from_projection(organization_id, row)
                for row in plan.transitions
            ],
            batch_size=500,
        )
        receipt = ReconstructedMovementImport.objects.create(
            organization=organization,
            actor=actor,
            policy=POLICY,
            fingerprint=plan.fingerprint,
            counts=plan.counts,
        )
        write_reconstructed_movement_import(receipt, actor=actor)
        return _receipt_summary(receipt, result="applied")


def _receipt_summary(receipt, *, result):
    return {
        "result": result,
        "policy": receipt.policy,
        "fingerprint": receipt.fingerprint,
        **receipt.counts,
    }
