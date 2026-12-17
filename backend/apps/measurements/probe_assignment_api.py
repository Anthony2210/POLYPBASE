"""Admin writes and location-scoped probe assignment facts."""

from django.db.models import Q
from django.shortcuts import get_object_or_404
from django.utils import timezone
from rest_framework.exceptions import ValidationError
from rest_framework.response import Response
from rest_framework.views import APIView

from apps.accounts.permissions import (
    get_active_admin_organization_ids,
    get_active_organization_ids,
)
from apps.cultures.models import ThermalZone

from .models import Probe, ProbeLocationAssignment
from .probe_assignments import (
    ProbeAssignmentError,
    add_probe_assignment,
    end_probe_assignment,
)
from .thermal_control import probe_observation_time, with_latest_probe_observations


def _latest_facts(probes):
    probes = with_latest_probe_observations(probes)
    results = []
    for probe in probes:
        raw, bucket = probe.latest_raw, probe.latest_bucket
        raw_at = probe_observation_time(raw)
        bucket_at = probe_observation_time(bucket)
        if raw_at is not None and (bucket_at is None or raw_at > bucket_at):
            selected = raw
        elif bucket_at is not None and (raw_at is None or bucket_at > raw_at):
            selected = bucket
        elif raw_at is not None and raw_at == bucket_at:
            selected = {
                "at": raw["at"],
                "temperature": raw["temperature"]
                if raw["temperature"] == bucket["temperature"]
                else None,
            }
        else:
            selected = None
        results.append((probe, selected))
    return results


def _facts(probe, observation, *, locations):
    observed_at = probe_observation_time(observation)
    return {
        "id": probe.pk,
        "code": probe.code,
        "physical_location": probe.location,
        "locations": locations,
        "last_reading_at": observed_at.isoformat() if observed_at else None,
        "last_temperature_c": observation["temperature"] if observation else None,
        "is_active": probe.is_active,
    }


class ThermalZoneProbeAssignmentsAPIView(APIView):
    """List location assignments for readers and add one as an institution admin."""

    def get(self, request, pk):
        zone = get_object_or_404(
            ThermalZone.objects.filter(
                organization_id__in=get_active_organization_ids(request)
            ),
            pk=pk,
        )
        now = timezone.now()
        assignments = ProbeLocationAssignment.objects.filter(
            thermal_zone=zone,
            probe__organization_id=zone.organization_id,
            valid_from__lte=now,
        ).filter(Q(valid_to__isnull=True) | Q(valid_to__gt=now))
        assignment_by_probe = {
            assignment.probe_id: assignment for assignment in assignments
        }
        probes = Probe.objects.filter(
            organization_id=zone.organization_id, pk__in=assignment_by_probe
        ).select_related("thermal_zone")

        other_locations = {}
        all_current = (
            ProbeLocationAssignment.objects.filter(
                probe_id__in=probes.values("pk"),
                thermal_zone__organization_id=zone.organization_id,
                valid_from__lte=now,
            )
            .filter(Q(valid_to__isnull=True) | Q(valid_to__gt=now))
            .select_related("thermal_zone")
        )
        for assignment in all_current:
            other_locations.setdefault(assignment.probe_id, []).append(
                {
                    "id": assignment.thermal_zone_id,
                    "name": assignment.thermal_zone.name,
                }
            )
        details = []
        for probe, observation in _latest_facts(probes.order_by("code")):
            assignment = assignment_by_probe[probe.pk]
            placement = probe.thermal_zone
            facts = _facts(
                probe,
                observation,
                locations=[
                    location
                    for location in other_locations.get(probe.pk, [])
                    if location["id"] != zone.pk
                ],
            )
            facts.update(
                assignment_id=assignment.pk,
                valid_from=assignment.valid_from,
                valid_to=assignment.valid_to,
                placed_in=(
                    {"id": placement.pk, "name": placement.name}
                    if placement is not None
                    and placement.organization_id == zone.organization_id
                    else None
                ),
            )
            details.append(facts)
        return Response(
            {"location_id": zone.pk, "probes": details},
            headers={"Cache-Control": "no-store"},
        )

    def post(self, request, pk):
        organization_ids = get_active_admin_organization_ids(request)
        zone = get_object_or_404(
            ThermalZone.objects.filter(organization_id__in=organization_ids), pk=pk
        )
        if set(request.data) - {"probe_id"}:
            raise ValidationError(
                {
                    "detail": "Only probe_id is accepted; assignments start now or at the first location's creation."
                }
            )
        probe_id = request.data.get("probe_id")
        if probe_id is None:
            raise ValidationError({"probe_id": "This field is required."})
        try:
            assignment = add_probe_assignment(
                organization_id=zone.organization_id,
                probe_id=probe_id,
                zone_id=zone.pk,
                actor=request.user,
            )
        except ProbeAssignmentError as error:
            raise ValidationError({"detail": str(error)}) from error
        return Response(
            {
                "id": assignment.pk,
                "probe_id": assignment.probe_id,
                "location_id": assignment.thermal_zone_id,
                "valid_from": assignment.valid_from,
                "valid_to": assignment.valid_to,
            },
            status=201,
        )


class ThermalZoneProbeCandidatesAPIView(APIView):
    """Admin-only institution-scoped list for an assignment chooser."""

    def get(self, request, pk):
        zone = get_object_or_404(
            ThermalZone.objects.filter(
                organization_id__in=get_active_admin_organization_ids(request)
            ),
            pk=pk,
        )
        now = timezone.now()
        probes = (
            Probe.objects.filter(organization_id=zone.organization_id)
            .select_related("thermal_zone")
            .order_by("code")
        )
        locations_by_probe = {}
        for assignment in (
            ProbeLocationAssignment.objects.filter(
                probe_id__in=probes.values("pk"),
                thermal_zone__organization_id=zone.organization_id,
                valid_from__lte=now,
            )
            .filter(Q(valid_to__isnull=True) | Q(valid_to__gt=now))
            .select_related("thermal_zone")
        ):
            locations_by_probe.setdefault(assignment.probe_id, []).append(
                {
                    "id": assignment.thermal_zone_id,
                    "name": assignment.thermal_zone.name,
                }
            )
        return Response(
            {
                "probes": [
                    _facts(
                        probe,
                        observation,
                        locations=locations_by_probe.get(probe.pk, []),
                    )
                    for probe, observation in _latest_facts(probes)
                ]
            },
            headers={"Cache-Control": "no-store"},
        )


class ProbeLocationAssignmentEndAPIView(APIView):
    """End an open assignment at the current instant as an institution admin."""

    def post(self, request, assignment_id):
        organization_ids = get_active_admin_organization_ids(request)
        assignment = get_object_or_404(
            ProbeLocationAssignment.objects.filter(
                probe__organization_id__in=organization_ids,
                thermal_zone__organization_id__in=organization_ids,
                valid_to__isnull=True,
            ),
            pk=assignment_id,
        )
        if request.data:
            raise ValidationError(
                {"detail": "Assignment end times are set by the server to now."}
            )
        try:
            assignment = end_probe_assignment(
                organization_id=assignment.probe.organization_id,
                assignment_id=assignment.pk,
                actor=request.user,
            )
        except ProbeAssignmentError as error:
            raise ValidationError({"detail": str(error)}) from error
        return Response({"id": assignment.pk, "valid_to": assignment.valid_to})
