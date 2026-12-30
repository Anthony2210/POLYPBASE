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

from .historical_location_transitions import ALREADY_REPRESENTED
from .models import Box, ThermalZone
from .reconstructed_movement_reader import read_reconstructed_movements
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


def _eligible_stays(box, stays, today, measurement_days=None):
    """Apply day-based evidence limits without rounding known endpoints."""
    cutoff = min(today, box.deactivated_on) if box.deactivated_on else today
    cutoff_end = utc_midnight(cutoff + ONE_DAY)
    for stay in stays:
        location = stay.location
        # The succession is already built: hidden stays still end their neighbor.
        zone = visible_zone(location.thermal_zone, box.organization_id)
        if zone is None or zone.target_temperature_c is None:
            continue
        if (
            stay.next_start is None
            and box.status in (Box.Status.INACTIVE, Box.Status.TRANSFERRED)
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
    return _historical_days_by_stay(stays, rows)


def _historical_days_by_stay(stays, rows):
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
    if box.merged_into_id is not None:
        return []
    return _switches_from_transitions(
        read_reconstructed_movements(
            organization_id=box.organization_id, box_ids=[box.pk]
        )
    )


def _switches_from_transitions(transitions):
    switches = []
    for transition in transitions:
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
        interval_start = date.fromisoformat(transition["interval"]["starts_on"])
        interval_end = date.fromisoformat(transition["interval"]["ends_before"])
        last_week = interval_end - timedelta(days=7)
        if interval_start < last_week:
            marker = _marker_day(interval_start, last_week)
        else:
            # Single-week corrected interval: visual centre of that ISO week.
            marker = interval_start + timedelta(days=3)
        gap_start = min(origin_week + timedelta(days=7), marker)
        switches.append(
            (
                gap_start,
                marker,
                last_week,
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


def first_probe_days_for_zones(organization_ids, zone_ids):
    # No occupancy filter: a box that arrives during an outage must not fill it.
    return dict(
        DailyTemperature.objects.filter(
            thermal_zone_id__in=zone_ids,
            thermal_zone__organization_id__in=organization_ids,
            computed_from_probes=True,
        )
        .values("thermal_zone_id")
        .annotate(first_day=Min("date"))
        .values_list("thermal_zone_id", "first_day")
    )


def _manual_days(organization_ids, zone_ids, start, end):
    """Only manual days inside the candidate fill window can split a run."""
    days = defaultdict(set)
    rows = DailyTemperature.objects.filter(
        thermal_zone_id__in=zone_ids,
        thermal_zone__organization_id__in=organization_ids,
        computed_from_probes=False,
        date__range=(start, end),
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
    switches = _historical_switches(box)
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
    pieces = _setpoint_pieces(eligible, switches, switch_zones)
    first_probe_days = first_probe_days_for_zones(
        [box.organization_id], {zone.pk for zone, *_ in pieces}
    )
    fill_ranges = _setpoint_fill_ranges(pieces, week_days, first_probe_days)
    if not fill_ranges:
        return []
    manual_days = _manual_days(
        [box.organization_id],
        {zone.pk for zone, *_ in fill_ranges},
        fill_ranges[0][1].date(),
        _last_covered_day(fill_ranges[-1][2]),
    )
    return _setpoint_points(fill_ranges, manual_days)


def _setpoint_pieces(eligible, switches, switch_zones):
    return [
        (piece_zone, piece_start, piece_end, location.pk)
        for location, start, end in eligible
        for piece_zone, piece_start, piece_end in _zone_pieces(
            location.thermal_zone, start, end, switches, switch_zones
        )
    ]


def _setpoint_fill_ranges(pieces, week_days, first_probe_days):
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
    return fill_ranges


def _setpoint_points(fill_ranges, manual_days, window_start=None):
    points = []
    point_ids = set()
    for zone, start, end, historical in fill_ranges:
        for run_start, run_end in _day_runs(
            _setpoint_start_day(start, window_start),
            _last_covered_day(end),
            manual_days[zone.pk] | historical,
        ):
            for point in _setpoint_weeks(zone, run_start, run_end, start, end):
                if point["id"] in point_ids:
                    # A same-day revisit can create two distinct points in one zone.
                    point["id"] += f":{start.isoformat()}"
                point_ids.add(point["id"])
                if (
                    window_start is None
                    or point["interval_end"] >= window_start.isoformat()
                ):
                    points.append(point)
    return points


def _setpoint_start_day(start, window_start):
    if window_start is None:
        return start.date()
    # Keep the original geometry and IDs of endpoint points overlapping the window.
    return max(start.date(), window_start - timedelta(days=window_start.weekday()))


def _pre_window_measurement_days(boxes, stays_by_box, window_start):
    """For unknown ends, the last record can precede the loaded chart history."""
    days = defaultdict(list)
    if window_start is None:
        return days
    unknown_starts = {
        box.pk: min(starts)
        for box in boxes
        if (
            starts := [
                stay.location.starts_at.date()
                for stay in stays_by_box.get(box.pk, ())
                if stay.location.end_date_unknown
                and stay.location.starts_at.date() < window_start
                and visible_zone(stay.location.thermal_zone, box.organization_id)
                is not None
                and stay.location.thermal_zone.target_temperature_c is not None
            ]
        )
    }
    if not unknown_starts:
        return days
    rows = (
        BiologicalMeasurement.objects.canonical()
        .filter(
            box_id__in=unknown_starts,
            measured_on__gte=min(unknown_starts.values()),
            measured_on__lt=window_start,
        )
        .order_by("measured_on")
        .values_list("box_id", "measured_on")
    )
    for box_id, day in rows:
        if day >= unknown_starts[box_id]:
            days[box_id].append(day)
    return days


def overview_setpoint_weeks(
    boxes,
    organization_ids,
    *,
    starts_by_box,
    reference_date,
    stays_by_box,
    readings_by_box,
    transitions_by_box,
    measurement_days_by_box,
    measurements_loaded_since,
    daily_zone_ids,
):
    """Project setpoints for authorized boxes and share the first-probe lookup."""
    older_days = _pre_window_measurement_days(
        boxes, stays_by_box, measurements_loaded_since
    )
    pieces_by_box = {}
    historical_days_by_box = {}
    switches_by_box = {}
    eligible_by_box = {}
    switch_zone_ids = set()
    for box in boxes:
        stays = stays_by_box.get(box.pk, ())
        days = measurement_days_by_box.get(box.pk, [])
        if box.pk in older_days:
            days = older_days[box.pk] + days
        eligible = list(_eligible_stays(box, stays, reference_date, days))
        if not eligible:
            continue
        readings = readings_by_box.get(box.pk, ())
        week_days = _historical_days_by_stay(
            stays,
            (
                (
                    reading.biological_measurement.measured_on,
                    reading.iso_year,
                    reading.iso_week,
                )
                for reading in readings
            ),
        )
        switches = _switches_from_transitions(transitions_by_box.get(box.pk, ()))
        switch_zone_ids.update(zone_id for switch in switches for zone_id in switch[3:])
        eligible_by_box[box.pk] = eligible
        switches_by_box[box.pk] = switches
        historical_days_by_box[box.pk] = week_days

    switch_zones = {
        zone.pk: zone
        for zone in ThermalZone.objects.filter(
            pk__in=switch_zone_ids,
            organization_id__in=organization_ids,
            target_temperature_c__isnull=False,
        )
    }
    for box_id, eligible in eligible_by_box.items():
        pieces_by_box[box_id] = _setpoint_pieces(
            eligible, switches_by_box[box_id], switch_zones
        )
    first_probe_days = first_probe_days_for_zones(
        organization_ids,
        daily_zone_ids
        | {zone.pk for pieces in pieces_by_box.values() for zone, *_ in pieces},
    )
    ranges_by_box = {}
    manual_zone_ids = set()
    manual_start = reference_date
    manual_end = None
    for box_id, pieces in pieces_by_box.items():
        ranges = _setpoint_fill_ranges(
            pieces, historical_days_by_box[box_id], first_probe_days
        )
        ranges_by_box[box_id] = ranges
        for zone, start, end, _ in ranges:
            first = _setpoint_start_day(start, starts_by_box[box_id])
            last = _last_covered_day(end)
            if first <= last:
                manual_zone_ids.add(zone.pk)
                manual_start = min(manual_start, first)
                manual_end = last if manual_end is None else max(manual_end, last)
    manual_days = (
        _manual_days(organization_ids, manual_zone_ids, manual_start, manual_end)
        if manual_zone_ids
        else defaultdict(set)
    )
    return first_probe_days, {
        box_id: _setpoint_points(ranges, manual_days, starts_by_box[box_id])
        for box_id, ranges in ranges_by_box.items()
    }
