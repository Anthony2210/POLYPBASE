"""Read earlier ownership slices without using local detail or audit serializers."""

from bisect import bisect_left, bisect_right
from collections import defaultdict
from dataclasses import dataclass
from datetime import UTC, date, datetime, time, timedelta

from django.db.models import Exists, OuterRef
from django.utils import timezone

from apps.measurements.models import (
    BiologicalMeasurement,
    DailyTemperature,
    HistoricalTemperatureEvidence,
    HistoricalTemperatureReading,
)
from apps.measurements.temperature_series import iso_week_bounds, temperature_decimal
from apps.organizations.calendar import institution_localdate

from .box_ownership import ownership_chain_problems
from .models import BoxLocation, BoxMovement, BoxOwnershipEpisode
from .temperature_history import exclude_foreign_historical_readings
from .transferred_boxes import is_transferred

RECORD_FIELDS = (
    "measured_on",
    "week_start",
    "temporal_precision",
    "polyp_count",
    "ephyrae_count",
    "strobila_count",
    "polyp_count_estimated",
    "ephyrae_count_estimated",
    "salinity_psu",
    "culture_status",
    "needs_attention",
)


def _verified_episodes(box):
    if box.global_identity_id is None:
        return []
    other_chain = BoxOwnershipEpisode.objects.filter(
        local_box_id=OuterRef("local_box_id")
    ).exclude(identity_id=OuterRef("identity_id"))
    episodes = list(
        BoxOwnershipEpisode.objects.filter(
            identity__box_identity_id=box.global_identity_id
        )
        .annotate(representation_in_other_chain=Exists(other_chain))
        .select_related("local_box", "organization", "arrival_proposal")
        .only(
            "identity_id",
            "sequence",
            "started_at",
            "ended_at",
            "arrival_transfer_id",
            "arrival_item_id",
            "local_box__organization_id",
            "local_box__global_identity_id",
            "local_box__merged_into_id",
            "local_box__status",
            "organization__name",
            "organization__time_zone",
            "arrival_proposal__state",
            "arrival_proposal__identity_id",
            "arrival_proposal__source_episode_id",
            "arrival_proposal__source_box_id",
            "arrival_proposal__source_organization_id",
            "arrival_proposal__destination_organization_id",
            "arrival_proposal__source_ownership_sequence",
            "arrival_proposal__handed_over_on",
        )
        .order_by("sequence")
    )
    if len(episodes) < 2 or ownership_chain_problems(box.global_identity_id, episodes):
        return []
    current = episodes[-1]
    if (
        current.local_box_id != box.pk
        or current.organization_id != box.organization_id
        or is_transferred(current.local_box)
        or current.started_at > timezone.now()
        or any(
            e.local_box.merged_into_id or e.representation_in_other_chain
            for e in episodes
        )
    ):
        return []
    for previous, following in zip(episodes, episodes[1:]):
        if not _verified_handoff(previous, following):
            return []
    return episodes


def _verified_handoff(previous, following):
    proposal = following.arrival_proposal
    if proposal is None:
        return (
            following.arrival_transfer_id is not None
            and following.arrival_item_id is not None
        )
    # PR 7 adds the received workflow and state to the model. The linkage by
    # itself is not proof: the ownership foundation accepts pre-reception proposals.
    return (
        proposal.state == "received"
        and proposal.identity_id == following.identity_id
        and proposal.source_episode_id == previous.pk
        and proposal.source_box_id == previous.local_box_id
        and proposal.source_organization_id == previous.organization_id
        and proposal.source_ownership_sequence == previous.sequence
        and proposal.destination_organization_id == following.organization_id
        and proposal.handed_over_on is not None
    )


@dataclass(frozen=True)
class _Window:
    episode: BoxOwnershipEpisode
    handed_over_on: date | None = None

    @property
    def start(self):
        return self.episode.started_at

    @property
    def end(self):
        end = self.episode.ended_at
        if self.handed_over_on is not None:
            closed = datetime.combine(
                self.handed_over_on + timedelta(days=1),
                time.min,
                tzinfo=timezone.get_default_timezone(),
            )
            return min(end, closed)
        return end

    def includes_instant(self, at):
        return (self.start is None or self.start <= at) and (
            self.end is None or at < self.end
        )

    def includes_days(self, first, last):
        # Date-only records already use the source's working calendar. Never
        # infer a timestamp or resolve an ambiguous date to one of two tenures.
        organization = self.episode.organization
        start, end = self.start, self.end
        return (
            (start is None or end is None or start < end)
            and (start is None or institution_localdate(organization, start) <= first)
            and (
                end is None
                or last
                <= institution_localdate(organization, end - timedelta(microseconds=1))
            )
            and (self.handed_over_on is None or last <= self.handed_over_on)
        )

    def payload(self, active_organization_id):
        episode = self.episode
        return {
            "sequence": episode.sequence,
            "institution_name": episode.organization.name,
            "is_local": episode.organization_id == active_organization_id,
            "starts_at": self.start,
            "ends_at": episode.ended_at,
            "handed_over_on": self.handed_over_on,
            "disclosure": {
                key: "not_shared"
                for key in (
                    "box_notes",
                    "record_notes",
                    "movement_notes",
                    "location_notes",
                    "observations",
                    "authors",
                )
            },
            "records": [],
            "movements": [],
            "locations": [],
            "daily_temperatures": [],
            "historical_temperatures": [],
        }


def _location(window, name, organization_id):
    if organization_id != window.episode.organization_id:
        return None
    return {"name": name, "institution_name": window.episode.organization.name}


def _date_slice(windows, payloads, first, last):
    eligible = [window for window in windows if window.includes_days(first, last)]
    if len(eligible) != 1:
        return None
    return payloads.get(eligible[0].episode.sequence)


def _records(box_windows, payloads, box_ids):
    rows = (
        BiologicalMeasurement.objects.canonical()
        .filter(box_id__in=box_ids)
        .order_by("measured_on", "pk")
        .values("box_id", *RECORD_FIELDS)
    )
    for row in rows:
        day = row["measured_on"]
        payload = _date_slice(box_windows[row["box_id"]], payloads, day, day)
        if payload is not None:
            record = {field: row[field] for field in RECORD_FIELDS}
            if record["salinity_psu"] is not None:
                record["salinity_psu"] = str(record["salinity_psu"])
            payload["records"].append(record)


def _movements(box_windows, payloads, box_ids):
    rows = (
        BoxMovement.objects.filter(box_id__in=box_ids)
        .order_by("moved_at", "pk")
        .values_list(
            "box_id",
            "moved_at",
            "kind",
            "from_thermal_zone__name",
            "from_thermal_zone__organization_id",
            "to_thermal_zone__name",
            "to_thermal_zone__organization_id",
        )
    )
    for box_id, moved_at, kind, from_name, from_org, to_name, to_org in rows:
        for window in box_windows[box_id]:
            if window.includes_instant(moved_at):
                payload = payloads.get(window.episode.sequence)
                if payload is not None:
                    payload["movements"].append(
                        {
                            "moved_at": moved_at,
                            "kind": kind,
                            "from_location": _location(window, from_name, from_org),
                            "to_location": _location(window, to_name, to_org),
                        }
                    )
                break


def _historical_temperatures(box_windows, payloads, box_ids):
    rows = (
        exclude_foreign_historical_readings(
            HistoricalTemperatureReading.objects.filter(
                biological_measurement__box_id__in=box_ids,
                biological_measurement__duplicate_of__isnull=True,
                association_status=HistoricalTemperatureReading.AssociationStatus.CONFIRMED,
            ).filter(
                Exists(
                    HistoricalTemperatureEvidence.objects.filter(
                        reading_id=OuterRef("pk")
                    )
                )
            )
        )
        .order_by("iso_year", "iso_week", "pk")
        .values_list(
            "biological_measurement__box_id",
            "biological_measurement__measured_on",
            "iso_year",
            "iso_week",
            "temperature_c",
        )
    )
    for box_id, measured_on, year, week, value in rows:
        try:
            first, last = iso_week_bounds(year, week)
            temperature_decimal(value)
        except ValueError:
            continue
        payload = _date_slice(box_windows[box_id], payloads, first, last)
        if first <= measured_on <= last and payload is not None:
            payload["historical_temperatures"].append(
                {
                    "iso_year": year,
                    "iso_week": week,
                    "temperature_c": value.strip(),
                }
            )


def _locations(box_windows, payloads, box_ids):
    by_box = defaultdict(list)
    for box_id, *stay in (
        BoxLocation.objects.filter(box_id__in=box_ids)
        .order_by("starts_at", "pk")
        .values_list(
            "box_id",
            "starts_at",
            "ends_at",
            "end_date_unknown",
            "thermal_zone_id",
            "thermal_zone__name",
            "thermal_zone__organization_id",
        )
    ):
        by_box[box_id].append(stay)

    for box_id, stays in by_box.items():
        for index, (start, end, unknown, zone_id, name, organization_id) in enumerate(
            stays
        ):
            # Never extend a stay from a former tenure into a later tenure of the same row.
            for window in box_windows[box_id]:
                if window.episode.sequence in payloads and window.includes_instant(
                    start
                ):
                    break
            else:
                continue
            location = _location(window, name, organization_id)
            if location is None:
                continue
            cap = window.end
            if index + 1 < len(stays):
                cap = min(cap, stays[index + 1][0])
            end = min(end, cap) if end is not None else cap
            if end <= start:
                continue
            sequence = window.episode.sequence
            payloads[sequence]["locations"].append(
                {
                    "location": location,
                    "starts_at": start,
                    "ends_at": None if unknown else end,
                    "end_date_unknown": unknown,
                }
            )
            first = start.astimezone(UTC).date()
            last = (window.end - timedelta(microseconds=1)).astimezone(UTC).date()
            # Existing daily history uses inclusive UTC days, with unknown ends
            # proving only the start day. The ownership end itself is exclusive.
            yield (
                sequence,
                zone_id,
                location,
                first,
                first if unknown else min(last, end.astimezone(UTC).date()),
            )


def _daily_temperatures(periods, payloads):
    if not periods:
        return
    series = defaultdict(list)
    rows = (
        DailyTemperature.objects.filter(
            thermal_zone_id__in={period[1] for period in periods},
            date__range=(
                min(period[3] for period in periods),
                max(period[4] for period in periods),
            ),
        )
        .order_by("date")
        .values_list(
            "thermal_zone_id",
            "date",
            "average_temperature_c",
            "min_temperature_c",
            "max_temperature_c",
        )
    )
    for zone_id, *point in rows:
        series[zone_id].append(point)
    attributed = {}
    ambiguous = set()
    for sequence, zone_id, location, first, last in periods:
        points = series[zone_id]
        lower = bisect_left(points, first, key=lambda point: point[0])
        upper = bisect_right(points, last, key=lambda point: point[0])
        for day, average, minimum, maximum in points[lower:upper]:
            key = zone_id, day
            if key in attributed:
                if attributed[key][0] != sequence:
                    ambiguous.add(key)
                continue
            attributed[key] = (sequence, location, average, minimum, maximum)
    # A revisit within a slice must not duplicate a daily aggregate. A zone-day
    # shared by two slices of the same row cannot be assigned to either one.
    for key, (sequence, location, average, minimum, maximum) in attributed.items():
        if key not in ambiguous:
            payloads[sequence]["daily_temperatures"].append(
                {
                    "date": key[1],
                    "location": location,
                    "average_temperature_c": float(average),
                    "min_temperature_c": None if minimum is None else float(minimum),
                    "max_temperature_c": None if maximum is None else float(maximum),
                }
            )
    for payload in payloads.values():
        payload["daily_temperatures"].sort(
            key=lambda row: (row["date"], row["location"]["name"])
        )


def donated_box_history(*, box):
    """Project earlier slices, given a Box looked up in the caller's authorized active institution.

    Call within a read snapshot to keep ownership and evidence consistent across queries.
    Does not write or grant any access outside this projection.
    """
    episodes = _verified_episodes(box)
    if not episodes:
        return []
    windows = [
        _Window(
            previous,
            following.arrival_proposal.handed_over_on
            if following.arrival_proposal
            else None,
        )
        for previous, following in zip(episodes, episodes[1:])
    ]
    box_ids = {window.episode.local_box_id for window in windows}
    payloads = {
        window.episode.sequence: window.payload(box.organization_id)
        for window in windows
    }
    box_windows = defaultdict(list)
    # The current episode participates in ambiguity checks when it reuses a row.
    for window in (*windows, _Window(episodes[-1])):
        box_windows[window.episode.local_box_id].append(window)
    _records(box_windows, payloads, box_ids)
    _movements(box_windows, payloads, box_ids)
    _historical_temperatures(box_windows, payloads, box_ids)
    _daily_temperatures(list(_locations(box_windows, payloads, box_ids)), payloads)
    return list(payloads.values())
