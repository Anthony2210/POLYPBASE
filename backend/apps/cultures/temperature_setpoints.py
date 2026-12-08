"""Zone setpoint chart periods between a box's real temperature evidence.

Display only: no evidence row is written and no stored series changes. A
period carries its location's current setpoint, never a measurement, and is
marked ``zone_setpoint`` so it can never be mistaken for a reading elsewhere.
Real data always wins: fill skips every confirmed historical week of the
stay, stops before the zone's first-ever probe-derived day, and never covers
a day with a manual aggregate. Gaps between historical weeks carry the
stay's setpoint; across a reconstructed historical move the fill switches
from the origin to the destination setpoint on the chart marker's day. A
probe outage stays a gap regardless of when the box arrived.
"""

from bisect import bisect_right
from collections import defaultdict
from datetime import date, timedelta

from django.db.models import Min
from django.utils import timezone

from apps.measurements.models import BiologicalMeasurement, DailyTemperature
from apps.measurements.temperature_series import iso_week_bounds

from .historical_location_transitions import (
    ALREADY_REPRESENTED,
    project_historical_transitions,
    rule_applies,
)
from .models import Box, ThermalZone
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


def _confirmed_week_days(box, stays):
    """A confirmed week blocks fill only for its attributed recorded stay."""
    rows = confirmed_box_temperature_readings(box).values_list(
        "biological_measurement__measured_on", "iso_year", "iso_week"
    )
    days = defaultdict(set)
    for day, iso_year, iso_week in rows:
        stay = historical_reading_stay(day, stays)
        if stay is not None:
            week_start, _ = iso_week_bounds(iso_year, iso_week)
            days[stay.location.pk].update(
                week_start + timedelta(days=offset) for offset in range(7)
            )
    return days


# Mirrors reconstructedHistoricalMovements() in frontend/src/utils/boxHistory.ts:
# the setpoint switches exactly where the chart draws a historical marker.
_MARKER_BLOCKERS = frozenset(
    {
        "conflicting_recorded_movement",
        "multiple_recorded_candidates",
        "recorded_location_data_not_comparable",
        "observation_environment_from_other_box",
        "source_box_identity_mismatch",
        "source_box_identity_unavailable",
        "observation_week_inconsistent",
        "observations_conflict_in_week",
        "observation_measurement_not_canonical",
    }
)


def _marker_day(origin_week_start, destination_week_start):
    """Same day as historicalMovementMarkerDate() in the frontend."""
    origin_end = origin_week_start + timedelta(days=7)
    gap_days = (destination_week_start - origin_end).days
    return origin_end + timedelta(days=max(0, gap_days // 2))


def _historical_switches(box):
    """Return (gap start, marker day, until, origin id, destination id).

    The origin setpoint covers the gap up to the marker day. December 7, 2026
    decision: the destination setpoint then holds until the next reconstructed
    move (``until``, exclusive) or, without one, until the stay's recorded end,
    which is the next recorded location change (``until`` is ``None``).
    """
    if not rule_applies(box.organization_id) or box.merged_into_id is not None:
        return []
    switches = []
    for transition in project_historical_transitions(
        organization_id=box.organization_id, box_ids=[box.pk]
    ):
        origin = transition["origin_observation"]
        destination = transition["destination_observation"]
        if (
            transition["status"] == ALREADY_REPRESENTED
            or (transition["representation"] or {}).get("event_id")
            or origin["association_status"] != "confirmed"
            or destination["association_status"] != "confirmed"
            or _MARKER_BLOCKERS.intersection(transition["blockers"])
            or transition["from_thermal_zone"] is None
            or transition["to_thermal_zone"] is None
        ):
            continue
        origin_week = date.fromisoformat(origin["week_start"])
        destination_week = date.fromisoformat(destination["week_start"])
        switches.append(
            (
                origin_week + timedelta(days=7),
                _marker_day(origin_week, destination_week),
                destination_week,
                transition["from_thermal_zone"]["id"],
                transition["to_thermal_zone"]["id"],
            )
        )
    switches.sort()
    return [
        (*switch[:2], following[0] if following else None, *switch[3:])
        for switch, following in zip(
            switches, [*switches[1:], None][: len(switches)], strict=True
        )
    ]


def _zone_pieces(zone, start, end, switches, zones):
    """Split one stay window so each reconstructed move switches the setpoint."""
    cuts = []
    for gap_start, marker, until, origin_id, destination_id in switches:
        # A recorded stay that starts after the marker is a recorded change:
        # the reconstructed destination never carries into it.
        if not start <= utc_midnight(marker) < end:
            continue
        for first, after, zone_id in (
            (gap_start, marker, origin_id),
            (marker, until, destination_id),
        ):
            piece_start = max(start, utc_midnight(first))
            piece_end = end if after is None else min(end, utc_midnight(after))
            if piece_start < piece_end and zone_id in zones:
                cuts.append((piece_start, piece_end, zones[zone_id]))
    cuts.sort(key=lambda cut: cut[0])
    cursor = start
    for piece_start, piece_end, piece_zone in cuts:
        # Overlapping reconstructions have no order; the earlier one keeps its days.
        piece_start = max(piece_start, cursor)
        if piece_start >= piece_end:
            continue
        if cursor < piece_start:
            yield zone, cursor, piece_start
        yield piece_zone, piece_start, piece_end
        cursor = piece_end
    if cursor < end:
        yield zone, cursor, end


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
        thermal_zone_id__in={zone.pk for zone, *_ in fill_ranges},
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
    week_days = _confirmed_week_days(box, stays)
    # A reconstructed move needs confirmed weeks; skip the projection without them.
    switches = _historical_switches(box) if week_days else []
    switch_zones = {}
    if switches:
        switch_zones = {
            zone.pk: zone
            for zone in ThermalZone.objects.filter(
                organization_id=box.organization_id,
                pk__in={zone_id for switch in switches for zone_id in switch[3:]},
                target_temperature_c__isnull=False,
            )
        }
    pieces = [
        (piece_zone, piece_start, piece_end, location.pk)
        for location, start, end in eligible
        for piece_zone, piece_start, piece_end in _zone_pieces(
            location.thermal_zone, start, end, switches, switch_zones
        )
    ]
    first_probe_days = _first_probe_days(box, {zone.pk for zone, *_ in pieces})
    fill_ranges = []
    for zone, start, end, location_id in pieces:
        first_probe_day = first_probe_days.get(zone.pk)
        if first_probe_day is not None:
            end = min(end, utc_midnight(first_probe_day))
        if start >= end:
            continue
        historical = week_days.get(location_id, set())
        # Coalesce only after applying per-stay limits, and never across a gap.
        if fill_ranges and fill_ranges[-1][0] == zone and fill_ranges[-1][2] == start:
            previous = fill_ranges[-1]
            fill_ranges[-1] = (zone, previous[1], end, previous[3] | historical)
        else:
            fill_ranges.append((zone, start, end, historical))
    if not fill_ranges:
        return []
    manual_days = _manual_days(box, fill_ranges)
    points = []
    point_ids = set()
    for zone, start, end, historical in fill_ranges:
        for run_start, run_end in _day_runs(
            start.date(), _last_covered_day(end), manual_days[zone.pk] | historical
        ):
            for point in _setpoint_weeks(zone, run_start, run_end, start, end):
                if point["id"] in point_ids:
                    # A same-day revisit can create two distinct points in one zone.
                    point["id"] += f":{start.isoformat()}"
                point_ids.add(point["id"])
                points.append(point)
    return points
