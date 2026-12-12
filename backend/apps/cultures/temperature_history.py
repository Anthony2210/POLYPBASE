"""Daily temperatures supported by a box's recorded occupancy."""

from collections import defaultdict
from dataclasses import dataclass
from datetime import datetime, time, timedelta, timezone as datetime_timezone

from django.db.models import (
    BigIntegerField,
    Case,
    Count,
    Exists,
    F,
    OuterRef,
    Q,
    Subquery,
    Value,
    When,
)
from django.db.models.functions import Coalesce, TruncDate
from django.db.models.lookups import Exact
from django.utils import timezone

from apps.measurements.models import DailyTemperature, HistoricalTemperatureReading
from apps.measurements.temperature_series import (
    historical_temperature_point,
    iso_week_bounds,
)

from .models import Box, BoxLocation
from .zone_visibility import visible_zone


MAX_TEMPERATURE_RANGE_DAYS = 366


def identity_box_ids(box):
    """Return the canonical box and the retired same-institution identities merged into it."""
    merged = Box.objects.filter(
        merged_into_id=box.pk, organization_id=box.organization_id
    )
    return [box.pk, *merged.order_by("pk").values_list("pk", flat=True)]


def box_temperature_queryset(box, start, end):
    """Use EXISTS to avoid duplicates and queries per location, even on revisits.

    Daily temperatures belong to thermal zones. A zone temperature is listed
    only when a recorded period of this culture, or of a retired identity merged
    into it, covers that day; no temperature is ever created for a period.
    """
    # Preserve the detail serializer's UTC datetime.date() boundaries, rather
    # than silently changing historical attribution to the active timezone.
    occupancy = (
        BoxLocation.objects.filter(
            Q(box_id=box.pk) | Q(box__merged_into_id=box.pk),
            box__organization_id=box.organization_id,
            thermal_zone__organization_id=box.organization_id,
            thermal_zone_id=OuterRef("thermal_zone_id"),
        )
        .annotate(
            start_day=TruncDate("starts_at", tzinfo=datetime_timezone.utc),
            end_day=Coalesce(
                TruncDate("ends_at", tzinfo=datetime_timezone.utc),
                Value(timezone.localdate()),
            ),
        )
        .filter(start_day__lte=OuterRef("date"))
        .filter(
            Q(end_date_unknown=True, start_day=OuterRef("date"))
            | Q(end_date_unknown=False, end_day__gte=OuterRef("date"))
        )
    )
    return (
        DailyTemperature.objects.filter(
            thermal_zone__organization_id=box.organization_id,
            date__range=(start, end),
        )
        .filter(Exists(occupancy))
        # Days on or after the zone's first probe-derived day belong to the
        # probe era: a missing day there is an outage, never bridged.
        .annotate(
            probe_started=Exists(
                DailyTemperature.objects.filter(
                    thermal_zone_id=OuterRef("thermal_zone_id"),
                    computed_from_probes=True,
                    date__lte=OuterRef("date"),
                )
            )
        )
        .select_related("thermal_zone")
        .order_by("date", "thermal_zone_id")
    )


def _recorded_code(box):
    return box.previous_global_code or box.global_code


def _utc_day(value):
    return value.astimezone(datetime_timezone.utc).date() if value is not None else None


def temperature_support_periods(box):
    """Recorded periods per identity; each keeps the box record it came from."""
    ids = identity_box_ids(box)
    boxes = {
        row.pk: row
        for row in Box.objects.filter(pk__in=ids, organization_id=box.organization_id)
    }
    today = timezone.localdate()
    periods = []
    for location in (
        BoxLocation.objects.filter(
            box_id__in=ids,
            thermal_zone__organization_id=box.organization_id,
        )
        .select_related("thermal_zone")
        .order_by("starts_at", "pk")
    ):
        start = _utc_day(location.starts_at)
        unknown = location.end_date_unknown
        periods.append(
            {
                "location_id": location.pk,
                "box_id": location.box_id,
                "box_code": _recorded_code(boxes[location.box_id]),
                "zone_id": location.thermal_zone_id,
                "zone_name": location.thermal_zone.name,
                "start": start,
                "end_unknown": unknown,
                # An unknown end proves only the recorded start day.
                "last_proven_day": start
                if unknown
                else (_utc_day(location.ends_at) or today),
                "open_ended": unknown or location.ends_at is None,
            }
        )
    return periods


def location_provenance_conflicts(box):
    """List different-zone periods of the merged identities that may overlap.

    Both histories are retained as recorded. Nothing here decides which zone
    was the physical one; an unknown end is treated as possibly still open.
    """
    periods = temperature_support_periods(box)
    conflicts = []
    for index, first in enumerate(periods):
        for second in periods[index + 1 :]:
            if (
                first["box_id"] == second["box_id"]
                or first["zone_id"] == second["zone_id"]
            ):
                continue
            first_end = None if first["open_ended"] else first["last_proven_day"]
            second_end = None if second["open_ended"] else second["last_proven_day"]
            overlaps = (first_end is None or second["start"] <= first_end) and (
                second_end is None or first["start"] <= second_end
            )
            if overlaps:
                conflicts.append(
                    {
                        "locations": [
                            {
                                key: period[key]
                                for key in (
                                    "location_id",
                                    "box_id",
                                    "box_code",
                                    "zone_id",
                                    "zone_name",
                                )
                            }
                            | {"end_unknown": period["end_unknown"]}
                            for period in (first, second)
                        ],
                        "basis": "end_unknown"
                        if first["end_unknown"] or second["end_unknown"]
                        else "recorded",
                    }
                )
    return conflicts


def has_merged_identity(box):
    """True for a merge target or a retired identity; both always keep a previous code."""
    return bool(box.previous_global_code)


def temperature_history_point(temperature, support_periods=None):
    point = temperature_history_point_values(temperature)
    point["computed_from_probes"] = temperature.computed_from_probes
    if hasattr(temperature, "probe_started"):
        point["probe_started"] = temperature.probe_started
    if support_periods is not None:
        point["supported_by"] = [
            {
                "location_id": period["location_id"],
                "box_id": period["box_id"],
                "box_code": period["box_code"],
            }
            for period in support_periods
            if period["zone_id"] == temperature.thermal_zone_id
            and period["start"] <= temperature.date
            and (
                temperature.date == period["start"]
                if period["end_unknown"]
                else temperature.date <= period["last_proven_day"]
            )
        ]
    return point


def temperature_history_point_values(temperature):
    return {
        "date": temperature.date,
        "average_temperature_c": float(temperature.average_temperature_c),
        "min_temperature_c": (
            float(temperature.min_temperature_c)
            if temperature.min_temperature_c is not None
            else None
        ),
        "max_temperature_c": (
            float(temperature.max_temperature_c)
            if temperature.max_temperature_c is not None
            else None
        ),
        "zone_id": temperature.thermal_zone_id,
        "zone_name": temperature.thermal_zone.name,
    }


def historical_reading_has_foreign_stay():
    """SQL predicate for a reading attributed to a foreign stay on its measurement day.

    Resolve the latest covering stay before checking its organization, so an
    overlapping local stay cannot hide a foreign destination. The ISO week
    remains the reading's precision, not a basis for choosing a stay.
    """
    box_id = OuterRef("biological_measurement__box_id")
    organization = "biological_measurement__box__organization_id"
    day = OuterRef("biological_measurement__measured_on")
    stay = (
        BoxLocation.objects.filter(
            Q(box_id=box_id) | Q(box__merged_into_id=box_id),
            box__organization_id=OuterRef(organization),
        )
        .annotate(
            start_day=TruncDate("starts_at", tzinfo=datetime_timezone.utc),
            end_day=TruncDate("ends_at", tzinfo=datetime_timezone.utc),
        )
        .filter(start_day__lte=day)
        .filter(Q(ends_at__isnull=True) | Q(end_day__gte=day))
        .order_by("-starts_at", "-pk")
    )
    stay_organization = Coalesce(
        Subquery(stay.values("thermal_zone__organization_id")[:1]),
        F(organization),
        output_field=BigIntegerField(),
    )
    return ~Exact(stay_organization, F(organization))


def page_historical_reading_has_foreign_stay(organization_ids):
    """Foreign-stay predicate for a batch of canonical (unmerged) box identities."""
    # Keep the candidate set and exact attribution in the same SQL snapshot.
    candidates = (
        BoxLocation.objects.filter(box__organization_id__in=organization_ids)
        .exclude(thermal_zone__organization_id=F("box__organization_id"))
        .order_by()
        .annotate(owner_id=Coalesce("box__merged_into_id", "box_id"))
        .values("owner_id")
    )
    return Case(
        When(
            biological_measurement__box_id__in=candidates,
            then=historical_reading_has_foreign_stay(),
        ),
        default=Value(False),
    )


def exclude_foreign_historical_readings(readings):
    """Keep local or unattributed readings without loading stay data separately."""
    return readings.filter(~historical_reading_has_foreign_stay())


def _confirmed_temperature_readings():
    return HistoricalTemperatureReading.objects.filter(
        biological_measurement__duplicate_of__isnull=True,
        biological_measurement__box__merged_into__isnull=True,
        association_status=HistoricalTemperatureReading.AssociationStatus.CONFIRMED,
    )


def confirmed_box_temperature_readings(box):
    return exclude_foreign_historical_readings(
        _confirmed_temperature_readings().filter(
            biological_measurement__box_id=box.pk,
            biological_measurement__box__organization_id=box.organization_id,
        )
    )


def _historical_temperature_range(readings, start, end, *, include_earlier_for=()):
    first_week = start - timedelta(days=start.weekday())
    return (
        readings.filter(biological_measurement__week_start__lte=end)
        .filter(
            Q(biological_measurement__week_start__gte=first_week)
            | Q(biological_measurement__box_id__in=include_earlier_for)
        )
        .annotate(evidence_total=Count("evidences"))
        .select_related("biological_measurement")
        .order_by("biological_measurement__week_start", "pk")
    )


def overview_historical_temperature_readings(
    box_ids, organization_ids, start, end, *, include_earlier_for
):
    """Fetch confirmed readings of the authorized canonical Overview boxes."""
    return _historical_temperature_range(
        _confirmed_temperature_readings()
        .filter(
            biological_measurement__box_id__in=box_ids,
            biological_measurement__box__organization_id__in=organization_ids,
        )
        .filter(~page_historical_reading_has_foreign_stay(organization_ids)),
        start,
        end,
        include_earlier_for=include_earlier_for,
    ).only(
        "iso_year",
        "iso_week",
        "temperature_c",
        "association_status",
        "biological_measurement__box_id",
        "biological_measurement__measured_on",
        "biological_measurement__week_start",
    )


def box_historical_temperature_queryset(box, start, end):
    """Week-precision readings whose ISO week overlaps the inclusive range.

    Scope comes from the biological measurement's Box, never a client id.
    Pending associations and readings attributed to foreign stays are excluded.
    """
    return _historical_temperature_range(
        confirmed_box_temperature_readings(box), start, end
    )


@dataclass(frozen=True)
class TemperatureStay:
    location: BoxLocation
    next_start: datetime | None

    @property
    def display_end(self):
        # Ordinary moves close the origin and open the destination at moved_at.
        # Succession also bounds an older open or overlapping location for display.
        end = self.location.ends_at
        if end is None or (self.next_start is not None and self.next_start < end):
            return self.next_start
        return end


def temperature_stays(box):
    """Load all stay boundaries for an authorized box and its retired aliases.

    Callers must check zone visibility before using any stay as a value source.
    """
    locations = list(
        BoxLocation.objects.filter(
            Q(box_id=box.pk) | Q(box__merged_into_id=box.pk),
            box__organization_id=box.organization_id,
        )
        .select_related("thermal_zone")
        .order_by("starts_at", "pk")
    )
    return _temperature_stays(locations)


def _temperature_stays(locations):
    return [
        TemperatureStay(
            location,
            locations[index + 1].starts_at if index + 1 < len(locations) else None,
        )
        for index, location in enumerate(locations)
    ]


def overview_temperature_stays(boxes, organization_ids):
    """Load authorized identities' stay boundaries, including hidden destinations."""
    boxes_by_id = {box.pk: box for box in boxes}
    locations_by_box = defaultdict(list)
    locations = (
        BoxLocation.objects.filter(
            Q(box_id__in=boxes_by_id) | Q(box__merged_into_id__in=boxes_by_id),
            box__organization_id__in=organization_ids,
        )
        .annotate(
            owner_id=Coalesce("box__merged_into_id", "box_id"),
            owner_organization_id=F("box__organization_id"),
        )
        .select_related("thermal_zone")
        .order_by("starts_at", "pk")
    )
    for location in locations:
        owner = boxes_by_id.get(location.owner_id)
        if (
            owner is not None
            and location.owner_organization_id == owner.organization_id
        ):
            locations_by_box[owner.pk].append(location)
    return {
        box_id: _temperature_stays(locations)
        for box_id, locations in locations_by_box.items()
    }


def daily_temperature_periods(box, stays, start, end):
    """Mirror the daily endpoint's inclusive UTC eligibility, not fill bounds."""
    for stay in stays:
        location = stay.location
        zone = visible_zone(location.thermal_zone, box.organization_id)
        if zone is None:
            continue
        first = _utc_day(location.starts_at)
        last = (
            first if location.end_date_unknown else (_utc_day(location.ends_at) or end)
        )
        lower, upper = max(start, first), min(end, last)
        if lower <= upper:
            yield {
                "zone_id": zone.pk,
                "zone_name": zone.name,
                "start": lower.isoformat(),
                "end": upper.isoformat(),
            }


def historical_reading_stay(day, stays):
    """Keep the existing UTC-date attribution; the latest eligible start wins."""
    for stay in reversed(stays):
        location = stay.location
        if _utc_day(location.starts_at) <= day and (
            location.ends_at is None
            or location.end_date_unknown
            or day <= _utc_day(location.ends_at)
        ):
            return stay
    return None


def utc_midnight(day):
    return datetime.combine(day, time.min, tzinfo=datetime_timezone.utc)


def temperature_display_bounds(first_day, last_day, starts_at, ends_at):
    """Return exact UTC overrides for an inclusive date interval's geometry."""
    first = utc_midnight(first_day)
    after_last = utc_midnight(last_day + timedelta(days=1))
    display_start = max(first, min(starts_at, after_last))
    display_end = (
        min(after_last, max(ends_at, first)) if ends_at is not None else after_last
    )
    # An attributed historical reading can survive a conflicting location record
    # even when none of its week is drawable. Keep the point, not the geometry.
    display_start = min(display_start, display_end)
    bounds = {}
    if display_start != first or display_end == first:
        bounds["display_starts_at"] = display_start.isoformat()
    if display_end != after_last or display_start == after_last:
        bounds["display_ends_at"] = display_end.isoformat()
    return bounds


def historical_temperature_history_points(box, readings, *, stays=None):
    """Project a page for an authorized box without changing the historical dates."""
    if stays is None:
        stays = temperature_stays(box) if readings else []
    points = []
    for reading in readings:
        stay = historical_reading_stay(
            reading.biological_measurement.measured_on, stays
        )
        zone = (
            visible_zone(stay.location.thermal_zone, box.organization_id)
            if stay
            else None
        )
        # SQL applies this rule before pagination; never serialize a foreign point.
        if stay is not None and zone is None:
            continue
        point = historical_temperature_history_point(reading, zone.pk if zone else None)
        if stay is not None:
            point.update(
                temperature_display_bounds(
                    *iso_week_bounds(reading.iso_year, reading.iso_week),
                    stay.location.starts_at,
                    stay.display_end,
                )
            )
        points.append(point)
    return points


def historical_temperature_history_point(reading, thermal_zone_id=None):
    return historical_temperature_point(
        reading_id=reading.pk,
        biological_measurement_id=reading.biological_measurement_id,
        box_id=reading.biological_measurement.box_id,
        iso_year=reading.iso_year,
        iso_week=reading.iso_week,
        temperature_c=reading.temperature_c,
        evidence_count=reading.evidence_total,
        association_status=reading.association_status,
        thermal_zone_id=thermal_zone_id,
    )
