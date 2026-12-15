"""Transactional channel linking and physical probe replacement."""

from django.core.exceptions import ValidationError
from django.db import transaction
from django.utils import timezone

from apps.audit.models import AuditLog
from apps.cultures.models import ThermalZone
from apps.organizations.models import Organization

from .models import Probe, ProbeLocationAssignment
from .probe_assignments import (
    ProbeAssignmentError,
    add_probe_assignment,
    end_probe_assignment,
)


def create_initial_probe_assignment(probe, *, created_by=None, effective_at=None):
    return ProbeLocationAssignment.objects.create(
        probe=probe,
        thermal_zone=probe.thermal_zone,
        valid_from=effective_at or timezone.now(),
        created_by=created_by,
        inferred=False,
    )


def _ensure_current_assignment(probe, effective_at):
    assignment = ProbeLocationAssignment.objects.filter(
        probe=probe,
        thermal_zone_id=probe.thermal_zone_id,
        valid_to__isnull=True,
    ).first()
    if assignment is None:
        create_initial_probe_assignment(probe, effective_at=effective_at)


def _close_open_assignments(probe, effective_at, *, thermal_zone_id=None):
    assignments = probe.location_assignments.filter(valid_to__isnull=True)
    if thermal_zone_id is not None:
        assignments = assignments.filter(thermal_zone_id=thermal_zone_id)
    assignments.update(valid_to=effective_at)


def _snapshot(probe):
    return {
        "code": probe.code,
        "thermal_zone_id": probe.thermal_zone_id,
        "location": probe.location,
        "is_active": probe.is_active,
    }


def _audit(probe, action, before, **metadata):
    AuditLog.objects.create(
        organization_id=probe.organization_id,
        user=None,
        action=action,
        object_type="probe",
        object_id=probe.code,
        description=f"iMinilide probe linked: {probe.code} -> {probe.thermal_zone.name}",
        metadata={
            "probe_id": probe.pk,
            "thermal_zone_id": probe.thermal_zone_id,
            "external_serial": probe.external_serial,
            "external_channel": probe.external_channel,
            "before": before,
            "source": "management_command",
            **metadata,
        },
    )


@transaction.atomic
def link_probe(
    *, organization, zone, serial, channel, code, location="", replace=False
):
    # Serialize even the first link, when no channel row exists to lock yet.
    Organization.objects.select_for_update().get(pk=organization.pk)
    if zone.organization_id != organization.pk:
        raise ValidationError("The destination zone must belong to this organization.")
    channel_probes = Probe.objects.filter(
        probe_type=Probe.ProbeType.IMINILIDE,
        external_serial=serial,
        external_channel=channel,
    )
    if channel_probes.exclude(organization=organization).exists():
        raise ValidationError(
            "This logger channel is already linked in another organization."
        )
    zone_ids = set(channel_probes.values_list("thermal_zone_id", flat=True)) | {zone.pk}
    list(ThermalZone.objects.select_for_update().filter(pk__in=zone_ids).order_by("pk"))
    predecessors = list(channel_probes.select_for_update().order_by("pk"))
    active = next((probe for probe in predecessors if probe.is_active), None)
    previous = active or (predecessors[-1] if predecessors else None)
    if replace and previous is None:
        raise ValidationError(
            "There is no existing probe to replace for this logger channel."
        )
    created = active is None or replace
    probe = (
        Probe(
            organization=organization,
            thermal_zone=zone,
            probe_type=Probe.ProbeType.IMINILIDE,
            external_serial=serial,
            external_channel=channel,
        )
        if created
        else active
    )
    if (
        Probe.objects.filter(organization=organization, code=code)
        .exclude(pk=probe.pk)
        .exists()
    ):
        raise ValidationError(
            f"Another probe already uses the code {code}. Use a new unique code for replacement."
        )
    before = None if created else _snapshot(probe)
    previous_before = _snapshot(previous) if replace else None
    effective_at = timezone.now()
    previous_zone_id = probe.thermal_zone_id
    if replace:
        for assignment in previous.location_assignments.filter(valid_to__isnull=True):
            end_probe_assignment(
                organization_id=organization.pk,
                assignment_id=assignment.pk,
                actor=None,
                now=effective_at,
            )
        previous.is_active = False
        previous.save(update_fields=["is_active"])
    elif previous_zone_id != zone.pk:
        for assignment in probe.location_assignments.filter(
            valid_to__isnull=True, thermal_zone_id=previous_zone_id
        ):
            end_probe_assignment(
                organization_id=organization.pk,
                assignment_id=assignment.pk,
                actor=None,
                now=effective_at,
            )
    probe.thermal_zone = zone
    probe.code = code
    probe.location = location
    probe.is_active = True
    probe.save()
    if not ProbeLocationAssignment.objects.filter(
        probe=probe, thermal_zone=zone, valid_to__isnull=True
    ).exists():
        try:
            add_probe_assignment(
                organization_id=organization.pk,
                probe_id=probe.pk,
                zone_id=zone.pk,
                actor=None,
                now=effective_at,
            )
        except ProbeAssignmentError as error:
            raise ValidationError(str(error)) from error
    if replace:
        _audit(
            previous,
            AuditLog.Action.UPDATE,
            previous_before,
            replacement_probe_id=probe.pk,
        )
    _audit(
        probe,
        AuditLog.Action.CREATION if created else AuditLog.Action.UPDATE,
        before,
        **({"replaced_probe_id": previous.pk} if replace else {}),
    )
    return probe, created
