"""Effective domain history, not the append-only audit journal."""

from copy import copy
from datetime import date, datetime, time, timedelta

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


def status_departure_changes(audits, *, box):
    """Yield the revision step for an origin-only repair, not unchanged links."""
    for audit in status_receipts(audits, box_ids={box.pk}):
        if (
            audit.organization_id != box.organization_id
            or audit.metadata.get("operation") != "cancel_pair"
        ):
            continue
        change = audit.metadata.get("next_departure_change")
        if not isinstance(change, dict) or type(change.get("movement_id")) is not int:
            continue
        before, after = change.get("before"), change.get("after")
        if not isinstance(before, dict) or not isinstance(after, dict):
            continue
        origin = after.get("origin_location_id")
        if (
            type(origin) is int
            and origin != before.get("origin_location_id")
            and type(before.get("revision")) is int
            and {
                **before,
                "origin_location_id": origin,
                "revision": before["revision"] + 1,
            }
            == after
        ):
            yield audit, change


def effective_status_audits(audits, *, box_ids, keep_receipts=False):
    """Overlay only the exact originals named by a scoped status repair receipt."""
    receipts = status_receipts(audits, box_ids=box_ids)
    if not receipts:
        return audits
    by_id = {audit.pk: audit for audit in audits}
    replaced = {}
    for receipt in sorted(receipts, key=lambda row: row.pk):
        if not keep_receipts:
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


def repaired_last_tracked_on(audit):
    """Distinguish a repaired date-only label from the following stop instant."""
    if not getattr(audit, "is_status_repair_overlay", False):
        return None
    try:
        day = date.fromisoformat(audit.metadata["after"]["deactivated_on"])
        boundary = parse_datetime(audit.metadata["changed_at"])
        expected = datetime.combine(day + timedelta(days=1), time.min, tzinfo=PARIS)
    except (AttributeError, KeyError, OverflowError, TypeError, ValueError):
        return None
    return day if boundary == expected else None


def reopened_measurement_days(box):
    """Return [old stop, first untracked day) for an inactive box's records."""
    if box.status != Box.Status.INACTIVE or box.deactivated_on is None:
        return None
    audits = list(
        box_audits(organization_id=box.organization_id, box_ids=[box.pk])
        .filter(Q(metadata__transition__isnull=False) | Q(metadata__event=EVENT))
        .order_by("-created_at", "-pk")
    )
    effective = effective_status_audits(audits, box_ids={box.pk})
    stop = next((audit for audit in effective if "transition" in audit.metadata), None)
    last = repaired_last_tracked_on(stop)
    if last is None or last != box.deactivated_on:
        return None
    receipt = next(
        (
            row
            for row in status_receipts(audits, box_ids={box.pk})
            if row.metadata.get("operation") == "extend_to_date"
            and row.metadata.get("stop_audit_id") == stop.pk
        ),
        None,
    )
    if receipt is None:
        return None
    try:
        previous = date.fromisoformat(receipt.metadata["before"]["deactivated_on"])
    except (KeyError, TypeError, ValueError):
        return None
    return (previous, last + timedelta(days=1)) if previous < last else None
