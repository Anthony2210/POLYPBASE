"""Effective domain history, not the append-only audit journal."""

from copy import copy
from datetime import date

from django.db.models import Q
from django.utils.dateparse import parse_datetime

from apps.audit.box_lookup import box_audits

from .models import MOVEMENT_WEEK_TIME_ZONE as PARIS, Box

EVENT = "box_inactive_status_repaired"


def status_receipts(audits, *, box_ids):
    return [
        audit
        for audit in audits
        if isinstance(audit.metadata, dict)
        and audit.metadata.get("event") == EVENT
        and audit.metadata.get("version") == 1
        and type(audit.metadata.get("box_id")) is int
        and audit.metadata["box_id"] in box_ids
        and audit.metadata.get("organization_id") == audit.organization_id
        and audit.object_type == "box"
        and audit.action == "update"
        and isinstance(audit.metadata.get("audit_changes"), list)
    ]


def effective_status_audits(audits, *, box_ids):
    """Overlay only the exact originals named by a scoped status repair receipt."""
    receipts = status_receipts(audits, box_ids=box_ids)
    if not receipts:
        return audits
    by_id = {audit.pk: audit for audit in audits}
    replaced = {}
    for receipt in sorted(receipts, key=lambda row: row.pk):
        replaced[receipt.pk] = None
        for change in receipt.metadata["audit_changes"]:
            if not isinstance(change, dict) or type(change.get("id")) is not int:
                continue
            original = replaced.get(change["id"], by_id.get(change["id"]))
            if (
                original is None
                or original.pk >= receipt.pk
                or original.organization_id != receipt.organization_id
                or original.object_type != "box"
                or original.action != "update"
                or not isinstance(original.metadata, dict)
                or original.metadata != change.get("before")
                or (
                    "box_id" in original.metadata
                    and original.metadata["box_id"] != receipt.metadata["box_id"]
                )
                or "after" not in change
            ):
                continue
            after = change["after"]
            if after is None:
                replaced[original.pk] = None
            elif isinstance(after, dict):
                effective = copy(original)
                effective.metadata = after
                effective.is_status_repair_overlay = True
                replaced[original.pk] = effective
    return [
        row for audit in audits if (row := replaced.get(audit.pk, audit)) is not None
    ]


def reopened_measurement_days(box):
    """The date-only [old stop, new stop) exception for an inactive box's records."""
    if box.status != Box.Status.INACTIVE or box.deactivated_on is None:
        return None
    audits = list(
        box_audits(organization_id=box.organization_id, box_ids=[box.pk])
        .filter(Q(metadata__transition__isnull=False) | Q(metadata__event=EVENT))
        .order_by("-created_at", "-pk")
    )
    latest = next(iter(audits), None)
    if latest is None or latest not in status_receipts(audits, box_ids={box.pk}):
        return None
    if latest.metadata.get("operation") != "extend_to_date":
        return None
    effective = effective_status_audits(audits, box_ids={box.pk})
    stop = next(
        (
            audit
            for audit in effective
            if audit.pk == latest.metadata.get("stop_audit_id")
        ),
        None,
    )
    if stop is None or not getattr(stop, "is_status_repair_overlay", False):
        return None
    try:
        previous = date.fromisoformat(latest.metadata["before"]["deactivated_on"])
        end = parse_datetime(stop.metadata["changed_at"]).astimezone(PARIS).date()
    except (AttributeError, KeyError, TypeError, ValueError):
        return None
    return (previous, end) if previous < end == box.deactivated_on else None
