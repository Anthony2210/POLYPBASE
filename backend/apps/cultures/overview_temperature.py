"""Complete temperature inputs for the Overview's single and batched charts."""

from collections import defaultdict
from datetime import timedelta

from django.db.models import Min

from apps.measurements.models import BiologicalMeasurement, DailyTemperature

from .models import Box
from .temperature_history import (
    daily_temperature_periods,
    historical_temperature_history_points,
    overview_historical_temperature_readings,
)
from .temperature_setpoints import overview_setpoint_weeks
from .zone_visibility import visible_zone


def _daily_series(organization_ids, zone_ids, start, end, first_probe_days):
    series = {zone_id: [] for zone_id in sorted(zone_ids)}
    rows = (
        DailyTemperature.objects.filter(
            thermal_zone_id__in=zone_ids,
            thermal_zone__organization_id__in=organization_ids,
            date__range=(start, end),
        )
        .order_by("thermal_zone_id", "date")
        .values_list(
            "thermal_zone_id",
            "date",
            "average_temperature_c",
            "min_temperature_c",
            "max_temperature_c",
            "computed_from_probes",
        )
    )
    for zone_id, day, average, minimum, maximum, computed in rows:
        first_probe_day = first_probe_days.get(zone_id)
        series[zone_id].append(
            {
                "date": day.isoformat(),
                "average_temperature_c": float(average),
                "min_temperature_c": float(minimum) if minimum is not None else None,
                "max_temperature_c": float(maximum) if maximum is not None else None,
                "computed_from_probes": computed,
                "probe_started": first_probe_day is not None and first_probe_day <= day,
            }
        )
    return series


def overview_chart_temperatures(
    boxes,
    organization_ids,
    *,
    history_start,
    reference_date,
    complete_history,
    chart_batch,
    known_zone_ids,
    earliest_measurement_by_box,
    measurement_days_by_box,
    stays_by_box,
    transitions_by_box,
):
    """Return per-box scopes and sparse points plus reusable authorized zone series."""
    if not boxes:
        return {}, {}
    starts_by_box = {
        box.pk: min(
            history_start, earliest_measurement_by_box.get(box.pk, history_start)
        )
        if complete_history
        else history_start
        for box in boxes
    }
    periods_by_box = {
        box.pk: list(
            daily_temperature_periods(
                box, stays_by_box.get(box.pk, ()), starts_by_box[box.pk], reference_date
            )
        )
        for box in boxes
    }
    daily_zone_ids = {
        period["zone_id"] for periods in periods_by_box.values() for period in periods
    }
    # Keep the old current-zone keys for chart clients; only the periods attribute days.
    daily_zone_ids.update(
        box.thermal_zone_id
        for box in boxes
        if visible_zone(box.thermal_zone, box.organization_id) is not None
    )
    daily_zone_ids.difference_update(known_zone_ids)

    readings_by_box = defaultdict(list)
    for reading in overview_historical_temperature_readings(
        starts_by_box,
        organization_ids,
        min(starts_by_box.values()),
        reference_date,
        # A reconstructed destination can hold after the historical weeks leave the window.
        include_earlier_for=transitions_by_box,
    ):
        readings_by_box[reading.biological_measurement.box_id].append(reading)
    first_probe_days, setpoints_by_box = overview_setpoint_weeks(
        boxes,
        organization_ids,
        starts_by_box=starts_by_box,
        reference_date=reference_date,
        stays_by_box=stays_by_box,
        readings_by_box=readings_by_box,
        transitions_by_box=transitions_by_box,
        measurement_days_by_box=measurement_days_by_box,
        measurements_loaded_since=None if complete_history else history_start,
        daily_zone_ids=daily_zone_ids,
    )
    payloads = {}
    for box in boxes:
        start = starts_by_box[box.pk]
        first_week = start - timedelta(days=start.weekday())
        payloads[box.pk] = {
            "temperature_periods": periods_by_box[box.pk],
            "historical_temperatures": historical_temperature_history_points(
                box,
                (
                    reading
                    for reading in readings_by_box.get(box.pk, ())
                    if reading.biological_measurement.week_start >= first_week
                ),
                stays=stays_by_box.get(box.pk, ()),
            ),
            "temperature_setpoints": setpoints_by_box.get(box.pk, []),
        }

    if not daily_zone_ids:
        return payloads, {}
    daily_start = min(starts_by_box.values())
    if complete_history and chart_batch:
        # A cached zone must also cover older boxes in later batches on this page.
        earliest = (
            BiologicalMeasurement.objects.canonical()
            .filter(
                box__organization_id__in=organization_ids,
                box__status=Box.Status.ACTIVE,
                box__merged_into__isnull=True,
            )
            .aggregate(earliest=Min("measured_on"))["earliest"]
        )
        if earliest is not None:
            daily_start = min(daily_start, earliest)
    return payloads, _daily_series(
        organization_ids, daily_zone_ids, daily_start, reference_date, first_probe_days
    )
