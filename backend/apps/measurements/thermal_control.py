"""Current, equally weighted probe observations, separate from daily aggregates."""

from datetime import timedelta
from decimal import Decimal

from django.db import connection
from django.db.models import (
    Case,
    CharField,
    Count,
    F,
    Max,
    Min,
    OuterRef,
    Q,
    Subquery,
    Value,
    When,
)
from django.db.models.functions import Cast, JSONObject
from django.utils import timezone
from django.utils.dateparse import parse_datetime

from .models import (
    Probe,
    ProbeLocationAssignment,
    ProbeTemperatureBucket,
    TemperatureMeasurement,
)


def with_latest_probe_observations(probes):
    """Attach both storage tiers in one statement to an already scoped probe queryset."""
    # Pack the timestamp and exact decimal text together so each latest row is
    # found only once, without routing the temperature through a JSON float.
    raw = (
        TemperatureMeasurement.objects.filter(probe_id=OuterRef("pk"))
        .order_by(
            "-measured_at",
        )
        .values(
            observation=JSONObject(
                at=F("measured_at"),
                temperature=Cast("temperature_c", CharField()),
            )
        )
    )
    bucket_scope = ProbeTemperatureBucket.objects.all()
    # This scalar lives inside the tie aggregate: skip that bucket query and
    # correlate to the outer Probe, not the bucket's primary key.
    latest_for_ties = (
        bucket_scope.filter(
            probe_id=OuterRef(OuterRef("pk")),
        )
        .order_by("-last_measured_at")
        .values("last_measured_at")[:1]
    )
    # Both the latest lookup and the exact-instant tie lookup use the composite
    # (probe, last_measured_at) index; never group the probe's full history.
    # The probe is already fixed, so aggregate the tied rows with no GROUP BY:
    # a constant values() key emits none, and a redundant GROUP BY probe_id
    # makes SQLite 3.50 fall back to the single-column foreign-key index.
    buckets = (
        bucket_scope.filter(
            probe_id=OuterRef("pk"),
            last_measured_at=Subquery(latest_for_ties),
        )
        .order_by()
        .values(single=Value(1))
        .annotate(
            total=Count("pk"),
            known=Count("last_temperature_c"),
            minimum=Min("last_temperature_c"),
            maximum=Max("last_temperature_c"),
        )
        .annotate(
            value=Case(When(total=F("known"), minimum=F("maximum"), then=F("minimum"))),
        )
    )
    bucket = buckets.values(
        observation=JSONObject(
            at=Max("last_measured_at"),
            temperature=Cast("value", CharField()),
        )
    )
    return probes.annotate(
        latest_raw=Subquery(raw[:1]),
        latest_bucket=Subquery(bucket[:1]),
    )


def probe_observation_time(observation):
    if observation is None or observation["at"] is None:
        return None
    instant = parse_datetime(observation["at"])
    # SQLite stores datetimes without offsets; PostgreSQL emits one in JSON.
    if timezone.is_naive(instant):
        return timezone.make_aware(instant, connection.timezone)
    return instant.astimezone(connection.timezone)


def _observation_temperature(observation):
    value = observation["temperature"]
    return Decimal(value) if value is not None else None


def thermal_control_probes(zone, *, now=None):
    now = now or timezone.now()
    assignment_start = (
        ProbeLocationAssignment.objects.filter(
            probe_id=OuterRef("pk"),
            thermal_zone_id=zone.pk,
            valid_from__lte=now,
        )
        .filter(Q(valid_to__isnull=True) | Q(valid_to__gt=now))
        .order_by()
        .values("valid_from")[:1]
    )
    probes = (
        Probe.objects.filter(
            organization_id=zone.organization_id,
            is_active=True,
        )
        .annotate(assignment_valid_from=Subquery(assignment_start))
        .filter(assignment_valid_from__isnull=False)
        .order_by()
    )
    return with_latest_probe_observations(probes).only("sampling_interval_seconds")


def zone_thermal_control(zone, *, now=None, probes=None):
    """Use only latest known observations aged 0 through three cadences inclusive.

    Exclusion counts are disjoint, in this precedence: invalid interval, no
    reading, future, stale, unavailable. Timestamp range and earliest expiry
    describe included probes only. No observations or aggregates are written.
    """
    now = now if now is not None else timezone.now()
    summary = {
        "evaluated_at": now,
        "temperature_c": None,
        "included_probe_count": 0,
        "oldest_measured_at": None,
        "newest_measured_at": None,
        "expires_at": None,
        "eligible_probe_count": 0,
        "no_reading_probe_count": 0,
        "stale_probe_count": 0,
        "unavailable_probe_count": 0,
        "future_probe_count": 0,
        "invalid_interval_probe_count": 0,
    }
    total = Decimal(0)
    if probes is None:
        probes = thermal_control_probes(zone, now=now)
    for probe in probes:
        summary["eligible_probe_count"] += 1
        interval = probe.sampling_interval_seconds
        if interval not in (60, 600, 900):
            summary["invalid_interval_probe_count"] += 1
            continue
        raw_at = probe_observation_time(probe.latest_raw)
        bucket_at = probe_observation_time(probe.latest_bucket)
        assignment_valid_from = getattr(probe, "assignment_valid_from", None)
        if assignment_valid_from is not None:
            if raw_at is not None and raw_at < assignment_valid_from:
                raw_at = None
            if bucket_at is not None and bucket_at < assignment_valid_from:
                bucket_at = None
        if raw_at is None and bucket_at is None:
            summary["no_reading_probe_count"] += 1
            continue
        if bucket_at is None or (raw_at is not None and raw_at > bucket_at):
            measured_at, value = raw_at, _observation_temperature(probe.latest_raw)
        else:
            measured_at, value = (
                bucket_at,
                _observation_temperature(probe.latest_bucket),
            )
            if (
                raw_at == bucket_at
                and _observation_temperature(probe.latest_raw) != value
            ):
                value = None
        expires_at = measured_at + timedelta(seconds=3 * interval)
        if measured_at > now:
            summary["future_probe_count"] += 1
        elif now > expires_at:
            summary["stale_probe_count"] += 1
        elif value is None:
            summary["unavailable_probe_count"] += 1
        else:
            total += value
            summary["included_probe_count"] += 1
            oldest, newest, expiry = (
                summary["oldest_measured_at"],
                summary["newest_measured_at"],
                summary["expires_at"],
            )
            summary["oldest_measured_at"] = (
                min(oldest, measured_at) if oldest is not None else measured_at
            )
            summary["newest_measured_at"] = (
                max(newest, measured_at) if newest is not None else measured_at
            )
            summary["expires_at"] = (
                min(expiry, expires_at) if expiry is not None else expires_at
            )
    if summary["included_probe_count"]:
        summary["temperature_c"] = total / Decimal(summary["included_probe_count"])
    return summary
