"""Admin-only read-only API for date-based lineage suggestions."""

from django.utils.cache import patch_vary_headers
from rest_framework.exceptions import PermissionDenied, ValidationError
from rest_framework.pagination import LimitOffsetPagination
from rest_framework.permissions import IsAuthenticated
from rest_framework.views import APIView

from apps.accounts.permissions import (
    get_active_organization_from_request,
    user_can_administer_organization,
)
from apps.cultures.lineage_suggestions import (
    SUGGESTION_WINDOW_WEEKS_AFTER,
    SUGGESTION_WINDOW_WEEKS_BEFORE,
    VALID_LEVELS,
    BoxRecordSummary,
    CandidateSuggestion,
    ChildLineageSuggestion,
    RecordEndpoint,
    compute_lineage_suggestions,
    load_last_locations_for_boxes,
)
from apps.cultures.zone_visibility import visible_zone


class LineageSuggestionsPagination(LimitOffsetPagination):
    default_limit = 24
    max_limit = 96


def _parse_optional_positive_int(raw_value, field_name):
    value = (raw_value or "").strip()
    if not value:
        return None
    if not value.isascii() or not value.isdigit():
        raise ValidationError({field_name: f"Invalid {field_name} filter."})
    parsed = int(value)
    if parsed < 1:
        raise ValidationError({field_name: f"Invalid {field_name} filter."})
    return parsed


def _parse_optional_level(raw_value):
    value = (raw_value or "").strip()
    if not value:
        return None
    if value not in VALID_LEVELS:
        raise ValidationError({"level": "Unknown suggestion level."})
    return value


def _serialize_record(record: RecordEndpoint) -> dict:
    return {
        "measured_on": record.measured_on.isoformat(),
        "week_start": record.week_start.isoformat(),
        "iso_year": record.iso_year,
        "iso_week": record.iso_week,
        "temporal_precision": record.temporal_precision,
        "origin": record.origin,
        "polyp_count": record.polyp_count,
    }


def _serialize_current_location(box, organization_id: int) -> dict | None:
    zone = visible_zone(box.thermal_zone, organization_id)
    if zone is None:
        return None
    return {"id": zone.id, "name": zone.name}


def _serialize_box_summary(
    summary: BoxRecordSummary,
    *,
    organization_id: int,
    last_locations: dict[int, dict | None],
    include_taxonomy: bool,
) -> dict:
    box = summary.box
    payload = {
        "id": box.id,
        "global_code": box.global_code,
        "local_code": box.local_code,
        "status": box.status,
        "first_record": _serialize_record(summary.first_record),
        "last_record": _serialize_record(summary.last_record),
        "current_location": _serialize_current_location(box, organization_id),
        "last_location": last_locations.get(box.id),
    }
    if include_taxonomy:
        species = box.strain.species
        payload["species"] = {
            "id": species.id,
            "scientific_name": species.scientific_name,
            "common_name": species.common_name,
            "genus_species_code": species.genus_species_code,
        }
        payload["strain"] = {
            "id": box.strain.id,
            "code": box.strain.code,
            "number": box.strain.number,
            "origin_code": box.strain.origin_code,
        }
    return payload


def _serialize_candidate(
    candidate: CandidateSuggestion,
    *,
    organization_id: int,
    last_locations: dict[int, dict | None],
) -> dict:
    return {
        "box": _serialize_box_summary(
            candidate.summary,
            organization_id=organization_id,
            last_locations=last_locations,
            include_taxonomy=False,
        ),
        "week_gap": candidate.week_gap,
        "is_continuing": candidate.is_continuing,
    }


def _serialize_suggestion(
    suggestion: ChildLineageSuggestion,
    *,
    organization_id: int,
    last_locations: dict[int, dict | None],
) -> dict:
    return {
        "box": _serialize_box_summary(
            suggestion.summary,
            organization_id=organization_id,
            last_locations=last_locations,
            include_taxonomy=True,
        ),
        "level": suggestion.level,
        "reasons": list(suggestion.reasons),
        "candidates": [
            _serialize_candidate(
                candidate,
                organization_id=organization_id,
                last_locations=last_locations,
            )
            for candidate in suggestion.candidates
        ],
    }


class AdminLineageSuggestionsAPIView(APIView):
    """Paginated read-only lineage suggestions for active-institution Admins."""

    permission_classes = [IsAuthenticated]
    pagination_class = LineageSuggestionsPagination

    def get(self, request):
        # SECURITY: Resolve the active organization and verify Admin role
        # before running any lineage or measurement query.
        organization = get_active_organization_from_request(request)
        if organization is None or not user_can_administer_organization(
            request.user, organization
        ):
            raise PermissionDenied("This user cannot view lineage suggestions.")

        level = _parse_optional_level(request.query_params.get("level"))
        species_id = _parse_optional_positive_int(
            request.query_params.get("species"), "species"
        )
        strain_id = _parse_optional_positive_int(
            request.query_params.get("strain"), "strain"
        )

        suggestions, totals = compute_lineage_suggestions(
            organization_id=organization.id,
            species_id=species_id,
            strain_id=strain_id,
            level=level,
        )

        paginator = self.pagination_class()
        page = paginator.paginate_queryset(suggestions, request, view=self)
        page_items = page if page is not None else suggestions

        # PERF: Load latest in-institution locations only for boxes on this page.
        page_box_ids = {item.summary.box.id for item in page_items}
        for item in page_items:
            for candidate in item.candidates:
                page_box_ids.add(candidate.summary.box.id)
        last_locations = load_last_locations_for_boxes(
            organization_id=organization.id,
            box_ids=page_box_ids,
        )

        serialized = [
            _serialize_suggestion(
                item,
                organization_id=organization.id,
                last_locations=last_locations,
            )
            for item in page_items
        ]

        response = paginator.get_paginated_response(serialized)
        response.data["window"] = {
            "weeks_before": SUGGESTION_WINDOW_WEEKS_BEFORE,
            "weeks_after": SUGGESTION_WINDOW_WEEKS_AFTER,
        }
        response.data["totals"] = totals
        response["Cache-Control"] = "no-store"
        patch_vary_headers(response, ("X-Organization-Id",))
        return response
