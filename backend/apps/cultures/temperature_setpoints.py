"""Zone setpoint chart periods between a box's real temperature evidence.

Display only: no evidence row is written and no stored series changes. A
period carries its location's current setpoint, never a measurement, and is
marked ``zone_setpoint`` so it can never be mistaken for a reading elsewhere.
Real data always wins: fill starts after the stay's last confirmed
historical week, stops before the zone's first-ever probe-derived day,
and never covers a day with a manual aggregate. A probe outage stays a gap
regardless of when the box arrived.
"""

from bisect import bisect_right
from collections import defaultdict
from datetime import timedelta

from django.db.models import Min
from django.utils import timezone

from apps.measurements.models import BiologicalMeasurement, DailyTemperature
from apps.measurements.temperature_series import iso_week_bounds

from .models import Box
from .temperature_history import (
    confirmed_box_temperature_readings,
    historical_reading_stay,
    temperature_display_bounds,
    temperature_stays,
    utc_midnight,
)
from .zone_visibility import visible_zone

ONE_DAY = timedelta(days=1)


def _last_covered_day(end):
    return (end - timedelta(microseconds=1)).date()


def _eligible_stays(box, stays, today):
    """Apply day-based evidence limits without rounding known endpoints."""
    cutoff = min(today, box.deactivated_on) if box.deactivated_on else today
    cutoff_end = utc_midnight(cutoff + ONE_DAY)
    measurement_days = None
    for stay in stays:
        location = stay.location
        # The succession is already built: hidden stays still end their neighbor.
        zone = visible_zone(location.thermal_zone, box.organization_id)
        if zone is None or zone.target_temperature_c is None:
            continue
        if (
            stay.next_start is None
            and box.status == Box.Status.INACTIVE
            and location.ends_at is None
        ):
            continue
        start = location.starts_at
        end = min(cutoff_end, stay.display_end or cutoff_end)
        if location.end_date_unknown:
            last_day = _last_covered_day(end)
            if stay.next_start is not None:
                # A date-only record on the next stay's start day cannot extend this one.
                last_day = min(last_day, stay.next_start.date() - ONE_DAY)
            if last_day < start.date():
                continue
            if measurement_days is None:
                measurement_days = list(
                    BiologicalMeasurement.objects.canonical()
                    .filter(
                        box_id=box.pk,
                        box__organization_id=box.organization_id,
                        measured_on__range=(start.date(), cutoff),
                    )
                    .order_by("measured_on")
                    .values_list("measured_on", flat=True)
                )
            index = bisect_right(measurement_days, last_day)
            proven_day = (
                max(start.date(), measurement_days[index - 1])
                if index
                else start.date()
            )
            end = min(end, utc_midnight(proven_day + ONE_DAY))
        if start < end:
            yield location, start, end


def _last_confirmed_weeks(box, stays):
    """A confirmed week blocks fill only for its attributed recorded stay."""
    rows = confirmed_box_temperature_readings(box).values_list(
        "biological_measurement__measured_on", "iso_year", "iso_week"
    )
    last_weeks = {}
    for day, iso_year, iso_week in rows:
        stay = historical_reading_stay(day, stays)
        if stay is not None:
            _, week_end = iso_week_bounds(iso_year, iso_week)
            key = stay.location.pk
            last_weeks[key] = max(last_weeks.get(key, week_end), week_end)
    return last_weeks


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
            fill_ranges[0][1].date(),
            _last_covered_day(fill_ranges[-1][2]),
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


def _setpoint_weeks(zone, run_start, run_end, starts_at, ends_at):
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
                **temperature_display_bounds(
                    interval_start, interval_end, starts_at, ends_at
                ),
            }
        )
        week_start += timedelta(days=7)
    return points


def box_setpoint_weeks(box):
    """Compute the zone-setpoint chart weeks of a box's recorded occupancy.

    Every query is scoped to the box's organization, like the daily series.
    A zone without a setpoint keeps no fill; ``0`` is a real value.
    """
    stays = temperature_stays(box)
    eligible = list(_eligible_stays(box, stays, timezone.localdate()))
    if not eligible:
        return []
    last_weeks = _last_confirmed_weeks(box, stays)
    first_probe_days = _first_probe_days(
        box, {location.thermal_zone_id for location, _, _ in eligible}
    )
    fill_ranges = []
    for location, start, end in eligible:
        zone = location.thermal_zone
        covered_end = last_weeks.get(location.pk)
        if covered_end is not None:
            start = max(start, utc_midnight(covered_end + ONE_DAY))
        first_probe_day = first_probe_days.get(zone.pk)
        if first_probe_day is not None:
            end = min(end, utc_midnight(first_probe_day))
        if start >= end:
            continue
        # Coalesce only after applying per-stay limits, and never across a gap.
        if fill_ranges and fill_ranges[-1][0] == zone and fill_ranges[-1][2] == start:
            fill_ranges[-1] = (zone, fill_ranges[-1][1], end)
        else:
            fill_ranges.append((zone, start, end))
    if not fill_ranges:
        return []
    manual_days = _manual_days(box, fill_ranges)
    points = []
    point_ids = set()
    for zone, start, end in fill_ranges:
        for run_start, run_end in _day_runs(
            start.date(), _last_covered_day(end), manual_days[zone.pk]
        ):
            for point in _setpoint_weeks(zone, run_start, run_end, start, end):
                if point["id"] in point_ids:
                    # A same-day revisit can create two distinct points in one zone.
                    point["id"] += f":{start.isoformat()}"
                point_ids.add(point["id"])
                points.append(point)
    return points
