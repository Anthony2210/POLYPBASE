"""Read the selected journal actions for a box in the active institution."""

from django.db.models import Q
from rest_framework.exceptions import PermissionDenied
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response
from rest_framework.views import APIView

from apps.accounts.permissions import (
    get_required_active_organization_from_request,
    user_can_write_lab_data,
)
from apps.cultures.identity_resolution import resolve_box_identity
from apps.cultures.models import Box

from .journal_api import journal_page, journal_page_params, render_journal_rows
from .journal_projection import ACTIONS, ensure_journal_projections
from .models import AuditJournalProjection, AuditLog


BOX_MODIFICATION_CODES = (
    "biological_measurement_corrected",
    "box_movement_corrected",
    "box_movement_inserted",
    "box_movement_removed",
    "reconstructed_movement_removed",
    "reconstructed_movement_corrected",
    "reconstructed_movement_edit_undone",
    "box_identity_corrected",
    "box_dna_validation_updated",
    "box_dna_validation_revoked",
    "box_details_updated",
    "box_inactive_status_repaired",
)


def _box_family(scope, box):
    """Collect incoming explicit merges inside the already authorized scope."""
    ids = {box.pk}
    codes = {box.global_code, box.previous_global_code}
    frontier = ids
    while frontier:
        incoming = list(
            scope.filter(merged_into_id__in=frontier)
            .exclude(pk__in=ids)
            .values_list("pk", "global_code", "previous_global_code")
        )
        frontier = {pk for pk, _, _ in incoming}
        ids.update(frontier)
        codes.update(
            code for _, current, previous in incoming for code in (current, previous)
        )
    return ids, {code for code in codes if code}


def _candidate_audit_ids(organization_id, box_ids, box_codes):
    # These are only backfill candidates. The journal resolves the actual box and
    # action; raw metadata and former codes are never sufficient for disclosure.
    return (
        AuditLog.objects.filter(
            Q(object_id__in=box_codes)
            | Q(metadata__box_id__in=box_ids)
            | Q(metadata__parent_box_id__in=box_ids)
            | Q(metadata__source_box_id__in=box_ids)
            | Q(metadata__before__global_code__in=box_codes)
            | Q(metadata__after__global_code__in=box_codes),
            organization_id=organization_id,
            object_type="box",
            action__in={ACTIONS[code]["action"] for code in BOX_MODIFICATION_CODES},
        )
        .order_by()
        .values("pk")
    )


class BoxModificationsAPIView(APIView):
    """List box corrections for admins and technicians; only projection backfill writes."""

    permission_classes = [IsAuthenticated]

    def get(self, request, box_id):
        organization = get_required_active_organization_from_request(request)
        if not user_can_write_lab_data(request.user, organization):
            raise PermissionDenied()

        scope = Box.objects.filter(organization=organization)
        box = resolve_box_identity(scope, box_id)
        limit, cursor = journal_page_params(request.query_params)
        box_ids, box_codes = _box_family(scope, box)
        ensure_journal_projections(
            organization_id=organization.pk,
            audit_ids=_candidate_audit_ids(organization.pk, box_ids, box_codes),
        )

        base = AuditJournalProjection.objects.filter(
            audit__organization=organization,
            box_id__in=box_ids,
            action_code__in=BOX_MODIFICATION_CODES,
        )
        total_count = base.count()
        page, has_more, next_cursor = journal_page(base, limit=limit, cursor=cursor)
        return Response(
            {
                "results": render_journal_rows(
                    page, request=request, organization_id=organization.pk
                ),
                "limit": limit,
                "total_count": total_count,
                "has_more": has_more,
                "next_cursor": next_cursor,
            }
        )
