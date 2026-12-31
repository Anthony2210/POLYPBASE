"""Chart inputs of the family boxes shown on the box sheet "Parenté" tab.

Each box gets the Overview chart batch projection and its stored mother
snapshots, over its whole history and whatever its status.
"""

from collections import defaultdict
from datetime import date

from django.db.models import Prefetch

from apps.measurements.models import BiologicalMeasurement

from .biological_timeline import subculture_snapshot
from .box_history import box_chart_lifecycle_events
from .lineage_graph import LINEAGE_GRAPH_MAX_NODES, family_traversal
from .models import Box, BoxMovement, SubcultureEvent
from .overview_temperature import overview_chart_temperatures
from .reconstructed_movement_reader import read_reconstructed_movements_by_box
from .record_period_temperature import page_record_period_payloads
from .serializers import BoxLocationSerializer, BoxMovementSerializer
from .temperature_history import overview_temperature_stays
from .zone_visibility import visible_zone

FAMILY_CHART_BATCH_SIZE = 48


class FamilyChartBoxesError(ValueError):
    """A requested box is outside the root's visible family."""


def build_family_charts(*, root_box, organization_ids, box_ids, reference_date):
    """Return the chart batch and mother snapshots for ``box_ids`` of the family.

    The caller must have authorized ``root_box`` within ``organization_ids``.
    Every requested id must belong to the family the lineage read returns for
    the same root and scope; otherwise ``FamilyChartBoxesError`` is raised and
    nothing is read. Temperatures follow the Overview rules: daily aggregates
    of the zones each box occupied, foreign zones masked, then week-precision
    historical readings and setpoints.

    PERF: The query count is fixed for a batch of any size up to
    ``FAMILY_CHART_BATCH_SIZE``.
    """
    family = family_traversal(
        root_box_id=root_box.id,
        organization_ids=organization_ids,
        max_nodes=LINEAGE_GRAPH_MAX_NODES,
    )
    requested = set(box_ids)
    if not requested or not requested <= family.box_ids:
        raise FamilyChartBoxesError(box_ids)

    boxes = list(
        Box.objects.filter(
            pk__in=requested,
            organization_id__in=organization_ids,
            merged_into__isnull=True,
        )
        .select_related("thermal_zone")
        .prefetch_related(
            Prefetch(
                "movements",
                queryset=BoxMovement.objects.select_related(
                    "from_thermal_zone", "to_thermal_zone", "user"
                ).order_by("-moved_at", "-pk"),
                to_attr="family_movements",
            )
        )
        .order_by("pk")
    )
    stays_by_box = overview_temperature_stays(boxes, organization_ids)
    transitions_by_box = read_reconstructed_movements_by_box(
        organization_ids=organization_ids,
        boxes=boxes,
    )
    lifecycle_by_box = box_chart_lifecycle_events(boxes=boxes)
    box_ids = [box.id for box in boxes]
    subcultures_by_box = defaultdict(list)
    for event in (
        SubcultureEvent.objects.filter(parent_box_id__in=box_ids)
        .only(
            "parent_box_id",
            "event_date",
            "parent_state_sequence",
            "parent_polyp_count_before",
            "parent_polyp_count_after",
        )
        .order_by("parent_box_id", "event_date", "parent_state_sequence", "pk")
    ):
        subcultures_by_box[event.parent_box_id].append(subculture_snapshot(event))

    measurements_by_box = defaultdict(list)
    chain_days_by_box = defaultdict(list)
    rows = (
        BiologicalMeasurement.objects.canonical()
        .filter(box_id__in=box_ids)
        .order_by("box_id", "measured_on", "created_at")
        .values_list(
            "box_id",
            "measured_on",
            "polyp_count",
            "polyp_count_estimated",
            "ephyrae_count",
            "ephyrae_count_estimated",
            "salinity_psu",
            "polyp_state_sequence",
        )
    )
    for (
        box_id,
        measured_on,
        polyp_count,
        polyp_count_estimated,
        ephyrae_count,
        ephyrae_count_estimated,
        salinity_psu,
        state_sequence,
    ) in rows:
        chain_days_by_box[box_id].append(measured_on)
        measurements_by_box[box_id].append(
            {
                "date": measured_on.isoformat(),
                "state_sequence": state_sequence,
                # INVARIANT: 0 is a reading; a missing count stays None.
                "polyp_count": polyp_count,
                "polyp_count_estimated": polyp_count_estimated,
                "ephyrae_count": ephyrae_count,
                "ephyrae_count_estimated": ephyrae_count_estimated,
                "salinity_psu": str(salinity_psu) if salinity_psu is not None else None,
            }
        )
    earliest_by_box = {
        box_id: days[0] for box_id, days in chain_days_by_box.items() if days
    }

    temperatures_by_box, temperatures_by_zone = overview_chart_temperatures(
        boxes,
        organization_ids,
        history_start=reference_date,
        reference_date=reference_date,
        complete_history=True,
        chart_batch=False,
        known_zone_ids=set(),
        earliest_measurement_by_box=earliest_by_box,
        measurement_days_by_box=chain_days_by_box,
        stays_by_box=stays_by_box,
        transitions_by_box=transitions_by_box,
    )
    period_payloads_by_box = page_record_period_payloads(
        boxes, chain_days_by_box, organization_ids, today=reference_date
    )
    for box_id, points in measurements_by_box.items():
        payload_by_day = period_payloads_by_box.get(box_id, {})
        for point, day in zip(points, chain_days_by_box[box_id], strict=True):
            point["period_temperature"] = payload_by_day.get(day)

    results = []
    for box in boxes:
        temperatures = temperatures_by_box.get(
            box.id,
            {
                "temperature_periods": [],
                "historical_temperatures": [],
                "temperature_setpoints": [],
            },
        )
        locations = [
            stay.location
            for stay in stays_by_box.get(box.pk, ())
            if stay.location.box_id == box.pk
            and visible_zone(stay.location.thermal_zone, box.organization_id)
            is not None
        ]
        results.append(
            {
                "id": box.id,
                "earliest_biological_measurement_on": (
                    earliest_by_box[box.id].isoformat()
                    if box.id in earliest_by_box
                    else None
                ),
                "locations": [
                    {
                        **location,
                        "thermal_zone": {
                            "id": location["thermal_zone"]["id"],
                            "name": location["thermal_zone"]["name"],
                        },
                    }
                    for location in BoxLocationSerializer(locations, many=True).data
                ],
                "movements": BoxMovementSerializer(
                    box.family_movements, many=True
                ).data,
                "measurements": measurements_by_box.get(box.id, []),
                "subcultures": subcultures_by_box.get(box.id, []),
                "historical_transitions": transitions_by_box.get(box.id, []),
                "lifecycle_events": lifecycle_by_box.get(box.id, []),
                **temperatures,
                "average_temperature_c": _average_daily_temperature(
                    temperatures["temperature_periods"], temperatures_by_zone
                ),
                "location_setpoint_c": _location_setpoint(
                    box, stays_by_box.get(box.pk, ())
                ),
            }
        )
    return {
        "history_end_date": reference_date.isoformat(),
        "results": results,
        "temperatures_by_zone": {
            str(zone_id): values for zone_id, values in temperatures_by_zone.items()
        },
    }


def _location_setpoint(box, stays):
    """Current setpoint of the box's location, shown when no day was measured.

    An active box reads its current location; any other box reads the location
    of its last own stay. A location of another institution is never exposed,
    and no earlier location stands in for it. ``None`` when there is no
    location or no setpoint; a 0 °C setpoint is returned as ``"0.0"``.
    """
    if box.status == Box.Status.ACTIVE:
        zone = box.thermal_zone
    else:
        own = [stay.location for stay in stays if stay.location.box_id == box.pk]
        zone = own[-1].thermal_zone if own else None
    zone = visible_zone(zone, box.organization_id)
    if zone is None or zone.target_temperature_c is None:
        return None
    return str(zone.target_temperature_c)


def _average_daily_temperature(periods, temperatures_by_zone):
    """Mean of the measured daily averages during the box's own stays.

    Setpoints and week-precision readings never count. ``None`` when no day
    was measured; a day measured at 0 °C counts as 0.
    """
    days = {}
    for period in periods:
        start = date.fromisoformat(period["start"])
        end = date.fromisoformat(period["end"])
        for point in temperatures_by_zone.get(period["zone_id"], ()):
            day = date.fromisoformat(point["date"])
            if start <= day <= end:
                days.setdefault(
                    (day, period["zone_id"]), point["average_temperature_c"]
                )
    if not days:
        return None
    return round(sum(days.values()) / len(days), 1)
