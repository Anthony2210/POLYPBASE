"""Zone setpoint chart periods between a box's real temperature evidence.

Display only: no evidence row is written and no stored series changes. A
period carries its location's current setpoint, never a measurement, and is
marked ``zone_setpoint`` so it can never be mistaken for a reading elsewhere.
Real data always wins: the fill starts after the box's last confirmed
historical reading, stops before the zone's first-ever probe-derived day,
and never covers a day with a manual aggregate. A probe outage stays a gap
regardless of when the box arrived.
"""

from bisect import bisect_right
from collections import defaultdict
from datetime import timedelta
from datetime import timezone as datetime_timezone

from django.db.models import Min, Q
from django.utils import timezone

from apps.measurements.models import (
    BiologicalMeasurement,
    DailyTemperature,
    HistoricalTemperatureReading,
)
from apps.measurements.temperature_series import iso_week_bounds

from .models import Box, BoxLocation
from .temperature_history import exclude_foreign_historical_readings

ONE_DAY = timedelta(days=1)


def _utc_day(value):
    """Keep the daily series' UTC day boundaries, never a local re-attribution."""
    return value.astimezone(datetime_timezone.utc).date()


def _zone_day_ranges(box, today):
    """Bound occupancy for display and coalesce overlapping same-zone days."""
    locations = list(
        BoxLocation.objects.filter(
            Q(box_id=box.pk) | Q(box__merged_into_id=box.pk),
            box__organization_id=box.organization_id,
        )
        .select_related("thermal_zone")
        .order_by("starts_at", "pk")
    )
    cutoff = min(today, box.deactivated_on) if box.deactivated_on else today
    per_zone = defaultdict(list)
    measurement_days = None
    for index, location in enumerate(locations):
        next_location = locations[index + 1] if index + 1 < len(locations) else None
        # Foreign stays still delimit adjacent local fill, but never supply it.
        if location.thermal_zone.organization_id != box.organization_id:
            continue
        if (
            next_location is None
            and box.status == Box.Status.INACTIVE
            and location.ends_at is None
        ):
            continue
        if location.thermal_zone.target_temperature_c is None:
            continue
        start = _utc_day(location.starts_at)
        end = cutoff
        if location.ends_at is not None:
            end = min(end, _utc_day(location.ends_at))
        if next_location is not None:
            # Only the destination can contribute a setpoint on the move day.
            end = min(end, _utc_day(next_location.starts_at) - ONE_DAY)
        if end < start:
            continue
        if location.end_date_unknown:
            # Batch once: measurements in later stays must not extend this one.
            if measurement_days is None:
                measurement_days = list(
                    BiologicalMeasurement.objects.canonical()
                    .filter(
                        box_id=box.pk,
                        box__organization_id=box.organization_id,
                        measured_on__range=(start, cutoff),
                    )
                    .order_by("measured_on")
                    .values_list("measured_on", flat=True)
                )
            index_after_end = bisect_right(measurement_days, end)
            end = (
                max(start, measurement_days[index_after_end - 1])
                if index_after_end
                else start
            )
        per_zone[location.thermal_zone].append((start, end))

    ranges = []
    for zone, intervals in per_zone.items():
        merged = []
        for start, end in intervals:
            if merged and start <= merged[-1][1] + ONE_DAY:
                previous_start, previous_end = merged[-1]
                merged[-1] = (previous_start, max(previous_end, end))
            else:
                merged.append((start, end))
        ranges.extend((zone, start, end) for start, end in merged)
    return ranges


def _confirmed_reading_bounds(box):
    """ISO week bounds of the confirmed readings the chart itself plots."""
    readings = HistoricalTemperatureReading.objects.filter(
        biological_measurement__box_id=box.pk,
        biological_measurement__duplicate_of__isnull=True,
        biological_measurement__box__merged_into__isnull=True,
        biological_measurement__box__organization_id=box.organization_id,
        association_status=HistoricalTemperatureReading.AssociationStatus.CONFIRMED,
    )
    rows = exclude_foreign_historical_readings(readings).values_list(
        "iso_year", "iso_week"
    )
    return [iso_week_bounds(iso_year, iso_week) for iso_year, iso_week in rows]


def _first_probe_days(box, zone_ids):
    # No occupancy filter: a box that arrives during an outage must not fill it.
    return dict(
        DailyTemperature.objects.filter(
            thermal_zone_id__in=zone_ids,
            thermal_zone__organization_id=box.organization_id,
            computed_from_probes=True,
        )
        .values("thermal_zone_id")
        .annotate(first_day=Min("date"))
        .values_list("thermal_zone_id", "first_day")
    )


def _manual_days(box, fill_ranges):
    """Only manual days inside the candidate fill window can split a run."""
    days = defaultdict(set)
    rows = DailyTemperature.objects.filter(
        thermal_zone_id__in={zone.pk for zone, _, _ in fill_ranges},
        thermal_zone__organization_id=box.organization_id,
        computed_from_probes=False,
        date__range=(
            min(start for _, start, _ in fill_ranges),
            max(end for _, _, end in fill_ranges),
        ),
    ).values_list("thermal_zone_id", "date")
    for zone_id, day in rows:
        days[zone_id].add(day)
    return days


def _day_runs(start, end, excluded):
    """Maximal day runs without stored data; a real reading always wins."""
    runs = []
    cursor = None
    day = start
    while day <= end:
        if day in excluded:
            if cursor is not None:
                runs.append((cursor, day - ONE_DAY))
                cursor = None
        elif cursor is None:
            cursor = day
        day += ONE_DAY
    if cursor is not None:
        runs.append((cursor, end))
    return runs


def _setpoint_weeks(zone, run_start, run_end):
    """Clip each covered ISO week to the run; the week stays the anchor title."""
    temperature_text = str(zone.target_temperature_c)
    points = []
    week_start = run_start - timedelta(days=run_start.weekday())
    while week_start <= run_end:
        week_end = week_start + timedelta(days=6)
        interval_start = max(week_start, run_start)
        interval_end = min(week_end, run_end)
        iso = interval_start.isocalendar()
        points.append(
            {
                "id": f"zone_setpoint:{zone.pk}:{interval_start.isoformat()}",
                "source_kind": "zone_setpoint",
                "temperature_c": temperature_text,
                "iso_year": iso.year,
                "iso_week": iso.week,
                "interval_start": interval_start.isoformat(),
                "interval_end": interval_end.isoformat(),
                "zone_id": zone.pk,
                "zone_name": zone.name,
            }
        )
        week_start += timedelta(days=7)
    return points


def box_setpoint_weeks(box):
    """Compute the zone-setpoint chart weeks of a box's recorded occupancy.

    Every query is scoped to the box's organization, like the daily series.
    A zone without a setpoint keeps no fill; ``0`` is a real value.
    """
    ranges = _zone_day_ranges(box, timezone.localdate())
    if not ranges:
        return []
    reading_bounds = _confirmed_reading_bounds(box)
    first_probe_days = _first_probe_days(box, {zone.pk for zone, _, _ in ranges})
    fill_ranges = []
    for zone, start, end in ranges:
        # Use the last confirmed week of the entire occupancy, even when it
        # falls after the zone started recording probe data.
        covered_end = max(
            (
                week_end
                for week_start, week_end in reading_bounds
                if week_start <= end and week_end >= start
            ),
            default=None,
        )
        fill_start = start if covered_end is None else covered_end + ONE_DAY
        first_probe_day = first_probe_days.get(zone.pk)
        fill_end = min(end, first_probe_day - ONE_DAY) if first_probe_day else end
        if fill_start <= fill_end:
            fill_ranges.append((zone, fill_start, fill_end))
    if not fill_ranges:
        return []
    manual_days = _manual_days(box, fill_ranges)
    points = []
    for zone, start, end in fill_ranges:
        for run_start, run_end in _day_runs(start, end, manual_days[zone.pk]):
            points.extend(_setpoint_weeks(zone, run_start, run_end))
    return sorted(points, key=lambda point: (point["interval_start"], point["zone_id"]))
