"""Raw-only four-hour thermal monitoring, independent of daily summaries."""

from collections import defaultdict
from datetime import timedelta
from decimal import Decimal, localcontext

from django.utils import timezone

from .models import Probe, TemperatureMeasurement
from .probe_readings import _build_series, _number, _period_start, python_zone_average
from .temperature_deviation import (
    TemperatureThresholds,
    deviation_level,
    rounded_deviation,
)

SPARKLINE_BUCKET_MINUTES = 5


def _zone_probes(zone_ids, organization_id):
    if not zone_ids:
        return []
    return list(
        Probe.objects.filter(
            thermal_zone_id__in=zone_ids,
            organization_id=organization_id,
        ).order_by("external_serial", "external_channel", "code")
    )


def _zone_raw_measurements(probe_ids, zone_ids, organization_id, start, end):
    if not probe_ids:
        return []
    return list(
        TemperatureMeasurement.objects.filter(
            probe_id__in=probe_ids,
            probe__thermal_zone_id__in=zone_ids,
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
    """Build chart and summary from one inclusive raw measurement snapshot.

    The window mean is the equal-weight mean of each contributing probe's
    arithmetic mean over all its readings, with no time weighting. Deviation
    subtracts the target from that unrounded mean. Decimal calculations use
    60-digit precision; only output numbers round to two places (half up),
    consistently with the historical chart. Min/max are real observations.
    """
    end = timezone.now()
    start = end - timedelta(hours=4)
    probes = _zone_probes([zone.pk], zone.organization_id)
    tiers = {probe.pk: ([], [], []) for probe in probes}
    # Materialize once: chart, sources, averages and metrics share these rows.
    rows = _zone_raw_measurements(tiers, [zone.pk], zone.organization_id, start, end)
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


def zones_thermal_monitoring_batch(zones, organization):
    """Build 4-hour summaries and sparklines for a batch of authorized zones.

    Uses the same probe selection and equal-weight raw-reading rules as
    ``zone_thermal_monitoring()``, in at most two queries for the entire batch.
    Zones outside ``organization`` are ignored.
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
    probes = _zone_probes(zone_ids, organization.pk)
    probes_by_zone = defaultdict(list)
    probe_ids = []
    for probe in probes:
        probes_by_zone[probe.thermal_zone_id].append(probe)
        probe_ids.append(probe.pk)

    rows_by_probe = defaultdict(list)
    for probe_id, measured_at, value in _zone_raw_measurements(
        probe_ids, zone_ids, organization.pk, start, end
    ):
        rows_by_probe[probe_id].append((measured_at, value))

    zones_payload = {}
    for zone in scoped_zones:
        tiers = {
            probe.pk: (rows_by_probe[probe.pk], [], [])
            for probe in probes_by_zone[zone.pk]
        }
        mean, _ = _window_mean(tiers)
        target = zone.target_temperature_c
        zones_payload[str(zone.pk)] = {
            "zone_id": zone.pk,
            "mean_temperature_c": _number(mean) if mean is not None else None,
            "target_temperature_c": str(target) if target is not None else None,
            "rounded_deviation_c": _signed_rounded_deviation(mean, target),
            "deviation_level": deviation_level(mean, target, thresholds),
            "series": _zone_sparkline_series(tiers),
        }

    return {
        "start": start.isoformat(),
        "end": end.isoformat(),
        "zones": zones_payload,
    }
