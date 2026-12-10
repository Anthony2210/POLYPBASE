"""Period temperature of each biological record, computed server-side.

The record tooltip shows the temperature of the period since the previous
record. Computing it here keeps years of daily data out of the browser: every
endpoint that serves records also serves the period summary, through the
box temperature series of the temperature-history module.

INVARIANT: zero is a real measurement. A period without data has no payload;
it is never reported as zero.
"""

from bisect import bisect_left, bisect_right
from collections import defaultdict
from datetime import timedelta
from decimal import Decimal

from datetime import timezone as datetime_timezone

from django.db.models import F, Q, Value
from django.db.models.functions import Coalesce, TruncDate

from apps.measurements.models import (
    BiologicalMeasurement,
    DailyTemperature,
    HistoricalTemperatureReading,
)
from apps.measurements.temperature_series import iso_week_bounds, temperature_decimal

from .models import BoxLocation
from .temperature_history import (
    box_historical_temperature_queryset,
    box_temperature_queryset,
    page_historical_reading_has_foreign_stay,
)

# A period without daily values may fall back to week-precision readings whose
# ISO week snapshot can sit one week away from the measurement's own week, so
# the weekly series is read with one week of margin on both sides. The
# authoritative overlap test always uses the reading's own ISO week.
WEEK_MARGIN_DAYS = 7
FIRST_RECORD_FALLBACK_DAYS = 7


def first_period_start(record_day, created_on):
    """Start of the first record's period.

    The box creation date when it is known and precedes the record, otherwise
    the seven days before the record: a creation date after the record (for
    example a re-import) is not a usable anchor.
    """
    if created_on is not None and created_on <= record_day:
        return created_on
    return record_day - timedelta(days=FIRST_RECORD_FALLBACK_DAYS)


def _period_ranges(record_days, created_on, previous=None):
    """(record day, inclusive start, inclusive end) per unique record day."""
    ranges = []
    for day in sorted(set(record_days)):
        start = (
            first_period_start(day, created_on)
            if previous is None
            else previous + timedelta(days=1)
        )
        ranges.append((day, start, day))
        previous = day
    return ranges


def record_period_payloads(
    record_days, created_on, daily_samples, weekly_samples, *, previous_day=None
):
    """Payload per record day; days without temperature data get no entry.

    `daily_samples` are `(day, mean, min or None, max or None)` tuples of one
    recorded occupancy zone; several zones may cover the same day. The period
    mean is the mean of the daily means, its bounds the minimum of the daily
    minima and the maximum of the daily maxima. `weekly_samples` are
    `(week start, week end, value)` tuples and only count for a period without
    any daily value; a week is then its own mean, minimum, and maximum.
    """
    daily_by_day = {}
    for sample in daily_samples:
        daily_by_day.setdefault(sample[0], []).append(sample[1:])
    daily_days = sorted(daily_by_day)
    # ISO weeks do not partially overlap. One sorted key array bounds each
    # lookup; retain source order within the slice for Decimal arithmetic.
    weekly = sorted(enumerate(weekly_samples), key=lambda item: item[1][0])
    week_starts = [sample[0] for _, sample in weekly]
    week_ends = [sample[1] for _, sample in weekly]
    payloads = {}
    for record_day, start, end in _period_ranges(record_days, created_on, previous_day):
        averages, minima, maxima = [], [], []
        for day in daily_days[
            bisect_left(daily_days, start) : bisect_right(daily_days, end)
        ]:
            for average, minimum, maximum in daily_by_day[day]:
                averages.append(average)
                if minimum is not None:
                    minima.append(minimum)
                if maximum is not None:
                    maxima.append(maximum)
        if averages:
            mean = sum(averages, Decimal(0)) / len(averages)
            payload = {
                "mean_c": str(mean),
                "min_c": str(min(minima)) if minima else None,
                "max_c": str(max(maxima)) if maxima else None,
            }
        else:
            lo, hi = bisect_left(week_ends, start), bisect_right(week_starts, end)
            weeks = [sample[2] for _, sample in sorted(weekly[lo:hi])]
            if not weeks:
                continue
            # A week-only value is its own mean, minimum, and maximum.
            mean = sum(weeks, Decimal(0)) / len(weeks)
            payload = {
                "mean_c": str(mean),
                "min_c": str(min(weeks)),
                "max_c": str(max(weeks)),
            }
        payload["start"] = start.isoformat()
        payload["end"] = end.isoformat()
        payloads[record_day] = payload
    return payloads


def _series_for(box, load_start, load_end):
    """Daily and weekly samples of the box's own series, in two queries."""
    daily = [
        (
            row.date,
            row.average_temperature_c,
            row.min_temperature_c,
            row.max_temperature_c,
        )
        for row in box_temperature_queryset(box, load_start, load_end)
    ]
    weekly = [
        (
            *iso_week_bounds(reading.iso_year, reading.iso_week),
            temperature_decimal(reading.temperature_c),
        )
        for reading in box_historical_temperature_queryset(
            box,
            load_start - timedelta(days=WEEK_MARGIN_DAYS),
            load_end + timedelta(days=WEEK_MARGIN_DAYS),
        )
    ]
    return daily, weekly


def _load_bounds(chain_days, created_on, previous_day=None):
    """Inclusive range covering every requested period of the chain."""
    if not chain_days:
        return None
    start = (
        first_period_start(min(chain_days), created_on)
        if previous_day is None
        else previous_day + timedelta(days=1)
    )
    return start, max(chain_days)


def annotate_record_period_temperatures(box, measurements, *, chain_days=None):
    """Attach `.period_temperature` to each measurement of one box.

    Canonical records receive the period payload; duplicates stay None: they
    are evidence, not chain records. `chain_days` are the box's full canonical
    record days and must be supplied whenever `measurements` is a narrower
    window (a page, an export range): the previous record of the first loaded
    record can sit outside the window. Two queries serve any number of records.
    """
    if chain_days is None:
        chain_days = [
            measurement.measured_on
            for measurement in measurements
            if measurement.duplicate_of_id is None
        ]
    bounds = _load_bounds(chain_days, box.created_on)
    payloads = {}
    if bounds is not None:
        daily, weekly = _series_for(box, *bounds)
        payloads = record_period_payloads(chain_days, box.created_on, daily, weekly)
    for measurement in measurements:
        measurement.period_temperature = (
            None
            if measurement.duplicate_of_id is not None
            else payloads.get(measurement.measured_on)
        )


def canonical_record_days(box_id):
    """The box's full canonical record days, for windowed payloads."""
    return (
        BiologicalMeasurement.objects.canonical()
        .filter(box_id=box_id)
        .values_list("measured_on", flat=True)
    )


def page_record_period_payloads(
    boxes, chain_days_by_box, organization_ids, *, today, previous_days=None
):
    """Period payload per record day for a page of boxes.

    A fixed number of queries serves the whole page (occupancy periods, daily
    aggregates, week-precision readings), whatever the box and record counts.
    Each box keeps the temperature-history series semantics: the daily rows of
    the zones its recorded occupancy — or a merged identity's — covers, and its
    own confirmed historical readings. The caller supplies the current day
    used to close open location periods. For a window, `previous_days` anchors
    the first loaded record to the preceding canonical record, when present.
    """
    previous_days = previous_days or {}
    page_ids = {box.pk for box in boxes}
    if not page_ids:
        return {}
    ranges = []
    for box in boxes:
        bounds = _load_bounds(
            chain_days_by_box.get(box.pk, ()), box.created_on, previous_days.get(box.pk)
        )
        if bounds is not None:
            ranges.append(bounds)
    if not ranges:
        return {box.pk: {} for box in boxes}
    page_start = min(start for start, _ in ranges)
    page_end = max(end for _, end in ranges)

    # One query lists every location of the page boxes and of the identities
    # merged into them; the day semantics match box_temperature_queryset.
    locations = (
        BoxLocation.objects.filter(
            Q(box_id__in=page_ids) | Q(box__merged_into_id__in=page_ids),
            box__organization_id__in=organization_ids,
            thermal_zone__organization_id__in=organization_ids,
            box__organization_id=F("thermal_zone__organization_id"),
        )
        .annotate(
            start_day=TruncDate("starts_at", tzinfo=datetime_timezone.utc),
            end_day=Coalesce(
                TruncDate("ends_at", tzinfo=datetime_timezone.utc), Value(today)
            ),
        )
        .values_list(
            "box_id",
            "box__merged_into_id",
            "thermal_zone_id",
            "start_day",
            "end_day",
            "end_date_unknown",
        )
    )
    periods_by_zone = defaultdict(list)
    for box_id, merged_into_id, zone_id, start_day, end_day, end_unknown in locations:
        owner = box_id if box_id in page_ids else merged_into_id
        if owner is None:
            continue
        if end_unknown:
            periods_by_zone[zone_id].append((owner, start_day, start_day))
        else:
            periods_by_zone[zone_id].append((owner, start_day, end_day or today))
    zone_ids = set(periods_by_zone)

    daily_by_box = defaultdict(list)
    # The page reads stay within a fixed budget of three queries. A page
    # without recorded locations skips the daily read entirely: Django
    # resolves the empty IN without reaching the database.
    rows = DailyTemperature.objects.filter(
        thermal_zone__organization_id__in=organization_ids,
        thermal_zone_id__in=zone_ids,
        date__range=(page_start, page_end),
    ).values_list(
        "thermal_zone_id",
        "date",
        "average_temperature_c",
        "min_temperature_c",
        "max_temperature_c",
    )
    for zone_id, day, average, minimum, maximum in rows:
        # One sample per covering box and zone-day, like the EXISTS
        # attribution of box_temperature_queryset: overlapping occupancy
        # periods of one box in one zone never re-count the day, while
        # distinct zones covering the same day stay distinct samples.
        owners = {
            owner
            for owner, start, end in periods_by_zone[zone_id]
            if start <= day <= end
        }
        for owner in owners:
            daily_by_box[owner].append((day, average, minimum, maximum))

    weekly_by_box = defaultdict(list)
    first_week = (
        page_start
        - timedelta(days=page_start.weekday())
        - timedelta(days=WEEK_MARGIN_DAYS)
    )
    readings = HistoricalTemperatureReading.objects.filter(
        biological_measurement__box_id__in=page_ids,
        biological_measurement__duplicate_of__isnull=True,
        biological_measurement__box__merged_into__isnull=True,
        biological_measurement__box__organization_id__in=organization_ids,
        association_status=HistoricalTemperatureReading.AssociationStatus.CONFIRMED,
        biological_measurement__week_start__gte=first_week,
        biological_measurement__week_start__lte=page_end
        + timedelta(days=WEEK_MARGIN_DAYS),
    )
    rows = readings.filter(
        ~page_historical_reading_has_foreign_stay(organization_ids)
    ).values_list(
        "biological_measurement__box_id", "iso_year", "iso_week", "temperature_c"
    )
    for box_id, iso_year, iso_week, temperature_c in rows:
        start, end = iso_week_bounds(iso_year, iso_week)
        weekly_by_box[box_id].append((start, end, temperature_decimal(temperature_c)))

    payloads_by_box = {}
    for box in boxes:
        payloads_by_box[box.pk] = record_period_payloads(
            chain_days_by_box.get(box.pk, ()),
            box.created_on,
            daily_by_box.get(box.pk, ()),
            weekly_by_box.get(box.pk, ()),
            previous_day=previous_days.get(box.pk),
        )
    return payloads_by_box
