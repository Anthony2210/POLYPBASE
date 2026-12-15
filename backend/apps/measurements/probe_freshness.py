"""Freshness of actively collected iMinilide probes, for the ops alert.

The collection command succeeds even when the cloud answers with no new
data, so a silent probe needs its own check: an active collected probe whose
latest reading is older than PROBE_FRESHNESS_THRESHOLD_MINUTES is stale and
reported to the admins by ``manage.py check_probe_freshness``.
"""

from dataclasses import dataclass
from datetime import datetime, timedelta

from django.db.models import OuterRef, Q, Subquery

from .models import (
    ProbeLocationAssignment,
    ProbeTemperatureBucket,
    TemperatureMeasurement,
)
from .probe_collection import collected_probes


@dataclass
class StaleProbe:
    code: str
    organization_name: str
    zone_name: str
    location: str
    last_reading_at: datetime | None
    minutes_since_last: int | None


def stale_collected_probes(*, now, threshold_minutes):
    """Return the active collected probes whose latest reading is too old.

    The latest instant is read from both storage tiers in one statement, the
    same subquery pair as ``latest_zone_reading_at``: the per-minute
    ``TemperatureMeasurement`` rows and the condensed ``ProbeTemperatureBucket``
    rows (their ``last_measured_at``). A probe is stale when that instant is
    missing or strictly older than ``now - threshold``; exactly at the
    threshold it is still fresh, matching ``zone_probe_monitoring``. Only
    timestamps are read, never a temperature value. Inactive probes are never
    reported.
    """
    threshold = timedelta(minutes=threshold_minutes)
    current_assignments = (
        ProbeLocationAssignment.objects.filter(
            probe_id=OuterRef("pk"),
            valid_from__lte=now,
        )
        .filter(Q(valid_to__isnull=True) | Q(valid_to__gt=now))
        .order_by("valid_from", "pk")
    )
    probes = (
        collected_probes()
        .filter(is_active=True, pk__in=current_assignments.values("probe_id"))
        .select_related("organization")
        .annotate(
            assignment_valid_from=Subquery(
                current_assignments.values("valid_from")[:1]
            ),
            assigned_zone_name=Subquery(
                current_assignments.values("thermal_zone__name")[:1]
            ),
            latest_minute=Subquery(
                TemperatureMeasurement.objects.filter(probe_id=OuterRef("pk"))
                .order_by("-measured_at")
                .values("measured_at")[:1]
            ),
            latest_bucket=Subquery(
                ProbeTemperatureBucket.objects.filter(probe_id=OuterRef("pk"))
                .order_by("-last_measured_at")
                .values("last_measured_at")[:1]
            ),
        )
        .order_by("organization__name", "code")
    )
    stale = []
    for probe in probes:
        candidates = [
            instant
            for instant in (probe.latest_minute, probe.latest_bucket)
            if instant is not None
        ]
        last = max(candidates) if candidates else None
        if last is not None and last < probe.assignment_valid_from:
            last = None
        if last is None or now - last > threshold:
            stale.append(
                StaleProbe(
                    code=probe.code,
                    organization_name=probe.organization.name,
                    zone_name=probe.assigned_zone_name,
                    location=probe.location,
                    last_reading_at=last,
                    minutes_since_last=(
                        int((now - last).total_seconds() // 60)
                        if last is not None
                        else None
                    ),
                )
            )
    return stale


def freshness_alert_message(stale, *, threshold_minutes, local_now):
    """Compose the alert body: one line per stale probe, never a temperature."""
    lines = [
        "The following active iMinilide probes have had no new reading for more than "
        f"{threshold_minutes} minutes (PROBE_FRESHNESS_THRESHOLD_MINUTES):",
        "",
    ]
    for probe in stale:
        if probe.last_reading_at is None:
            last_reading = "no reading stored yet"
            minutes = ""
        else:
            last_reading = probe.last_reading_at.astimezone(local_now.tzinfo).strftime(
                "%Y-%m-%d %H:%M:%S %z"
            )
            minutes = f" | {probe.minutes_since_last} min since last reading"
        location = f" | location: {probe.location}" if probe.location else ""
        lines.append(
            f"- {probe.code} | institution: {probe.organization_name}"
            f" | zone: {probe.zone_name}{location} | last reading: {last_reading}{minutes}"
        )
    lines.extend(
        [
            "",
            f"Time: {local_now.strftime('%Y-%m-%d %H:%M:%S %z')}",
            "",
            "Inspect the collection journal on the VM:",
            "",
            "    journalctl -u polypbase-iminilide.service",
        ]
    )
    return "\n".join(lines) + "\n"
