"""Read-only projection of historical location changes for one institution.

Aquarium de Paris confirmed that, before 2026-10-05, the temperature of its
historical tracking identifies the location environment of a Box. A change
between successive reliable observations therefore establishes a location
change. The rule is institution-specific and never applies to live data.

An observation pair bounds the change in time: no occurrence instant is derived.
Nothing here writes: movements, periods, receipts and audits stay untouched.
"""

from collections import defaultdict
from datetime import date, datetime, time, timedelta

from django.db import connections
from django.db.models import Count, Exists, OuterRef, Q

from apps.measurements.historical_temperature_identity import temperature_source_matches
from apps.measurements.historical_temperature_source import SOURCES, canonical_box
from apps.measurements.models import (
    BiologicalMeasurement,
    HistoricalTemperatureEvidence,
    HistoricalTemperatureReading,
)
from apps.measurements.temperature_series import temperature_decimal

from .historical_movements import fingerprint
from .models import (
    MOVEMENT_WEEK_TIME_ZONE,
    Box,
    BoxLocation,
    BoxMovement,
    HistoricalBoxMovement,
    ThermalZone,
)
from .temperature_history import (
    historical_reading_has_foreign_stay,
    page_historical_reading_has_foreign_stay,
)

RULE_ORGANIZATION_ID = 1
HISTORICAL_CUTOFF = date(2026, 10, 5)
POLICY = "aquarium_paris_weekly_environment_change_v1"
PROVENANCE = "historical_tracking_environment_observations"

ESTABLISHED = "established"
ENVIRONMENT_ONLY = "environment_only"
ALREADY_REPRESENTED = "already_represented"
REVIEW = "review"

_READING_FIELDS = (
    "id",
    "biological_measurement_id",
    "association_status",
    "iso_year",
    "iso_week",
    "temperature_c",
    "biological_measurement__box_id",
    "biological_measurement__week_start",
    "biological_measurement__measured_on",
    "biological_measurement__duplicate_of_id",
    "biological_measurement__environment_source_box_id",
)

_EVIDENCE_FIELDS = (
    "source_file",
    "source_sha256",
    "sheet",
    "temperature_cell",
    "temperature_merged_range",
    "source_value",
    "source_box",
    "polyp_cell",
    "polyp_value",
    "ephyrae_cell",
    "ephyrae_value",
    "week_cell",
    "week_value",
    "source_iso_year",
    "source_iso_week",
)


def rule_applies(organization_id):
    return organization_id == RULE_ORGANIZATION_ID


def _week_monday(year, week):
    try:
        return date.fromisocalendar(year, week, 1)
    except (TypeError, ValueError):
        return None


def _temperature(value):
    try:
        return temperature_decimal(value)
    except ValueError:
        return None


def _monday_instant(day):
    return datetime.combine(day, time.min, tzinfo=MOVEMENT_WEEK_TIME_ZONE)


def _observation_blockers(
    reading, evidences, global_code, *, approved_evidence_ids=frozenset()
):
    blockers = set()
    if (
        reading["association_status"]
        != HistoricalTemperatureReading.AssociationStatus.CONFIRMED
    ):
        blockers.add("observation_association_not_confirmed")
    if reading["biological_measurement__duplicate_of_id"] is not None:
        blockers.add("observation_measurement_not_canonical")
    if reading["biological_measurement__environment_source_box_id"] not in (
        None,
        reading["biological_measurement__box_id"],
    ):
        blockers.add("observation_environment_from_other_box")
    monday = _week_monday(reading["iso_year"], reading["iso_week"])
    measured_on = reading["biological_measurement__measured_on"]
    if (
        monday is None
        or reading["biological_measurement__week_start"] != monday
        or measured_on - timedelta(days=measured_on.weekday()) != monday
    ):
        blockers.add("observation_week_inconsistent")
    temperature = _temperature(reading["temperature_c"])
    if temperature is None:
        blockers.add("observation_temperature_invalid")
    if not evidences:
        blockers.add("source_box_identity_unavailable")
    for evidence in evidences:
        known = SOURCES.get(evidence["source_file"])
        if known is None or known[1] != evidence["source_sha256"]:
            blockers.add("source_not_validated")
        source_code = canonical_box(evidence["source_box"])
        if (
            source_code is None
            or not temperature_source_matches(source_code, global_code)
        ) and evidence.get("id") not in approved_evidence_ids:
            blockers.add("source_box_identity_mismatch")
        if temperature is None or _temperature(evidence["source_value"]) != temperature:
            blockers.add("observation_source_value_conflict")
        if (evidence["source_iso_year"], evidence["source_iso_week"]) != (
            reading["iso_year"],
            reading["iso_week"],
        ):
            blockers.add("observation_week_inconsistent")
    return blockers


def _before_cutoff(reading):
    monday = _week_monday(reading["iso_year"], reading["iso_week"])
    return (
        monday is not None
        and monday < HISTORICAL_CUTOFF
        and reading["biological_measurement__week_start"] < HISTORICAL_CUTOFF
        and reading["biological_measurement__measured_on"] < HISTORICAL_CUTOFF
    )


def _observations(
    readings, evidences_by_reading, global_code, *, approved_evidence_ids=frozenset()
):
    observations = []
    for reading in readings:
        evidences = evidences_by_reading.get(reading["id"], [])
        observations.append(
            {
                "reading": reading,
                "evidences": evidences,
                "temperature": _temperature(reading["temperature_c"]),
                "monday": _week_monday(reading["iso_year"], reading["iso_week"]),
                "blockers": _observation_blockers(
                    reading,
                    evidences,
                    global_code,
                    approved_evidence_ids=approved_evidence_ids,
                ),
            }
        )
    observations.sort(key=lambda item: (item["monday"], item["reading"]["id"]))
    by_week = defaultdict(list)
    for observation in observations:
        by_week[observation["monday"]].append(observation)
    for same_week in by_week.values():
        if len({item["temperature"] for item in same_week}) > 1:
            for item in same_week:
                item["blockers"].add("observations_conflict_in_week")
    return observations


def _observation_pairs(observations):
    """Yield successive comparable observations whose environment differs."""
    previous, skipped = None, set()
    for observation in observations:
        if observation["reading"].get("has_foreign_stay"):
            # Never pair across the hidden observation, even if its temperature is invalid.
            previous, skipped = None, set()
            continue
        if observation["temperature"] is None:
            skipped |= observation["blockers"]
            continue
        if (
            previous is not None
            and previous["temperature"] != observation["temperature"]
        ):
            yield previous, observation, skipped
        previous, skipped = observation, set()


def _observation_payload(observation):
    reading = observation["reading"]
    return {
        "reading_id": reading["id"],
        "biological_measurement_id": reading["biological_measurement_id"],
        "iso_year": reading["iso_year"],
        "iso_week": reading["iso_week"],
        "week_start": observation["monday"].isoformat(),
        "environment_temperature_c": reading["temperature_c"],
        "association_status": reading["association_status"],
        "sources": [
            {field: evidence[field] for field in _EVIDENCE_FIELDS}
            for evidence in observation["evidences"]
        ],
    }


def _zones_by_temperature(organization_id, zones=None, *, period_overrides=None):
    """Map setpoints to zones with pre-cutoff location periods in this institution."""
    cutoff = _monday_instant(HISTORICAL_CUTOFF)
    historical_periods = BoxLocation.objects.filter(
        box__organization_id=organization_id, starts_at__lt=cutoff
    )
    restored_zone_ids = set()
    if period_overrides:
        historical_periods = historical_periods.exclude(pk__in=period_overrides)
        restored_zone_ids = {
            zone_id
            for zone_id, starts_at in period_overrides.values()
            if starts_at < cutoff
        }
    if zones is None:
        zones = list(
            ThermalZone.objects.filter(
                organization_id=organization_id, target_temperature_c__isnull=False
            )
            .annotate(
                has_historical_period=Exists(
                    historical_periods.filter(thermal_zone_id=OuterRef("pk"))
                )
            )
            .order_by("pk")
            .values("id", "name", "target_temperature_c", "has_historical_period")
        )
        historical_zone_ids = None
    else:
        historical_zone_ids = set(
            historical_periods.filter(thermal_zone__organization_id=organization_id)
            .values("thermal_zone_id")
            .annotate(period_count=Count("pk"))
            .values_list("thermal_zone_id", flat=True)
        )
    zones_by_temperature = defaultdict(list)
    for zone in zones:
        temperature = zone["target_temperature_c"]
        if temperature is None:
            continue
        zones_by_temperature[temperature].append(
            {
                "id": zone["id"],
                "name": zone.get("name"),
                "historical": zone["id"] in restored_zone_ids
                or (
                    zone["has_historical_period"]
                    if historical_zone_ids is None
                    else zone["id"] in historical_zone_ids
                ),
            }
        )
    return zones_by_temperature


def _zone_for(temperature, zones_by_temperature):
    """Resolve only the unique institutional zone with a pre-cutoff period."""
    matches = zones_by_temperature.get(temperature, [])
    historical_matches = [zone for zone in matches if zone["historical"]]
    if len(historical_matches) == 1:
        zone = historical_matches[0]
        return {key: zone[key] for key in ("id", "name")}, None
    return (
        None,
        "location_mapping_ambiguous" if matches else "location_mapping_unavailable",
    )


def _classify(
    *, origin_zone, destination_zone, start, end, movements, receipts, periods
):
    """Return (blockers, representation) for one transition between two known zones."""
    inside = [movement for movement in movements if start <= movement["moved_at"] < end]
    origin_day, last_day = start.date(), end.date() - timedelta(days=1)
    nearby = [
        receipt
        for receipt in receipts
        if (monday := _week_monday(receipt["iso_year"], receipt["iso_week"])) is None
        or origin_day <= monday <= last_day
    ]
    pair = (origin_zone["id"], destination_zone["id"])
    moves = [
        row
        for row in inside
        if (row["from_thermal_zone_id"], row["to_thermal_zone_id"]) == pair
    ]
    accepted = [
        row
        for row in nearby
        if (row["from_thermal_zone_id"], row["to_thermal_zone_id"]) == pair
    ]
    if len(moves) + len(accepted) > 1:
        return ["multiple_recorded_candidates"], None
    if len(inside) != len(moves) or len(nearby) != len(accepted):
        return ["conflicting_recorded_movement"], None
    if moves:
        return [], {
            "kind": "box_movement",
            "event_id": f"movement:{moves[0]['id']}",
            "movement_id": moves[0]["id"],
        }
    if accepted:
        return [], {
            "kind": "historical_box_movement",
            "event_id": f"historical:{accepted[0]['id']}",
            "historical_movement_id": accepted[0]["id"],
        }
    touching = [
        row
        for row in periods
        if row["starts_at"] < end and (row["ends_at"] is None or row["ends_at"] > start)
    ]
    if not touching:
        return [], None
    links = [
        (left, right)
        for left in touching
        for right in touching
        if left["thermal_zone_id"] == pair[0]
        and right["thermal_zone_id"] == pair[1]
        and not left["end_date_unknown"]
        and left["ends_at"] == right["starts_at"]
        and start <= right["starts_at"] < end
    ]
    if len(links) != 1 or len(touching) != 2:
        return ["location_period_conflict"], None
    return [], {
        "kind": "location_periods",
        "origin_location_id": links[0][0]["id"],
        "destination_location_id": links[0][1]["id"],
    }


def _transition(
    *,
    box,
    origin,
    destination,
    skipped,
    zones_by_temperature,
    movements,
    receipts,
    periods,
):
    start = _monday_instant(origin["monday"])
    end = _monday_instant(destination["monday"] + timedelta(days=7))
    origin_zone, origin_gap = _zone_for(origin["temperature"], zones_by_temperature)
    destination_zone, destination_gap = _zone_for(
        destination["temperature"], zones_by_temperature
    )
    blockers = set(origin["blockers"]) | set(destination["blockers"]) | skipped
    mapping_gaps = {gap for gap in (origin_gap, destination_gap) if gap}
    representation = None
    if not mapping_gaps:
        found, representation = _classify(
            origin_zone=origin_zone,
            destination_zone=destination_zone,
            start=start,
            end=end,
            movements=movements,
            receipts=receipts,
            periods=periods,
        )
        blockers.update(found)
    else:
        # Without proven locations a nearby record cannot be compared with this change.
        unsettled = any(start <= row["moved_at"] < end for row in movements) or any(
            row["starts_at"] < end
            and (row["ends_at"] is None or row["ends_at"] > start)
            for row in periods
        )
        if unsettled:
            blockers.add("recorded_location_data_not_comparable")
    if blockers:
        status = REVIEW
    elif mapping_gaps:
        status = ENVIRONMENT_ONLY
    else:
        status = (
            ALREADY_REPRESENTED
            if representation and representation["kind"] != "location_periods"
            else ESTABLISHED
        )
    blockers |= mapping_gaps
    resolved = origin_zone is not None and destination_zone is not None
    return {
        "id": "historical-transition:"
        + fingerprint(
            [POLICY, box["id"], origin["reading"]["id"], destination["reading"]["id"]]
        )[:32],
        "policy": POLICY,
        "provenance": PROVENANCE,
        "status": status,
        "box_id": box["id"],
        "box_code": box["global_code"],
        "box_status": box["status"],
        "source_box_labels": sorted(
            {
                row["source_box"]
                for row in origin["evidences"] + destination["evidences"]
            }
        ),
        "from_environment_c": origin["reading"]["temperature_c"],
        "to_environment_c": destination["reading"]["temperature_c"],
        "from_thermal_zone": origin_zone if resolved else None,
        "to_thermal_zone": destination_zone if resolved else None,
        "origin_observation": _observation_payload(origin),
        "destination_observation": _observation_payload(destination),
        "interval": {
            "starts_on": origin["monday"].isoformat(),
            "ends_before": (destination["monday"] + timedelta(days=7)).isoformat(),
            "observation_week_gap": (destination["monday"] - origin["monday"]).days
            // 7,
        },
        "physical_occurrence_known": False,
        "representation": representation,
        "blockers": sorted(blockers),
        # Stored periods are already listed by location; only unrepresented changes add a side.
        "adds_location_history": status == ESTABLISHED and representation is None,
    }


def _approved_starting_evidence_ids(evidence_ids, *, using):
    """Check persisted correction proof, never infer an alias from a source label."""
    if not evidence_ids:
        return set()
    database = connections[using]
    if database.vendor != "postgresql":
        return set()
    with database.cursor() as cursor:
        cursor.execute(
            "SELECT evidence_id FROM unnest(%s::bigint[]) AS scoped(evidence_id) "
            "WHERE public.box_1902_evidence_valid_v2(evidence_id)",
            [sorted(evidence_ids)],
        )
        return {row[0] for row in cursor.fetchall()} & set(evidence_ids)


def _starting_observation(
    readings, evidences_by_reading, global_code, *, approved_evidence_ids=frozenset()
):
    """Resolve the earliest admissible group without imposing an intra-week order."""
    eligible = [
        reading
        for reading in readings
        if _before_cutoff(reading)
        and not _observation_blockers(
            reading,
            evidences_by_reading.get(reading["id"], []),
            global_code,
            approved_evidence_ids=approved_evidence_ids,
        )
    ]
    if not eligible:
        return None
    first_week = min(
        _week_monday(reading["iso_year"], reading["iso_week"]) for reading in eligible
    )
    group = [
        reading
        for reading in eligible
        if _week_monday(reading["iso_year"], reading["iso_week"]) == first_week
    ]
    week_only = [
        reading
        for reading in group
        if reading["biological_measurement__temporal_precision"]
        != BiologicalMeasurement.TemporalPrecision.EXACT_DATE
    ]
    if not week_only:
        first_day = min(
            reading["biological_measurement__measured_on"] for reading in group
        )
        group = [
            reading
            for reading in group
            if reading["biological_measurement__measured_on"] == first_day
        ]
    # Do not let a hidden observation promote another member or a later group.
    if any(reading.get("has_foreign_stay") for reading in group):
        return None
    # Only individually admissible observations can contradict or order this group.
    observations = _observations(
        group,
        evidences_by_reading,
        global_code,
        approved_evidence_ids=approved_evidence_ids,
    )
    if any(observation["blockers"] for observation in observations):
        return None
    # An overlapping week-only observation prevents certifying the first exact day.
    return week_only[0] if week_only else group[0]


def _follows_earlier_location(box, periods, anchor_end):
    """True when a later stay of the box began before the anchor ends.

    The anchor is then not the start of the box's location history (for
    example the first record after a reactivation), so it is not shown as the
    starting location. Stored periods are only read.
    """
    starts = sorted(period.starts_at for period in periods if period.box_id == box.pk)
    return any(starts[0] < start < anchor_end for start in starts[1:])


def _week_initial_movement_id(box, zone, week_start, week_end):
    """Pair a week-only start with the one stored initial location of that week."""
    candidates = list(
        BoxMovement.objects.filter(
            box_id=box.pk,
            box__organization_id=box.organization_id,
            kind=BoxMovement.Kind.INITIAL_LOCATION,
            from_thermal_zone__isnull=True,
            to_thermal_zone_id=zone["id"],
            moved_at__gte=week_start,
            moved_at__lt=week_end,
        ).values_list("pk", flat=True)[:2]
    )
    return candidates[0] if len(candidates) == 1 else None


def project_starting_location(*, box, periods, zones):
    """Anchor the earliest eligible historical environment, else a proven exact day."""
    if box.merged_into_id is not None:
        return None
    biology = BiologicalMeasurement.objects.canonical().filter(
        box_id=box.pk,
        box__organization_id=box.organization_id,
    )
    first, zone = None, None
    if rule_applies(box.organization_id):
        cutoff_year, cutoff_week, _day = HISTORICAL_CUTOFF.isocalendar()
        readings = list(
            HistoricalTemperatureReading.objects.using(biology.db)
            .filter(
                biological_measurement__in=biology,
            )
            .filter(
                Q(biological_measurement__measured_on__lt=HISTORICAL_CUTOFF)
                | Q(biological_measurement__week_start__lt=HISTORICAL_CUTOFF)
                | Q(iso_year__lt=cutoff_year)
                | Q(iso_year=cutoff_year, iso_week__lt=cutoff_week),
            )
            .annotate(
                has_foreign_stay=historical_reading_has_foreign_stay(),
            )
            .order_by("iso_year", "iso_week", "pk")
            .values(
                *_READING_FIELDS,
                "biological_measurement__temporal_precision",
                "has_foreign_stay",
            )
        )
        evidences_by_reading = defaultdict(list)
        mismatched_evidence_ids = set()
        evidences = HistoricalTemperatureEvidence.objects.using(biology.db).filter(
            reading_id__in=[reading["id"] for reading in readings],
        )
        for evidence in evidences.values("id", "reading_id", *_EVIDENCE_FIELDS):
            evidences_by_reading[evidence["reading_id"]].append(evidence)
            if not temperature_source_matches(
                canonical_box(evidence["source_box"]), box.global_code
            ):
                mismatched_evidence_ids.add(evidence["id"])
        approved_evidence_ids = _approved_starting_evidence_ids(
            mismatched_evidence_ids, using=evidences.db
        )
        reading = _starting_observation(
            readings,
            evidences_by_reading,
            box.global_code,
            approved_evidence_ids=approved_evidence_ids,
        )
        if reading is not None:
            zones_by_temperature = _zones_by_temperature(box.organization_id)
            zone, _gap = _zone_for(
                _temperature(reading["temperature_c"]), zones_by_temperature
            )
            # Mapping failure is not permission to choose a later observation or period.
            if zone is None:
                return None
            if (
                reading["biological_measurement__temporal_precision"]
                == BiologicalMeasurement.TemporalPrecision.LEGACY_UNVERIFIED
            ):
                monday = _week_monday(reading["iso_year"], reading["iso_week"])
                week_start = _monday_instant(monday)
                week_end = _monday_instant(monday + timedelta(days=7))
                if _follows_earlier_location(box, periods, week_end):
                    return None
                return {
                    "observed_on": None,
                    "temporal_precision": "iso_week",
                    "iso_year": reading["iso_year"],
                    "iso_week": reading["iso_week"],
                    "thermal_zone": zone,
                    "represented_movement_id": _week_initial_movement_id(
                        box, zone, week_start, week_end
                    ),
                }
            first = biology.get(pk=reading["biological_measurement_id"])
        elif readings:
            # Unreliable historical proof cannot become a guessed period destination.
            return None
    if first is None:
        first = biology.order_by("measured_on", "pk").first()
    if (
        first is None
        or first.environment_source_box_id not in (None, box.pk)
        or first.temporal_precision
        != BiologicalMeasurement.TemporalPrecision.EXACT_DATE
    ):
        return None
    start = _monday_instant(first.measured_on)
    end = _monday_instant(first.measured_on + timedelta(days=1))
    if _follows_earlier_location(box, periods, end):
        return None
    # Partial, overlapping and unknown-ended periods cannot locate a whole day.
    touching = [
        period
        for period in periods
        if period.box_id == box.pk
        and period.starts_at < end
        and (
            period.end_date_unknown or period.ends_at is None or period.ends_at > start
        )
    ]
    represented_movement_id = None
    if len(touching) == 1:
        period = touching[0]
        if (
            not period.end_date_unknown
            and period.starts_at <= start
            and (period.ends_at is None or period.ends_at >= end)
        ):
            period_zone = zones.get(period.thermal_zone_id)
            # Historical setpoints take precedence; only an agreeing whole day can pair.
            zone = zone or period_zone
            if period_zone is not None and period_zone["id"] == zone["id"]:
                candidates = list(
                    BoxMovement.objects.filter(
                        box_id=box.pk,
                        box__organization_id=box.organization_id,
                        kind=BoxMovement.Kind.INITIAL_LOCATION,
                        from_thermal_zone__isnull=True,
                        to_thermal_zone_id=period.thermal_zone_id,
                        destination_location_id=period.pk,
                        moved_at=period.starts_at,
                    ).values_list("pk", flat=True)[:2]
                )
                if len(candidates) == 1:
                    represented_movement_id = candidates[0]
    return (
        {
            "observed_on": first.measured_on.isoformat(),
            "thermal_zone": zone,
            "represented_movement_id": represented_movement_id,
        }
        if zone
        else None
    )


def project_historical_transitions(
    *, organization_id, box_ids=None, zones_by_temperature=None
):
    """Return every observed change for the institution, or nothing outside its rule."""
    if not rule_applies(organization_id):
        return []
    scope = {"box__organization_id": organization_id, "box__merged_into__isnull": True}
    boxes = Box.objects.filter(
        organization_id=organization_id, merged_into__isnull=True
    )
    if box_ids is not None:
        boxes = boxes.filter(pk__in=box_ids)
        scope["box_id__in"] = list(box_ids)
    measurement_scope = {
        f"biological_measurement__{key}": value for key, value in scope.items()
    }
    # Push the biological date cutoffs down for both readings and their evidence.
    # The source ISO week still needs the exact Python validity/cutoff check.
    measurement_scope.update(
        biological_measurement__week_start__lt=HISTORICAL_CUTOFF,
        biological_measurement__measured_on__lt=HISTORICAL_CUTOFF,
    )
    readings_by_box = defaultdict(list)
    readings = (
        HistoricalTemperatureReading.objects.filter(**measurement_scope)
        .annotate(
            has_foreign_stay=page_historical_reading_has_foreign_stay(
                [organization_id]
            ),
        )
        .values(*_READING_FIELDS, "has_foreign_stay")
    )
    for reading in readings:
        if _before_cutoff(reading):
            readings_by_box[reading["biological_measurement__box_id"]].append(reading)
    if not readings_by_box:
        return []
    evidences_by_reading = defaultdict(list)
    for evidence in (
        HistoricalTemperatureEvidence.objects.filter(
            **{f"reading__{key}": value for key, value in measurement_scope.items()},
        )
        .order_by("pk")
        .values("reading_id", *_EVIDENCE_FIELDS)
    ):
        evidences_by_reading[evidence["reading_id"]].append(evidence)
    if zones_by_temperature is None:
        zones_by_temperature = _zones_by_temperature(organization_id)
    grouped = {name: defaultdict(list) for name in ("movements", "receipts", "periods")}
    for row in BoxMovement.objects.filter(**scope).values(
        "id", "box_id", "from_thermal_zone_id", "to_thermal_zone_id", "moved_at"
    ):
        grouped["movements"][row["box_id"]].append(row)
    for row in HistoricalBoxMovement.objects.filter(**scope).values(
        "id",
        "box_id",
        "from_thermal_zone_id",
        "to_thermal_zone_id",
        "iso_year",
        "iso_week",
    ):
        grouped["receipts"][row["box_id"]].append(row)
    for row in BoxLocation.objects.filter(**scope).values(
        "id", "box_id", "thermal_zone_id", "starts_at", "ends_at", "end_date_unknown"
    ):
        grouped["periods"][row["box_id"]].append(row)
    transitions = []
    for box in boxes.order_by("pk").values("id", "global_code", "status"):
        observations = _observations(
            readings_by_box.get(box["id"], []), evidences_by_reading, box["global_code"]
        )
        for origin, destination, skipped in _observation_pairs(observations):
            transitions.append(
                _transition(
                    box=box,
                    origin=origin,
                    destination=destination,
                    skipped=skipped,
                    zones_by_temperature=zones_by_temperature,
                    movements=grouped["movements"][box["id"]],
                    receipts=grouped["receipts"][box["id"]],
                    periods=grouped["periods"][box["id"]],
                )
            )
    return transitions


def _zone_candidate_box_ids(zone, zones_by_temperature=None):
    """Return Boxes whose sequence can hold a change into or out of this setpoint.

    A side of this zone needs a pre-cutoff observation equal to the setpoint and
    another one that differs. Every association status is kept: eligibility stays
    with the full projection. Stored temperatures are exact text, so equivalent
    lexemes ("15", "15.0", "1.5e1") are resolved from the distinct stored values.
    """
    target = zone.target_temperature_c
    if target is None:
        return []
    if zones_by_temperature is None:
        zones_by_temperature = _zones_by_temperature(zone.organization_id)
    mapped, _gap = _zone_for(target, zones_by_temperature)
    if mapped is None or mapped["id"] != zone.pk:
        return []
    # These predicates are implied by _before_cutoff; the projection rechecks them.
    readings = HistoricalTemperatureReading.objects.filter(
        biological_measurement__box__organization_id=zone.organization_id,
        biological_measurement__box__merged_into__isnull=True,
        biological_measurement__week_start__lt=HISTORICAL_CUTOFF,
        biological_measurement__measured_on__lt=HISTORICAL_CUTOFF,
    ).order_by()
    equivalent = [
        value
        for value in readings.values_list("temperature_c", flat=True).distinct()
        if _temperature(value) == target
    ]
    if not equivalent:
        return []
    own = Q(temperature_c__in=equivalent)
    return list(
        readings.values("biological_measurement__box_id")
        .annotate(
            own_count=Count("pk", filter=own),
            other_count=Count("pk", filter=~own),
        )
        .filter(own_count__gt=0, other_count__gt=0)
        .values_list("biological_measurement__box_id", flat=True)
    )


def project_zone_history_rows(*, zone, direction=None):
    """Project each location's side of the changes that add to its history."""
    if not rule_applies(zone.organization_id):
        return []
    zones_by_temperature = _zones_by_temperature(zone.organization_id)
    box_ids = _zone_candidate_box_ids(zone, zones_by_temperature)
    if not box_ids:
        return []
    return zone_sides_from_transitions(
        project_historical_transitions(
            organization_id=zone.organization_id,
            box_ids=box_ids,
            zones_by_temperature=zones_by_temperature,
        ),
        zone,
        direction,
    )


def zone_history_rows(*, zone, direction=None):
    """Return each location's side via the shared reader (stored or projected)."""
    from .reconstructed_movement_reader import read_zone_history_rows

    return read_zone_history_rows(zone=zone, direction=direction)


def zone_sides_from_transitions(transitions, zone, direction=None):
    rows = []
    for transition in transitions:
        if not transition["adds_location_history"]:
            continue
        origin, destination = (
            transition["from_thermal_zone"],
            transition["to_thermal_zone"],
        )
        interval = transition["interval"]
        first_week = date.fromisoformat(interval["starts_on"])
        last_week = date.fromisoformat(interval["ends_before"]) - timedelta(days=7)
        from_iso = first_week.isocalendar()
        to_iso = last_week.isocalendar()
        sides = [("departure", origin, destination), ("arrival", destination, origin)]
        for event_type, own, related in sides:
            if own["id"] != zone.pk or direction not in (None, event_type):
                continue
            rows.append(
                {
                    "id": None,
                    "event_type": event_type,
                    "occurred_at": None,
                    "box_id": transition["box_id"],
                    "box_code": transition["box_code"],
                    "box_status": transition["box_status"],
                    "related_zone_id": related["id"],
                    "related_zone_name": related["name"],
                    "temporal_precision": "observation_interval",
                    "transition_id": transition["id"],
                    "historical_interval": {
                        "from_iso_year": from_iso.year,
                        "from_iso_week": from_iso.week,
                        "to_iso_year": to_iso.year,
                        "to_iso_week": to_iso.week,
                    },
                    "provenance": {
                        "policy": transition["policy"],
                        "source": transition["provenance"],
                        "source_box_labels": transition["source_box_labels"],
                        "origin_observation": transition["origin_observation"],
                        "destination_observation": transition[
                            "destination_observation"
                        ],
                    },
                    "_sort_week": last_week.isoformat(),
                }
            )
    return rows


def merge_zone_history(operational, historical):
    """Order dated rows and interval rows together.

    Both sides of a transition sort on the destination observation week, so they
    keep one deterministic position. It is never displayed as an occurrence date.
    """

    def key(row):
        if row.get("transition_id"):
            return (
                _monday_instant(date.fromisoformat(row["_sort_week"])),
                0,
                row["transition_id"],
            )
        return (row["occurred_at"], row["id"], "")

    return sorted([*operational, *historical], key=key, reverse=True)
