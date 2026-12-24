"""HTTP contract for listing, previewing and applying inactive-status repairs.

Every route requires the explicit ``X-Organization-Id`` context. The box is
looked up in that institution first (another institution's box is a 404), then
the caller must administer it before any repair query runs. The service in
``inactive_status_repairs`` owns every repair rule and rechecks the Admin; this
module only parses the selection, explains the plan and maps refusals to HTTP.
Responses are ``no-store``.
"""

import re

from django.shortcuts import get_object_or_404
from django.utils.cache import patch_vary_headers
from django.utils.dateparse import parse_date, parse_datetime
from rest_framework import status
from rest_framework.exceptions import PermissionDenied
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response
from rest_framework.views import APIView

from apps.accounts.permissions import (
    get_required_active_organization_from_request,
    user_can_administer_organization,
)
from apps.audit.models import AuditLog

from .inactive_status_receipts import EVENT
from .inactive_status_repairs import (
    InactiveStatusRepairRefused,
    apply_inactive_status_repair,
    list_inactive_status_repairs,
    plan_inactive_status_repair,
)
from .models import MOVEMENT_WEEK_TIME_ZONE as PARIS, Box, ThermalZone

INVALID = "inactive_repair_invalid"
INVALID_DETAIL = (
    "The repair requires a matching operation, audit, and date or location."
)
REFUSAL_STATUS = {
    "inactive_repair_not_found": status.HTTP_404_NOT_FOUND,
    "inactive_repair_forbidden": status.HTTP_403_FORBIDDEN,
    INVALID: status.HTTP_400_BAD_REQUEST,
    "inactive_repair_zone_invalid": status.HTTP_400_BAD_REQUEST,
    "inactive_repair_end_invalid": status.HTTP_400_BAD_REQUEST,
}
# Only these dated facts leave the service. Raw IDs such as ``movement_id`` are
# ambiguous between a movement and a reconstructed movement and stay internal.
PUBLIC_FACTS = (
    "blocking_event",
    "blocking_movement",
    "blocking_historical_movement",
    "blocking_record",
    "blocking_transplant",
    "conflicting_movement_id",
    "iso_week_start",
    "iso_year",
    "iso_week",
    "stopped_on",
    "latest_end_on",
)
FINGERPRINT = re.compile(r"[0-9a-f]{64}")
ISO_DATE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}")


def _refusal(exc):
    facts = {
        key: exc.blocking[key]
        for key in PUBLIC_FACTS
        if exc.blocking.get(key) is not None
    }
    return Response(
        {"code": exc.code, "detail": str(exc), **facts},
        status=REFUSAL_STATUS.get(exc.code, status.HTTP_409_CONFLICT),
    )


def _invalid():
    return InactiveStatusRepairRefused(INVALID, INVALID_DETAIL)


def _integer(value, *, query):
    """A JSON integer, or the decimal digits of a query string parameter."""
    if type(value) is int and not query:
        return value
    if query and isinstance(value, str) and value.isascii() and value.isdigit():
        return int(value)
    raise _invalid()


def _date(value):
    """A local ``YYYY-MM-DD`` date only, without the ISO basic format."""
    if not isinstance(value, str) or not ISO_DATE.fullmatch(value):
        raise _invalid()
    try:
        return parse_date(value)
    except ValueError as exc:
        raise _invalid() from exc


def _selection(data, *, query):
    """Parse the exact selection; the service validates the combination."""
    selection = {
        "stop_audit_id": _integer(data.get("stop_audit_id"), query=query),
        "operation": data.get("operation"),
    }
    if not isinstance(selection["operation"], str):
        raise _invalid()
    if "end_on" in data:
        selection["end_on"] = _date(data["end_on"])
    if "zone_id" in data:
        selection["zone_id"] = _integer(data["zone_id"], query=query)
    return selection


class InactiveStatusRepairAPIView(APIView):
    permission_classes = [IsAuthenticated]

    def handle_exception(self, exc):
        if isinstance(exc, InactiveStatusRepairRefused):
            return _refusal(exc)
        return super().handle_exception(exc)

    def finalize_response(self, request, response, *args, **kwargs):
        response = super().finalize_response(request, response, *args, **kwargs)
        response["Cache-Control"] = "no-store"
        patch_vary_headers(response, ["Cookie"])
        return response

    def admin_box(self, request, box_id):
        organization = get_required_active_organization_from_request(request)
        # SECURITY: Scope the lookup first: another institution's box is a 404.
        box = get_object_or_404(
            Box.objects.select_related("organization"),
            organization=organization,
            merged_into__isnull=True,
            pk=box_id,
        )
        # Refuse before any repair query: other roles cost one membership read.
        if not user_can_administer_organization(request.user, box.organization):
            raise PermissionDenied(
                {
                    "code": "inactive_repair_forbidden",
                    "detail": "Only an institution admin can repair inactive history.",
                }
            )
        return box

    def scope(self, request, box):
        return {
            "organization_id": box.organization_id,
            "box_id": box.pk,
            "actor_id": request.user.pk,
        }


class InactiveStatusRepairListAPIView(InactiveStatusRepairAPIView):
    """The lifecycle events of one box with the repairs the service plans now.

    Kept off the box detail and lists: each option is a full service plan.
    """

    def get(self, request, box_id):
        box = self.admin_box(request, box_id)
        events = list_inactive_status_repairs(**self.scope(request, box))
        return Response({"results": events})


class InactiveStatusRepairPreviewAPIView(InactiveStatusRepairAPIView):
    """Read-only preview of one selection; it writes nothing, audits included."""

    def get(self, request, box_id):
        box = self.admin_box(request, box_id)
        selection = _selection(request.query_params, query=True)
        plan = plan_inactive_status_repair(**self.scope(request, box), **selection)
        return Response(explain_plan(box, plan))


class InactiveStatusRepairApplyAPIView(InactiveStatusRepairAPIView):
    """Apply a previewed selection when its fingerprint still matches."""

    def post(self, request, box_id):
        box = self.admin_box(request, box_id)
        if not isinstance(request.data, dict):
            raise _invalid()
        selection = _selection(request.data, query=False)
        fingerprint = request.data.get("expected_fingerprint")
        if not isinstance(fingerprint, str) or not FINGERPRINT.fullmatch(fingerprint):
            raise _invalid()
        try:
            receipt = apply_inactive_status_repair(
                **self.scope(request, box),
                **selection,
                expected_fingerprint=fingerprint,
            )
            replayed = False
        except InactiveStatusRepairRefused as exc:
            # The same request repeated after success finds its own receipt:
            # the fingerprint covers the box, selection and history, and the
            # receipt must also be this caller's own.
            receipt = (
                _receipt(box, request.user, selection, fingerprint)
                if exc.code == "inactive_repair_stale"
                else None
            )
            if receipt is None:
                raise
            replayed = True
        return Response(
            {
                "receipt_id": receipt.pk,
                "operation": receipt.metadata["operation"],
                "stop_audit_id": receipt.metadata["stop_audit_id"],
                "fingerprint": receipt.metadata["fingerprint"],
                "replayed": replayed,
            }
        )


def _receipt(box, user, selection, fingerprint):
    return (
        AuditLog.objects.filter(
            organization_id=box.organization_id,
            user=user,
            object_type="box",
            metadata__event=EVENT,
            metadata__box_id=box.pk,
            metadata__stop_audit_id=selection["stop_audit_id"],
            metadata__operation=selection["operation"],
            metadata__fingerprint=fingerprint,
        )
        .order_by("pk")
        .first()
    )


def _zone_ids(plan):
    ids = {plan["before"]["thermal_zone_id"], plan["after"]["thermal_zone_id"]}
    for change in plan["period_changes"]:
        ids.update(
            row["thermal_zone_id"] for row in (change["before"], change["after"]) if row
        )
    for change in (plan["movement_change"], plan["next_departure_change"]):
        if change is None:
            continue
        for row in (change["before"], change["after"]):
            if row:
                ids.update((row["from_thermal_zone_id"], row["to_thermal_zone_id"]))
    return ids - {None}


def explain_plan(box, plan):
    """What the repair removes, changes, creates and keeps, with dates and locations.

    Locations are read in the box's institution only; an ID from anywhere else
    would be returned as null, never named.
    """
    zones = {
        row["id"]: row
        for row in ThermalZone.objects.filter(
            organization_id=box.organization_id, pk__in=_zone_ids(plan)
        ).values("id", "name")
    }
    audit_ids = [change["id"] for change in plan["audit_changes"]]
    created = dict(
        AuditLog.objects.filter(
            organization_id=box.organization_id, pk__in=audit_ids
        ).values_list("pk", "created_at")
    )

    def location(zone_id):
        return zones.get(zone_id) if zone_id is not None else None

    def state(values):
        return {
            "status": values["status"],
            "location": location(values["thermal_zone_id"]),
            "deactivated_on": values["deactivated_on"],
            "stop_reason": values["stop_reason"],
            "stop_reason_missing_from_history": values[
                "stop_reason_missing_from_history"
            ],
        }

    def at(metadata, audit_id):
        changed = metadata.get("changed_at")
        instant = (
            parse_datetime(changed)
            if isinstance(changed, str)
            else created.get(audit_id)
        )
        return instant.isoformat() if instant else None

    events = []
    for change in plan["audit_changes"]:
        before, after = change["before"], change["after"]
        if "transition" not in before:
            continue  # Movement and closure audits follow the movement changes.
        events.append(
            {
                "audit_id": change["id"],
                "transition": before["transition"],
                "at": at(before, change["id"]),
                "effect": "removed" if after is None else "changed",
                "after": None
                if after is None
                else {"transition": after["transition"], "at": at(after, change["id"])},
            }
        )

    def period(row):
        if row is None:
            return None
        return {
            "id": row["id"],
            "location": location(row["thermal_zone_id"]),
            "starts_at": row["starts_at"],
            "ends_at": row["ends_at"],
            "end_date_unknown": row["end_date_unknown"],
        }

    periods = [
        {
            "effect": "created"
            if change["before"] is None
            else "removed"
            if change["after"] is None
            else "changed",
            "before": period(change["before"]),
            "after": period(change["after"]),
        }
        for change in plan["period_changes"]
    ]

    def movement(row):
        if row is None:
            return None
        return {
            "id": row["movement_id"],
            "kind": row["movement_kind"],
            "moved_at": row["moved_at"],
            "date": parse_datetime(row["moved_at"])
            .astimezone(PARIS)
            .date()
            .isoformat(),
            "from_location": location(row["from_thermal_zone_id"]),
            "to_location": location(row["to_thermal_zone_id"]),
            "note": row["note"],
        }

    movements = []
    if (change := plan["movement_change"]) is not None:
        movements.append(
            {
                "role": "reactivation",
                "effect": "removed" if change["after"] is None else "reclassified",
                "before": movement(change["before"]),
                "after": movement(change["after"]),
            }
        )
    if (change := plan["next_departure_change"]) is not None:
        movements.append(
            {
                "role": "next_departure",
                # The date, locations and note never change; only the link may.
                "effect": "relinked"
                if change["before"] != change["after"]
                else "unchanged",
                "before": movement(change["before"]),
                "after": movement(change["after"]),
            }
        )
    return {
        "box_id": box.pk,
        "operation": plan["operation"],
        "stop_audit_id": plan["stop_audit_id"],
        "fingerprint": plan["fingerprint"],
        "status": {"before": state(plan["before"]), "after": state(plan["after"])},
        "events": events,
        "periods": periods,
        "movements": movements,
    }
