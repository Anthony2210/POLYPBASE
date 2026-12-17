"""Raw-only four-hour thermal monitoring, independent of daily summaries."""

from collections import defaultdict
from datetime import timedelta
from decimal import Decimal, localcontext

from django.db.models import Q
from django.utils import timezone

from .models import ProbeLocationAssignment, TemperatureMeasurement
from .probe_readings import (
    _build_series,
    _number,
    _period_start,
    python_zone_average,
)
from .temperature_deviation import (
    TemperatureThresholds,
    deviation_level,
    rounded_deviation,
)

SPARKLINE_BUCKET_MINUTES = 5


def _zone_assignments(zone_ids, organization_id, end):
    if not zone_ids:
        return []
    return list(
        ProbeLocationAssignment.objects.filter(
            thermal_zone_id__in=zone_ids,
            probe__organization_id=organization_id,
            valid_from__lte=end,
        )
        .filter(Q(valid_to__isnull=True) | Q(valid_to__gt=end))
        .select_related("probe")
        .order_by(
            "thermal_zone_id",
            "probe__external_serial",
            "probe__external_channel",
            "probe__code",
        )
    )


def _raw_measurements(probe_ids, organization_id, start, end):
    if not probe_ids:
        return []
    return list(
        TemperatureMeasurement.objects.filter(
            probe_id__in=probe_ids,
            probe__organization_id=organization_id,
            measured_at__gte=start,
            measured_at__lte=end,
        )
        .order_by("measured_at", "probe_id")
        .values_list("probe_id", "measured_at", "temperature_c")
    )


def _window_mean(tiers):
    """Equal-weight mean of contributing probes' arithmetic means, at 60 digits."""
    with localcontext() as context:
        context.prec = 60
        means = [
            sum((value for _, value in minutes), Decimal(0)) / len(minutes)
            for minutes, _, _ in tiers.values()
            if minutes
        ]
        mean = sum(means, Decimal(0)) / len(means) if means else None
        return mean, len(means)


def _signed_rounded_deviation(mean, target):
    """Server-rounded deviation with sign from the exact difference, or ``None``."""
    magnitude = rounded_deviation(mean, target)
    if magnitude is None:
        return None
    if magnitude == 0:
        return "0.0"
    with localcontext() as context:
        context.prec = 60
        diff = Decimal(mean) - Decimal(target)
    return f"-{magnitude}" if diff < 0 else str(magnitude)


def _zone_sparkline_series(tiers, resolution_minutes=SPARKLINE_BUCKET_MINUTES):
    """Equal-weight per-period mean across contributing probes (1+ probes)."""
    periods = defaultdict(lambda: defaultdict(lambda: [Decimal(0), 0]))
    for probe_id, (minutes, _, _) in tiers.items():
        for instant, value in minutes:
            accumulator = periods[_period_start(instant, resolution_minutes)][probe_id]
            accumulator[0] += Decimal(value)
            accumulator[1] += 1
    series = []
    with localcontext() as context:
        context.prec = 60
        for period_start, probes in sorted(periods.items()):
            means = [total / count for total, count in probes.values()]
            zone_mean = sum(means, Decimal(0)) / len(means)
            series.append([int(period_start.timestamp() * 1000), _number(zone_mean)])
    return series


def zone_thermal_monitoring(zone):
    """Build chart and summary from assignment-scoped raw readings.

    The window mean is the equal-weight mean of each contributing probe's
    arithmetic mean over readings inside its active assignment interval, with
    no time weighting. Deviation subtracts the target from that unrounded mean.
    """
    end = timezone.now()
    start = end - timedelta(hours=4)
    assignments = _zone_assignments([zone.pk], zone.organization_id, end)
    probes = [assignment.probe for assignment in assignments]
    valid_from_by_probe = {
        assignment.probe_id: assignment.valid_from for assignment in assignments
    }
    tiers = {probe.pk: ([], [], []) for probe in probes}
    # Materialize once: chart, sources, averages and metrics share these rows.
    rows = [
        row
        for row in _raw_measurements(list(tiers), zone.organization_id, start, end)
        if row[1] >= valid_from_by_probe.get(row[0], end)
    ]
    for probe_id, measured_at, value in rows:
        tiers[probe_id][0].append((measured_at, value))

    with localcontext() as context:
        context.prec = 60
        mean, contributing_probe_count = _window_mean(tiers)
        deviation = (
            mean - zone.target_temperature_c
            if mean is not None and zone.target_temperature_c is not None
            else None
        )
        summary = {
            "mean_temperature_c": _number(mean) if mean is not None else None,
            "target_deviation_c": _number(deviation) if deviation is not None else None,
            "min_temperature_c": _number(min(row[2] for row in rows)) if rows else None,
            "max_temperature_c": _number(max(row[2] for row in rows)) if rows else None,
            "contributing_probe_count": contributing_probe_count,
            "measurement_count": len(rows),
        }

    payload_probes = []
    for probe in probes:
        points, sources = _build_series(*tiers[probe.pk], start, end, 1, False)
        payload_probes.append(
            {
                "id": probe.pk,
                "code": probe.code,
                "location": probe.location,
                "is_active": probe.is_active,
                "external_channel": probe.external_channel,
                "sampling_interval_seconds": probe.sampling_interval_seconds,
                "points": points,
                "point_sources": sources,
            }
        )
    return {
        "zone_id": zone.pk,
        "start": start,
        "end": end,
        "resolution_minutes": 1,
        "target_temperature_c": zone.target_temperature_c,
        "probes": payload_probes,
        "probe_average": python_zone_average(tiers, 1),
        "summary": summary,
    }


def zones_thermal_monitoring_batch(zones, organization, *, include_series=True):
    """Build assignment-scoped 4-hour summaries and sparklines for zones.

    Reads assignments and raw measurements in two queries for the entire batch.
    Shared probes contribute their readings independently to each assigned zone.
    """
    end = timezone.now()
    start = end - timedelta(hours=4)
    scoped_zones = []
    seen_ids = set()
    for zone in zones:
        if zone.organization_id != organization.pk or zone.pk in seen_ids:
            continue
        seen_ids.add(zone.pk)
        scoped_zones.append(zone)

    if not scoped_zones:
        return {
            "start": start.isoformat(),
            "end": end.isoformat(),
            "zones": {},
        }

    thresholds = TemperatureThresholds.for_organization(organization)
    zone_ids = [zone.pk for zone in scoped_zones]
    assignments = _zone_assignments(zone_ids, organization.pk, end)
    assignments_by_zone = defaultdict(list)
    assignments_by_probe = defaultdict(list)
    for assignment in assignments:
        assignments_by_zone[assignment.thermal_zone_id].append(assignment)
        assignments_by_probe[assignment.probe_id].append(
            (assignment.thermal_zone_id, assignment.valid_from)
        )

    probe_ids = list(assignments_by_probe)
    rows_by_zone_probe = defaultdict(list)
    for probe_id, measured_at, value in _raw_measurements(
        probe_ids, organization.pk, start, end
    ):
        for zone_id, valid_from in assignments_by_probe[probe_id]:
            if measured_at >= valid_from:
                rows_by_zone_probe[(zone_id, probe_id)].append((measured_at, value))

    zones_payload = {}
    for zone in scoped_zones:
        zone_assignments = assignments_by_zone[zone.pk]
        tiers = {
            assignment.probe_id: (
                rows_by_zone_probe[(zone.pk, assignment.probe_id)],
                [],
                [],
            )
            for assignment in zone_assignments
        }
        mean, _ = _window_mean(tiers)
        target = zone.target_temperature_c
        summary = {
            "zone_id": zone.pk,
            "mean_temperature_c": _number(mean) if mean is not None else None,
            "target_temperature_c": str(target) if target is not None else None,
            "rounded_deviation_c": _signed_rounded_deviation(mean, target),
            "deviation_level": deviation_level(mean, target, thresholds),
        }
        if include_series:
            summary["series"] = _zone_sparkline_series(tiers)
        zones_payload[str(zone.pk)] = summary

    return {
        "start": start.isoformat(),
        "end": end.isoformat(),
        "zones": zones_payload,
    }
