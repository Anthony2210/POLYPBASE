"""Read-only date-based lineage suggestions for boxes without a recorded parent.

This module computes unconfirmed mother-box suggestions strictly inside one
institution and one strain from the ISO weeks of canonical biological records.
It never writes to the database, never uses box numbers or code ordering as
evidence, and never names another institution or its locations.

Edge-case rules:
- Initial counts (``origin="box_creation"`` bonus records) are canonical
  records and participate in first/last record bounds. When a box has both a
  bonus record and a regular record in the same ISO week, the bonus record is
  ordered first and the regular record is ordered last.
- Transferred boxes (``status="transferred"``) keep their local canonical
  records up to the transfer date. An unlinked transferred box is still
  evaluated as a child, and a transferred box whose last record falls in the
  window counts as stopped in this institution.
- Records with ``temporal_precision="legacy_unverified"`` (week-only
  precision) are included on equal footing with ``exact_date`` records because
  all comparisons use the ISO week Monday (``week_start``).
- An ``active`` box whose last record falls in the window has not stopped in
  the laboratory and is classified as continuing rather than stopped.
"""

from collections import defaultdict
from dataclasses import dataclass
from datetime import date

from apps.cultures.models import Box, BoxLineage, BoxLocation
from apps.measurements.models import BiologicalMeasurement
from apps.cultures.zone_visibility import visible_zone

# Named window constants (in ISO weeks relative to the child's first record).
SUGGESTION_WINDOW_WEEKS_BEFORE = 4
SUGGESTION_WINDOW_WEEKS_AFTER = 1

LEVEL_PROBABLE = "probable"
LEVEL_TO_CHECK = "to_check"
LEVEL_NO_CANDIDATE = "no_candidate"
LEVEL_NO_EARLIER_BOX = "no_earlier_box"

VALID_LEVELS = (
    LEVEL_PROBABLE,
    LEVEL_TO_CHECK,
    LEVEL_NO_CANDIDATE,
    LEVEL_NO_EARLIER_BOX,
)

LEVEL_SORT_ORDER = {
    LEVEL_PROBABLE: 0,
    LEVEL_TO_CHECK: 1,
    LEVEL_NO_CANDIDATE: 2,
    LEVEL_NO_EARLIER_BOX: 3,
}

REASON_NO_STOPPED_CANDIDATE = "no_stopped_candidate"
REASON_MULTIPLE_STOPPED_CANDIDATES = "multiple_stopped_candidates"
REASON_CONTINUING_CANDIDATES = "continuing_candidates"
REASON_SHARED_CANDIDATE = "shared_candidate"
REASON_MOTHER_LAST_COUNT_ZERO = "mother_last_count_zero"
REASON_CHILD_FIRST_COUNT_ABOVE_MOTHER = "child_first_count_above_mother"


@dataclass(frozen=True)
class RecordEndpoint:
    measured_on: date
    week_start: date
    temporal_precision: str
    origin: str
    polyp_count: int

    @property
    def iso_year(self) -> int:
        return self.week_start.isocalendar().year

    @property
    def iso_week(self) -> int:
        return self.week_start.isocalendar().week


@dataclass(frozen=True)
class BoxRecordSummary:
    box: Box
    first_record: RecordEndpoint
    last_record: RecordEndpoint


@dataclass(frozen=True)
class CandidateSuggestion:
    summary: BoxRecordSummary
    week_gap: int
    is_continuing: bool


@dataclass(frozen=True)
class ChildLineageSuggestion:
    summary: BoxRecordSummary
    level: str
    reasons: tuple[str, ...]
    candidates: tuple[CandidateSuggestion, ...]


@dataclass(frozen=True)
class LineageSuggestionsResult:
    suggestions: tuple[ChildLineageSuggestion, ...]
    totals: dict[str, int]
    locations_by_box_id: dict[int, dict | None]


def _week_gap(child_first_week: date, candidate_last_week: date) -> int:
    """Return signed ISO-week difference: positive when candidate stopped before child."""
    return (child_first_week - candidate_last_week).days // 7


def _record_sort_key(row):
    """Order canonical records within a box; bonus records precede regular ones in a week."""
    _box_id, week_start, origin, measured_on, created_at, pk, _count, _precision = row
    origin_rank = 0 if origin == BiologicalMeasurement.Origin.BOX_CREATION else 1
    return (week_start, origin_rank, measured_on, created_at, pk)


def _row_to_endpoint(row) -> RecordEndpoint:
    _box_id, week_start, origin, measured_on, _created_at, _pk, count, precision = row
    return RecordEndpoint(
        measured_on=measured_on,
        week_start=week_start,
        temporal_precision=precision,
        origin=origin,
        polyp_count=count,
    )


def _load_record_bounds(box_ids) -> dict[int, tuple[RecordEndpoint, RecordEndpoint]]:
    """Load first and last canonical record per box in a single query."""
    if not box_ids:
        return {}
    rows = (
        BiologicalMeasurement.objects.canonical()
        .filter(box_id__in=box_ids)
        .values_list(
            "box_id",
            "week_start",
            "origin",
            "measured_on",
            "created_at",
            "id",
            "polyp_count",
            "temporal_precision",
        )
    )
    first_rows = {}
    last_rows = {}
    for row in rows:
        box_id = row[0]
        key = _record_sort_key(row)
        prev_first = first_rows.get(box_id)
        if prev_first is None or key < prev_first[0]:
            first_rows[box_id] = (key, row)
        prev_last = last_rows.get(box_id)
        if prev_last is None or key > prev_last[0]:
            last_rows[box_id] = (key, row)

    return {
        box_id: (
            _row_to_endpoint(first_rows[box_id][1]),
            _row_to_endpoint(last_rows[box_id][1]),
        )
        for box_id in first_rows
    }


def _descendants_of(box_id: int, children_by_parent: dict[int, list[int]]) -> set[int]:
    """Return all recorded descendants of box_id in BoxLineage (cycle guard)."""
    descendants = set()
    stack = list(children_by_parent.get(box_id, ()))
    while stack:
        node = stack.pop()
        if node in descendants:
            continue
        descendants.add(node)
        stack.extend(children_by_parent.get(node, ()))
    return descendants


def _evaluate_strain(
    summaries: list[BoxRecordSummary],
    *,
    boxes_with_parent: set[int],
    children_by_parent: dict[int, list[int]],
) -> list[ChildLineageSuggestion]:
    """Compute suggestions for all unlinked children in a single strain."""
    if not summaries:
        return []

    strain_min_first_week = min(s.first_record.week_start for s in summaries)
    results: list[ChildLineageSuggestion] = []

    # First pass: collect raw candidates per child so we know which candidates
    # are shared across multiple children in this strain.
    raw_candidates_by_child: dict[int, list[CandidateSuggestion]] = {}
    candidate_child_ids: dict[int, set[int]] = defaultdict(set)
    evaluated_children: list[BoxRecordSummary] = []

    for child in summaries:
        if child.box.id in boxes_with_parent:
            continue

        if child.first_record.week_start <= strain_min_first_week:
            results.append(
                ChildLineageSuggestion(
                    summary=child,
                    level=LEVEL_NO_EARLIER_BOX,
                    reasons=(),
                    candidates=(),
                )
            )
            continue

        evaluated_children.append(child)
        child_descendants = _descendants_of(child.box.id, children_by_parent)
        child_first_week = child.first_record.week_start
        candidates: list[CandidateSuggestion] = []

        for mother in summaries:
            if mother.box.id == child.box.id:
                continue
            # Never suggest a box that starts in the same week or after the child.
            if mother.first_record.week_start >= child_first_week:
                continue
            # Never suggest a cycle in BoxLineage.
            if mother.box.id in child_descendants:
                continue

            gap = _week_gap(child_first_week, mother.last_record.week_start)
            if gap > SUGGESTION_WINDOW_WEEKS_BEFORE:
                # Stopped too early to be a candidate for this child.
                continue

            if gap < -SUGGESTION_WINDOW_WEEKS_AFTER:
                is_continuing = True
            elif mother.box.status == Box.Status.ACTIVE:
                # An active box has not really stopped even if its latest record
                # currently falls within the window.
                is_continuing = True
            else:
                is_continuing = False

            candidates.append(
                CandidateSuggestion(
                    summary=mother,
                    week_gap=gap,
                    is_continuing=is_continuing,
                )
            )
            candidate_child_ids[mother.box.id].add(child.box.id)

        candidates.sort(
            key=lambda item: (
                1 if item.is_continuing else 0,
                abs(item.week_gap),
                -item.week_gap,
                item.summary.box.id,
            )
        )
        raw_candidates_by_child[child.box.id] = candidates

    # Second pass: classify each evaluated child into no_candidate, probable, or to_check.
    for child in evaluated_children:
        candidates = raw_candidates_by_child[child.box.id]
        if not candidates:
            results.append(
                ChildLineageSuggestion(
                    summary=child,
                    level=LEVEL_NO_CANDIDATE,
                    reasons=(),
                    candidates=(),
                )
            )
            continue

        stopped = [c for c in candidates if not c.is_continuing]
        continuing = [c for c in candidates if c.is_continuing]
        reasons: list[str] = []

        if len(stopped) == 0:
            reasons.append(REASON_NO_STOPPED_CANDIDATE)
        elif len(stopped) > 1:
            reasons.append(REASON_MULTIPLE_STOPPED_CANDIDATES)

        if continuing:
            reasons.append(REASON_CONTINUING_CANDIDATES)

        if any(len(candidate_child_ids[c.summary.box.id]) > 1 for c in stopped):
            reasons.append(REASON_SHARED_CANDIDATE)

        if len(stopped) == 1:
            mother = stopped[0].summary
            # INVARIANT: 0 is a real scientific count, never missing data.
            if mother.last_record.polyp_count == 0:
                reasons.append(REASON_MOTHER_LAST_COUNT_ZERO)
            if child.first_record.polyp_count > mother.last_record.polyp_count:
                reasons.append(REASON_CHILD_FIRST_COUNT_ABOVE_MOTHER)

        level = LEVEL_PROBABLE if not reasons else LEVEL_TO_CHECK
        results.append(
            ChildLineageSuggestion(
                summary=child,
                level=level,
                reasons=tuple(reasons),
                candidates=tuple(candidates),
            )
        )

    return results


def load_last_locations_for_boxes(
    *, organization_id: int, box_ids
) -> dict[int, dict | None]:
    """Return latest in-institution location per box in a single query."""
    ids = list(box_ids)
    if not ids:
        return {}
    rows = (
        BoxLocation.objects.filter(
            box_id__in=ids,
            thermal_zone__organization_id=organization_id,
        )
        .select_related("thermal_zone")
        .order_by("box_id", "-starts_at", "-id")
    )
    locations: dict[int, dict | None] = {}
    for row in rows:
        if row.box_id in locations:
            continue
        zone = visible_zone(row.thermal_zone, organization_id)
        if zone is not None:
            locations[row.box_id] = {"id": zone.id, "name": zone.name}
    return locations


def compute_lineage_suggestions(
    *,
    organization_id: int,
    species_id: int | None = None,
    strain_id: int | None = None,
    level: str | None = None,
) -> tuple[list[ChildLineageSuggestion], dict[str, int]]:
    """Compute read-only lineage suggestions for one authorized institution.

    Caller must enforce active-organization resolution and Admin permission
    before calling this function.
    """
    # SECURITY: Scope boxes strictly to the authorized active institution and
    # exclude merged aliases.
    box_queryset = (
        Box.objects.filter(
            organization_id=organization_id,
            merged_into__isnull=True,
        )
        .select_related("strain", "strain__species", "thermal_zone")
        .only(
            "id",
            "organization_id",
            "global_code",
            "local_code",
            "status",
            "strain_id",
            "strain__id",
            "strain__code",
            "strain__number",
            "strain__origin_code",
            "strain__species_id",
            "strain__species__id",
            "strain__species__scientific_name",
            "strain__species__common_name",
            "strain__species__genus_species_code",
            "thermal_zone_id",
            "thermal_zone__id",
            "thermal_zone__name",
            "thermal_zone__organization_id",
        )
    )
    if species_id is not None:
        box_queryset = box_queryset.filter(strain__species_id=species_id)
    if strain_id is not None:
        box_queryset = box_queryset.filter(strain_id=strain_id)

    boxes = list(box_queryset)
    if not boxes:
        empty_totals = {"all": 0, **{lvl: 0 for lvl in VALID_LEVELS}}
        return [], empty_totals

    box_ids = [box.id for box in boxes]

    # Single query for all recorded lineage edges involving boxes of this institution.
    lineage_edges = BoxLineage.objects.filter(
        child_box__organization_id=organization_id,
    ).values_list("parent_box_id", "child_box_id")

    boxes_with_parent: set[int] = set()
    children_by_parent: dict[int, list[int]] = defaultdict(list)
    for parent_id, child_id in lineage_edges:
        boxes_with_parent.add(child_id)
        children_by_parent[parent_id].append(child_id)

    # Single query for first/last canonical measurements of the scoped boxes.
    bounds_by_box_id = _load_record_bounds(box_ids)

    summaries_by_strain: dict[int, list[BoxRecordSummary]] = defaultdict(list)
    for box in boxes:
        bounds = bounds_by_box_id.get(box.id)
        if bounds is None:
            continue
        first_record, last_record = bounds
        summaries_by_strain[box.strain_id].append(
            BoxRecordSummary(
                box=box,
                first_record=first_record,
                last_record=last_record,
            )
        )

    all_suggestions: list[ChildLineageSuggestion] = []
    for strain_summaries in summaries_by_strain.values():
        all_suggestions.extend(
            _evaluate_strain(
                strain_summaries,
                boxes_with_parent=boxes_with_parent,
                children_by_parent=children_by_parent,
            )
        )

    # Stable order independent of box_number or code sequence.
    all_suggestions.sort(
        key=lambda item: (
            LEVEL_SORT_ORDER[item.level],
            item.summary.first_record.week_start,
            item.summary.box.strain.species.scientific_name,
            item.summary.box.strain_id,
            item.summary.box.id,
        )
    )

    totals = {"all": len(all_suggestions), **{lvl: 0 for lvl in VALID_LEVELS}}
    for suggestion in all_suggestions:
        totals[suggestion.level] += 1

    if level is not None:
        filtered = [s for s in all_suggestions if s.level == level]
    else:
        filtered = all_suggestions

    return filtered, totals
