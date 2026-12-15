"""Transactional probe assignment writes and assignment-aware daily history."""

from datetime import datetime, time
from zoneinfo import ZoneInfo

from django.conf import settings
from django.core.exceptions import ValidationError
from django.db import IntegrityError, transaction
from django.db.models import Min
from django.utils import timezone

from apps.audit.models import AuditLog
from apps.audit.writer import (
    prepare_audit_action,
    resolve_location_fact,
    resolve_probe_fact,
)
from apps.cultures.models import BoxLocation, ThermalZone

from .models import (
    DailyTemperature,
    Probe,
    ProbeLocationAssignment,
    ProbeTemperatureBucket,
    TemperatureMeasurement,
)


class ProbeAssignmentError(Exception):
    """A refused assignment transition with a safe message for the API."""


def location_history_start(zone, *, using="default"):
    """Resolve a location's earliest trustworthy instant for its first assignment."""
    creation = (
        AuditLog.objects.using(using)
        .filter(
            organization_id=zone.organization_id,
            action=AuditLog.Action.CREATION,
            object_type="thermal_zone",
            metadata__thermal_zone_id=zone.pk,
        )
        .order_by("created_at", "pk")
        .values_list("created_at", flat=True)
        .first()
    )
    if creation is not None:
        return creation

    evidence = []
    daily = (
        DailyTemperature.objects.using(using)
        .filter(thermal_zone_id=zone.pk)
        .aggregate(first=Min("date"))["first"]
    )
    if daily is not None:
        evidence.append(
            datetime.combine(daily, time.min, tzinfo=ZoneInfo(settings.TIME_ZONE))
        )
    movement = (
        BoxLocation.objects.using(using)
        .filter(thermal_zone_id=zone.pk)
        .aggregate(first=Min("starts_at"))["first"]
    )
    if movement is not None:
        evidence.append(movement)
    if evidence:
        return min(evidence)
    raise ProbeAssignmentError(
        "The location has no reliable creation time or historical evidence; "
        "its first probe assignment cannot be backfilled safely."
    )


def _audit(assignment, *, actor, action_code):
    action = (
        AuditLog.Action.CREATION
        if action_code == "probe_location_assignment_created"
        else AuditLog.Action.UPDATE
    )
    envelope = prepare_audit_action(
        action_code,
        action=action,
        object_type="probe",
        facts={
            "probe": resolve_probe_fact(assignment.probe),
            "location": resolve_location_fact(assignment.thermal_zone),
        },
    )
    AuditLog.objects.create(
        organization_id=assignment.thermal_zone.organization_id,
        user=actor,
        action=action,
        object_type="probe",
        object_id=assignment.probe.code,
        description=f"Probe assignment {'created' if action == AuditLog.Action.CREATION else 'ended'}: {assignment.probe.code} -> {assignment.thermal_zone.name}",
        metadata={
            "event": action_code,
            "action": envelope,
            "probe_id": assignment.probe_id,
            "thermal_zone_id": assignment.thermal_zone_id,
            "valeurs": {
                "code": assignment.probe.code,
                "location": assignment.thermal_zone.name,
                "valid_from": assignment.valid_from.isoformat(),
                "valid_to": assignment.valid_to.isoformat()
                if assignment.valid_to
                else None,
            },
        },
    )


def _first_assignment_fill(assignment, *, now):
    """Fill empty probe-derived days from all stored data since location creation.

    A condensed period beginning before the location existed is excluded whole;
    it cannot be split after its raw measurements have been deleted. Bucket facts
    are copied, not moved, because shared probes contribute to every assignment.
    """
    from .probe_collection import recompute_daily_temperature

    start = assignment.valid_from
    raw_days = TemperatureMeasurement.objects.filter(
        probe_id=assignment.probe_id, measured_at__gte=start, measured_at__lte=now
    ).values_list("measured_at", flat=True)
    source_buckets_by_period = {}
    for bucket in (
        ProbeTemperatureBucket.objects.filter(
            probe_id=assignment.probe_id,
            period_start__gte=start,
            last_measured_at__lte=now,
        )
        .exclude(location_assignment=assignment)
        .order_by("period_start", "pk")
    ):
        source_buckets_by_period.setdefault(bucket.period_start, bucket)
    source_buckets = source_buckets_by_period.values()
    existing_periods = set(
        ProbeTemperatureBucket.objects.filter(
            probe_id=assignment.probe_id,
            location_assignment=assignment,
        ).values_list("period_start", flat=True)
    )
    ProbeTemperatureBucket.objects.bulk_create(
        [
            ProbeTemperatureBucket(
                probe_id=bucket.probe_id,
                location_assignment=assignment,
                period_start=bucket.period_start,
                period_minutes=bucket.period_minutes,
                last_measured_at=bucket.last_measured_at,
                last_temperature_c=bucket.last_temperature_c,
                min_temperature_c=bucket.min_temperature_c,
                average_temperature_c=bucket.average_temperature_c,
                max_temperature_c=bucket.max_temperature_c,
                measurement_count=bucket.measurement_count,
                temperature_sum_c=bucket.temperature_sum_c,
            )
            for bucket in source_buckets
            if bucket.period_start not in existing_periods
        ]
    )
    bucket_days = ProbeTemperatureBucket.objects.filter(
        probe_id=assignment.probe_id,
        location_assignment=assignment,
        period_start__gte=start,
        last_measured_at__lte=now,
    ).values_list("period_start", flat=True)
    day_zone = ZoneInfo(settings.TIME_ZONE)
    days = {instant.astimezone(day_zone).date() for instant in raw_days}
    days.update(instant.astimezone(day_zone).date() for instant in bucket_days)
    for day in sorted(days):
        existing = DailyTemperature.objects.filter(
            thermal_zone_id=assignment.thermal_zone_id, date=day
        ).first()
        if existing is not None and not existing.computed_from_probes:
            continue
        recompute_daily_temperature(
            assignment.thermal_zone_id,
            day,
            organization_id=assignment.thermal_zone.organization_id,
        )


@transaction.atomic
def add_probe_assignment(*, organization_id, probe_id, zone_id, actor, now=None):
    """Add a probe to a location now, or historically for its first assignment.

    Locks the institution, location, and probe in a stable order. Audit and any
    initial daily-history fill share the assignment transaction.
    """
    now = now or timezone.now()
    from apps.organizations.models import Organization

    Organization.objects.select_for_update().get(pk=organization_id)
    zone = (
        ThermalZone.objects.select_for_update()
        .filter(pk=zone_id, organization_id=organization_id)
        .first()
    )
    if zone is None:
        raise ProbeAssignmentError("Location not found in the active institution.")
    probe = (
        Probe.objects.select_for_update()
        .filter(pk=probe_id, organization_id=organization_id)
        .first()
    )
    if probe is None:
        raise ProbeAssignmentError("Probe not found in the active institution.")
    if ProbeLocationAssignment.objects.filter(
        probe=probe, thermal_zone=zone, valid_to__isnull=True
    ).exists():
        raise ProbeAssignmentError("This probe is already assigned to this location.")

    had_assignments = ProbeLocationAssignment.objects.filter(thermal_zone=zone).exists()
    start = now if had_assignments else location_history_start(zone)

    assignment = ProbeLocationAssignment(
        probe=probe,
        thermal_zone=zone,
        valid_from=start,
        created_by=actor,
        inferred=False,
    )
    try:
        assignment.full_clean(validate_constraints=False)
        assignment.save()
    except (ValidationError, IntegrityError) as error:
        raise ProbeAssignmentError(
            "This probe already has an overlapping assignment to this location."
        ) from error
    assignment = ProbeLocationAssignment.objects.select_related(
        "probe", "thermal_zone"
    ).get(pk=assignment.pk)
    _audit(assignment, actor=actor, action_code="probe_location_assignment_created")
    if not had_assignments:
        _first_assignment_fill(assignment, now=now)
    return assignment


@transaction.atomic
def end_probe_assignment(*, organization_id, assignment_id, actor, now=None):
    """End an open assignment at the current instant without rewriting history."""
    now = now or timezone.now()
    from apps.organizations.models import Organization

    Organization.objects.select_for_update().get(pk=organization_id)
    assignment = (
        ProbeLocationAssignment.objects.select_for_update()
        .select_related("probe", "thermal_zone")
        .filter(
            pk=assignment_id,
            probe__organization_id=organization_id,
            thermal_zone__organization_id=organization_id,
            valid_to__isnull=True,
        )
        .first()
    )
    if assignment is None:
        raise ProbeAssignmentError(
            "Open assignment not found in the active institution."
        )
    if now <= assignment.valid_from:
        raise ProbeAssignmentError("Assignment cannot end before its start.")
    assignment.valid_to = now
    assignment.save(update_fields=["valid_to"])
    _audit(assignment, actor=actor, action_code="probe_location_assignment_ended")
    return assignment
