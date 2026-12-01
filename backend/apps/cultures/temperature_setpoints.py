"""Zone setpoint chart periods between a box's real temperature evidence.

Display only: no evidence row is written and no stored series changes. A
period carries its location's current setpoint, never a measurement, and is
marked ``zone_setpoint`` so it can never be mistaken for a reading elsewhere.
Real data always wins: the fill starts after the box's last confirmed
historical reading, stops before the first probe-derived day of the period,
never covers a day with a stored daily aggregate, and leaves later probe
outages as gaps. A location without any probe-derived day keeps its setpoint
up to today, bounded by the recorded occupancy.
"""

from collections import defaultdict
from datetime import timedelta
from datetime import timezone as datetime_timezone

from django.utils import timezone

from apps.measurements.models import DailyTemperature, HistoricalTemperatureReading
from apps.measurements.temperature_series import iso_week_bounds

from .models import BoxLocation
from .temperature_history import identity_box_ids

ONE_DAY = timedelta(days=1)


def _utc_day(value):
    """Keep the daily series' UTC day boundaries, never a local re-attribution."""
    if value is None:
        return None
    return value.astimezone(datetime_timezone.utc).date()


def _zone_day_ranges(box):
    """Merged same-zone day ranges of the recorded occupancy, open ends last.

    An unknown or missing end stays open until the next recorded start, or
    until today, mirroring how the chart draws its location bands. Periods of
    different zones stay separate records: the fill keeps each location's own
    setpoint, and an overlapping conflict is retained as recorded.
    """
    ids = identity_box_ids(box)
    locations = list(
        BoxLocation.objects.filter(
            box_id__in=ids,
            box__organization_id=box.organization_id,
            thermal_zone__organization_id=box.organization_id,
        )
        .select_related("thermal_zone")
        .order_by("starts_at", "pk")
    )
    per_zone = defaultdict(list)
    for index, location in enumerate(locations):
        start = _utc_day(location.starts_at)
        if start is None:
            continue
        if location.ends_at is not None and not location.end_date_unknown:
            end = _utc_day(location.ends_at)
        else:
            # The next recorded start bounds an open period, exactly like the
            # chart's gap logic; the last open period reaches today.
            next_start = (
                _utc_day(locations[index + 1].starts_at)
                if index + 1 < len(locations)
                else None
            )
            end = next_start - ONE_DAY if next_start is not None else None
        if end is not None and end < start:
            continue
        per_zone[location.thermal_zone].append((start, end))
    ranges = []
    for zone, intervals in per_zone.items():
        merged = []
        for start, end in sorted(intervals):
            previous = merged[-1] if merged else None
            if previous is not None and (
                previous[1] is None or start <= previous[1] + ONE_DAY
            ):
                if previous[1] is None or end is None:
                    merged[-1] = (previous[0], None)
                else:
                    merged[-1] = (previous[0], max(previous[1], end))
            else:
                merged.append((start, end))
        ranges.extend((zone, start, end) for start, end in merged)
    return sorted(ranges, key=lambda item: (item[1], item[0].pk))


def _confirmed_reading_bounds(box):
    """ISO week bounds of the confirmed readings the chart itself plots."""
    rows = HistoricalTemperatureReading.objects.filter(
        biological_measurement__box_id=box.pk,
        biological_measurement__duplicate_of__isnull=True,
        biological_measurement__box__merged_into__isnull=True,
        biological_measurement__box__organization_id=box.organization_id,
        association_status=HistoricalTemperatureReading.AssociationStatus.CONFIRMED,
    ).values_list("iso_year", "iso_week")
    return [iso_week_bounds(iso_year, iso_week) for iso_year, iso_week in rows]


def _daily_days(box, zone_ids, earliest, today):
    """Stored daily aggregates per zone: every day, and the probe-derived ones.

    Only days from the box's earliest occupancy to today can bound or split a
    fill; the rows are read once for every zone of the occupancy.
    """
    days = defaultdict(lambda: {"all": set(), "probe": set()})
    rows = DailyTemperature.objects.filter(
        thermal_zone_id__in=zone_ids,
        thermal_zone__organization_id=box.organization_id,
        date__gte=earliest,
        date__lte=today,
    ).values_list("thermal_zone_id", "date", "computed_from_probes")
    for zone_id, day, computed_from_probes in rows:
        days[zone_id]["all"].add(day)
        if computed_from_probes:
            days[zone_id]["probe"].add(day)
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
    today = timezone.localdate()
    ranges = _zone_day_ranges(box)
    if not ranges:
        return []
    reading_bounds = _confirmed_reading_bounds(box)
    earliest = min(start for _zone, start, _end in ranges)
    daily_days = _daily_days(
        box,
        {zone.pk for zone, _start, _end in ranges},
        earliest,
        today,
    )
    points = []
    for zone, start, end in ranges:
        if zone.target_temperature_c is None:
            continue
        # The fill follows the box's own historical series: it starts after
        # the last confirmed reading whose week overlaps this occupancy.
        covered_end = max(
            (
                week_end
                for week_start, week_end in reading_bounds
                if week_start <= (end or today) and week_end >= start
            ),
            default=None,
        )
        fill_start = start if covered_end is None else max(start, covered_end + ONE_DAY)
        zone_days = daily_days[zone.pk]
        first_probe_day = min(
            (day for day in zone_days["probe"] if start <= day <= (end or today)),
            default=None,
        )
        # A probe outage after probe data has started stays a gap: the fill
        # never starts on or after the first probe-derived day.
        if first_probe_day is not None:
            fill_end = first_probe_day - ONE_DAY
        else:
            fill_end = today if end is None else min(end, today)
        if fill_start > fill_end:
            continue
        for run_start, run_end in _day_runs(fill_start, fill_end, zone_days["all"]):
            points.extend(_setpoint_weeks(zone, run_start, run_end))
    return sorted(points, key=lambda point: (point["interval_start"], point["zone_id"]))
