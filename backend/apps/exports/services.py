import csv
from collections import Counter
from datetime import timedelta
from decimal import Decimal
from io import StringIO

from django.db.models import (
    Case,
    Exists,
    F,
    IntegerField,
    Max,
    OuterRef,
    Prefetch,
    Q,
    Subquery,
    When,
    prefetch_related_objects,
)
from django.db.models.functions import Coalesce
from django.utils import timezone

from apps.cultures.models import Box, BoxLocation
from apps.cultures.zone_visibility import visible_zone
from apps.measurements.models import BiologicalMeasurement, DailyTemperature


def select_measurement_export_data(
    *,
    boxes,
    date_from=None,
    date_to=None,
    zone_ids=None,
    include_other_zones=False,
):
    """Return boxes and measurements that genuinely contribute to an export."""
    selected_boxes = list(
        boxes.select_related(
            "organization",
            "strain",
            "strain__species",
            "thermal_zone",
        ).prefetch_related(
            Prefetch(
                "locations",
                queryset=BoxLocation.objects.select_related("thermal_zone"),
            )
        )
    )
    measurements = (
        _measurement_queryset(
            boxes=[box.id for box in selected_boxes],
            date_from=date_from,
            date_to=date_to,
        )
        .with_visible_environment_source()
        .select_related(
            "box",
            "box__thermal_zone",
            "user",
            "original_observer",
            "imported_by",
            "environment_source_box",
            "environment_source_box__thermal_zone",
        )
    )
    measurements = _filter_measurements_by_zones(
        measurements,
        zone_ids=zone_ids,
        include_other_zones=include_other_zones,
    )
    measurement_list = list(measurements.order_by("measured_on", "created_at"))
    prefetch_related_objects(
        [
            row.environment_source_box
            for row in measurement_list
            if row.visible_environment_source_box_id is not None
        ],
        Prefetch(
            "locations", queryset=BoxLocation.objects.select_related("thermal_zone")
        ),
    )

    contributing_box_ids = {measurement.box_id for measurement in measurement_list}
    selected_boxes = [box for box in selected_boxes if box.id in contributing_box_ids]
    export_codes = _build_export_codes(selected_boxes)
    selected_boxes.sort(key=lambda box: export_codes[box.id])
    return selected_boxes, measurement_list


def get_measurement_export_eligibility(
    *,
    boxes,
    date_from=None,
    date_to=None,
    zone_ids=None,
    include_other_zones=False,
):
    """Return contributing box identifiers without building an export file."""
    measurements = _measurement_queryset(
        boxes=boxes,
        date_from=date_from,
        date_to=date_to,
    )
    measurements = _filter_measurements_by_zones(
        measurements,
        zone_ids=zone_ids,
        include_other_zones=include_other_zones,
    )
    latest_measurements = list(
        measurements.order_by()
        .values("box_id")
        .annotate(latest_measurement_on=Max("measured_on"))
        .order_by("box_id")
    )
    return (
        [item["box_id"] for item in latest_measurements],
        measurements.count(),
        {item["box_id"]: item["latest_measurement_on"] for item in latest_measurements},
    )


def build_weekly_measurement_csv(
    *,
    boxes,
    date_from=None,
    date_to=None,
    zone_ids=None,
    include_other_zones=False,
):
    """Build a weekly wide CSV similar to the historical tracking workbooks."""
    selected_boxes, measurement_list = select_measurement_export_data(
        boxes=boxes,
        date_from=date_from,
        date_to=date_to,
        zone_ids=zone_ids,
        include_other_zones=include_other_zones,
    )
    export_codes = _build_export_codes(selected_boxes)
    measurements_by_week_and_box = {}
    for measurement in measurement_list:
        week_key = _iso_week_key(measurement.measured_on)
        measurements_by_week_and_box.setdefault(
            (week_key, measurement.box_id), []
        ).append(measurement)
    measurement_by_week_and_box = {
        key: _weekly_cell_measurement(rows)
        for key, rows in measurements_by_week_and_box.items()
    }

    effective_start, effective_end = _get_effective_period(
        measurement_list=measurement_list,
        date_from=date_from,
        date_to=date_to,
    )
    week_keys = _iter_iso_weeks(effective_start, effective_end)

    boxes_by_id = {box.pk: box for box in selected_boxes}
    visible_zones_by_measurement = {}
    temperature_zone_ids = set()
    temperature_dates = set()
    for measurement in measurement_list:
        box = boxes_by_id[measurement.box_id]
        source = _environment_box(measurement, box)
        if source is None:
            continue
        # Resolve the actual stay before masking so a hidden stay never falls
        # back to a visible location or setpoint.
        zone = visible_zone(
            _thermal_zone_for_date(source, measurement.measured_on), box.organization_id
        )
        if zone is not None:
            visible_zones_by_measurement[measurement.pk] = zone
            temperature_zone_ids.add(zone.id)
            temperature_dates.add(measurement.measured_on)
    daily_temperatures = {
        (
            temperature.thermal_zone_id,
            temperature.date,
        ): temperature.average_temperature_c
        for temperature in DailyTemperature.objects.filter(
            thermal_zone_id__in=temperature_zone_ids,
            date__in=temperature_dates,
        )
    }

    output = StringIO(newline="")
    # Include both CR and LF so csv.writer quotes fields containing either.
    writer = csv.writer(output, lineterminator="\r\n")
    header = ["Date", "année", "semaines cumulées", "semaines"]
    for box in selected_boxes:
        code = export_codes[box.id]
        header.extend(
            [
                "numéro de boite",
                f"{code}_polypes",
                f"{code}_polypes_estime",
                f"{code}_ephyrules",
                f"{code}_ephyrules_estime",
                f"{code}_temperature",
            ]
        )
    writer.writerow(map(_sanitize_csv_cell, header))

    for cumulative_week, week_key in enumerate(week_keys, start=1):
        row = [
            f"{week_key[0]}_S{week_key[1]}",
            week_key[0],
            cumulative_week,
            week_key[1],
        ]
        for box in selected_boxes:
            code = export_codes[box.id]
            measurement = measurement_by_week_and_box.get((week_key, box.id))
            if measurement is None:
                row.extend([code, "", "", "", "", ""])
                continue

            temperature = _measurement_temperature(
                thermal_zone=visible_zones_by_measurement.get(measurement.pk),
                measured_on=measurement.measured_on,
                daily_temperatures=daily_temperatures,
            )
            row.extend(
                [
                    code,
                    measurement.polyp_count,
                    _export_estimate_flag(measurement.polyp_count_estimated),
                    measurement.ephyrae_count,
                    _export_estimate_flag(measurement.ephyrae_count_estimated),
                    temperature,
                ]
            )
        writer.writerow(map(_sanitize_csv_cell, row))

    return output.getvalue(), {
        "box_count": len(selected_boxes),
        "box_ids": [box.id for box in selected_boxes],
        "measurement_count": len(measurement_list),
        "week_count": len(week_keys),
        "date_from": effective_start,
        "date_to": effective_end,
    }


def build_weekly_measurement_preview(
    *,
    boxes,
    date_from=None,
    date_to=None,
    zone_ids=None,
    include_other_zones=False,
):
    """Build aggregated chart data from the same selection as the CSV export."""
    csv_content, metadata = build_weekly_measurement_csv(
        boxes=boxes,
        date_from=date_from,
        date_to=date_to,
        zone_ids=zone_ids,
        include_other_zones=include_other_zones,
    )
    rows = list(csv.reader(StringIO(csv_content)))
    if not rows:
        return {"points": [], "metadata": metadata}

    header = rows[0]
    polyp_columns = [
        index for index, column in enumerate(header) if column.endswith("_polypes")
    ]
    ephyrae_columns = [
        index for index, column in enumerate(header) if column.endswith("_ephyrules")
    ]
    temperature_columns = [
        index for index, column in enumerate(header) if column.endswith("_temperature")
    ]

    points = []
    for row in rows[1:]:
        if not row:
            continue

        polyp_counts = [
            value
            for value in (_parse_int(row, index) for index in polyp_columns)
            if value is not None
        ]
        ephyrae_counts = [
            value
            for value in (_parse_int(row, index) for index in ephyrae_columns)
            if value is not None
        ]
        temperatures = [
            value
            for value in (_parse_float(row, index) for index in temperature_columns)
            if value is not None
        ]

        points.append(
            {
                "label": row[0],
                "polyp_count": sum(polyp_counts) if polyp_counts else None,
                "ephyrae_count": sum(ephyrae_counts) if ephyrae_counts else None,
                "average_temperature_c": (
                    round(sum(temperatures) / len(temperatures), 2)
                    if temperatures
                    else None
                ),
                "measurement_count": len(polyp_counts),
            }
        )

    return {"points": points, "metadata": metadata}


def _build_export_codes(boxes):
    candidate_codes = {
        box.id: _normalize_short_box_code(box.local_code) or _derive_short_box_code(box)
        for box in boxes
    }
    code_counts = Counter(code for code in candidate_codes.values() if code)
    return {
        box.id: (
            candidate_codes[box.id]
            if candidate_codes[box.id] and code_counts[candidate_codes[box.id]] == 1
            else box.global_code
        )
        for box in boxes
    }


def _normalize_short_box_code(value):
    code = str(value or "").strip()
    if not code:
        return ""
    parts = code.split(".")
    if len(parts) == 2 and all(part.isdigit() for part in parts):
        return f"{int(parts[0])}.{int(parts[1]):02d}"
    return ""


def _derive_short_box_code(box):
    strain_number = box.strain.number or _extract_last_number(box.strain.code)
    box_number = _extract_last_number(box.box_number)
    if strain_number is None or box_number is None:
        return ""
    return f"{strain_number}.{box_number:02d}"


def _extract_last_number(value):
    digits = ""
    for character in reversed(str(value or "")):
        if character.isdigit():
            digits = character + digits
        elif digits:
            break
    return int(digits) if digits else None


def _get_effective_period(*, measurement_list, date_from, date_to):
    measurement_dates = [measurement.measured_on for measurement in measurement_list]
    first_measurement = min(measurement_dates) if measurement_dates else None
    last_measurement = max(measurement_dates) if measurement_dates else None

    effective_start = date_from or first_measurement or date_to
    effective_end = date_to or last_measurement or date_from
    return effective_start, effective_end


def _iter_iso_weeks(start_date, end_date):
    if not start_date or not end_date:
        return []

    current_monday = start_date - timedelta(days=start_date.weekday())
    end_monday = end_date - timedelta(days=end_date.weekday())
    week_keys = []

    while current_monday <= end_monday:
        week_keys.append(_iso_week_key(current_monday))
        current_monday += timedelta(days=7)

    return week_keys


def _weekly_cell_measurement(records):
    """Pick the week-cell record: a regular record wins, the bonus is the fallback.

    Deterministic by product decision: never last-wins by date, so a regular
    record backdated earlier than the bonus still wins its own week.
    """
    regular = [
        record
        for record in records
        if record.origin != BiologicalMeasurement.Origin.BOX_CREATION
    ]
    pool = regular or list(records)
    return max(
        pool, key=lambda record: (record.measured_on, record.created_at, record.pk)
    )


def _iso_week_key(value):
    iso_calendar = value.isocalendar()
    return iso_calendar.year, iso_calendar.week


def _environment_box(measurement, canonical_box):
    if measurement.environment_source_box_id is None:
        return canonical_box
    source = measurement.environment_source_box
    # An explicitly linked but hidden source gives no evidence of a stay in
    # either box. Preserve the observation without a replacement temperature.
    return source if source.organization_id == canonical_box.organization_id else None


def _measurement_temperature(*, thermal_zone, measured_on, daily_temperatures):
    if thermal_zone is None:
        return None

    measured_temperature = daily_temperatures.get((thermal_zone.id, measured_on))
    if measured_temperature is not None:
        return measured_temperature
    return thermal_zone.target_temperature_c


def _thermal_zone_for_date(box, measured_on):
    locations = list(box.locations.all())
    for location in locations:
        starts_on = _local_date(location.starts_at)
        ends_on = _local_date(location.ends_at) if location.ends_at else None
        if location.end_date_unknown:
            if starts_on == measured_on:
                return location.thermal_zone
            continue
        if starts_on <= measured_on and (ends_on is None or measured_on <= ends_on):
            return location.thermal_zone
    return box.thermal_zone if not locations else None


def _measurement_queryset(*, boxes, date_from=None, date_to=None):
    measurements = BiologicalMeasurement.objects.canonical().filter(box_id__in=boxes)
    if date_from:
        measurements = measurements.filter(measured_on__gte=date_from)
    if date_to:
        measurements = measurements.filter(measured_on__lte=date_to)
    return measurements


def _filter_measurements_by_zones(
    measurements, *, zone_ids=None, include_other_zones=False
):
    selected_zone_ids = set(zone_ids or [])
    if not selected_zone_ids:
        return measurements

    measurements = measurements.alias(
        environment_box_id=Coalesce("environment_source_box_id", "box_id"),
    )
    matching_location = (
        BoxLocation.objects.filter(
            box_id=OuterRef("environment_box_id"),
            thermal_zone__organization_id=OuterRef("box__organization_id"),
            starts_at__date__lte=OuterRef("measured_on"),
        )
        .filter(
            Q(ends_at__isnull=True, end_date_unknown=False)
            | Q(ends_at__date__gte=OuterRef("measured_on"))
            | Q(end_date_unknown=True, starts_at__date=OuterRef("measured_on")),
        )
        .order_by("-starts_at")
    )
    location_history = BoxLocation.objects.filter(box_id=OuterRef("environment_box_id"))
    source_box = Box.objects.filter(
        pk=OuterRef("environment_box_id"),
        organization_id=OuterRef("box__organization_id"),
        thermal_zone__organization_id=OuterRef("box__organization_id"),
    )
    zoned_measurements = measurements.annotate(
        matched_zone_id=Subquery(
            matching_location.values("thermal_zone_id")[:1],
            output_field=IntegerField(),
        ),
        has_location_history=Exists(location_history),
    ).annotate(
        export_zone_id=Case(
            When(
                has_location_history=False,
                then=Subquery(source_box.values("thermal_zone_id")[:1]),
            ),
            default=F("matched_zone_id"),
            output_field=IntegerField(),
        )
    )
    measurements_in_selected_zones = zoned_measurements.filter(
        Q(environment_source_box__isnull=True)
        | Q(environment_source_box__organization_id=F("box__organization_id")),
        export_zone_id__in=selected_zone_ids,
    )
    if not include_other_zones:
        return measurements_in_selected_zones

    qualifying_box_ids = (
        measurements_in_selected_zones.order_by().values("box_id").distinct()
    )
    return measurements.filter(box_id__in=Subquery(qualifying_box_ids))


def _local_date(value):
    if timezone.is_aware(value):
        return timezone.localtime(value).date()
    return value.date()


def _export_estimate_flag(value):
    if value is None:
        return ""
    return "oui" if value else "non"


def _sanitize_csv_cell(value):
    if isinstance(value, str) and value.startswith(("=", "+", "-", "@", "\t", "\r")):
        return "'" + value
    if isinstance(value, Decimal):
        # Format typed measurements without treating negative numbers as text.
        text = format(value, "f")
        return text.rstrip("0").rstrip(".") if "." in text else text
    return value


def _parse_int(row, index):
    if index >= len(row) or row[index] == "":
        return None
    try:
        return int(row[index])
    except ValueError:
        return None


def _parse_float(row, index):
    if index >= len(row) or row[index] == "":
        return None
    try:
        return float(row[index])
    except ValueError:
        return None
