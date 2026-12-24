"""HTTP contract for previewing and applying an Admin movement removal.

Both routes require the explicit ``X-Organization-Id`` context. The box is
looked up in that institution first (another institution's box, a merged box
or a movement of another box is a 404), then the caller must administer it
before any history query runs. ``admin_movement_removals`` owns every rule and
rechecks the Admin under the box lock; this module parses the request and maps
refusals to HTTP. Responses are ``no-store``.
"""

import re

from django.http import Http404
from django.shortcuts import get_object_or_404
from django.utils.cache import patch_vary_headers
from rest_framework import status
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response
from rest_framework.views import APIView

from apps.accounts.permissions import get_required_active_organization_from_request

from .admin_movement_removals import (
    apply_admin_movement_removal,
    plan_admin_movement_removal,
)
from .models import Box
from .movement_corrections import (
    BoxMovementConflict,
    BoxMovementForbidden,
    BoxMovementInvalid,
    BoxMovementNotFound,
)

FINGERPRINT = re.compile(r"[0-9a-f]{64}")
INVALID = "movement_removal_invalid"


def _invalid(detail):
    return Response(
        {"code": INVALID, "detail": detail}, status=status.HTTP_400_BAD_REQUEST
    )


class BoxMovementRemovalAPIView(APIView):
    permission_classes = [IsAuthenticated]

    def handle_exception(self, exc):
        if isinstance(exc, BoxMovementNotFound):
            exc = Http404(exc.detail)
        elif isinstance(exc, BoxMovementForbidden):
            return Response(
                {"code": exc.error_code, "detail": exc.detail},
                status=status.HTTP_403_FORBIDDEN,
            )
        elif isinstance(exc, BoxMovementInvalid):
            return Response(
                {"code": exc.error_code or INVALID, "detail": exc.detail},
                status=status.HTTP_400_BAD_REQUEST,
            )
        elif isinstance(exc, BoxMovementConflict):
            return Response(
                {"code": exc.error_code, "detail": exc.detail, **exc.extra},
                status=status.HTTP_409_CONFLICT,
            )
        return super().handle_exception(exc)

    def finalize_response(self, request, response, *args, **kwargs):
        response = super().finalize_response(request, response, *args, **kwargs)
        response["Cache-Control"] = "no-store"
        patch_vary_headers(response, ["Cookie"])
        return response

    def scope(self, request, box_id):
        organization = get_required_active_organization_from_request(request)
        # SECURITY: Scope the lookup first: another institution's box is a 404.
        get_object_or_404(
            Box.objects.only("pk"),
            organization=organization,
            merged_into__isnull=True,
            pk=box_id,
        )
        return {
            "organization_id": organization.pk,
            "box_id": box_id,
            "actor": request.user,
        }


class BoxMovementRemovalPreviewAPIView(BoxMovementRemovalAPIView):
    """Read-only preview of removing one movement; it writes nothing."""

    def get(self, request, box_id, pk):
        plan = plan_admin_movement_removal(
            **self.scope(request, box_id), movement_id=pk
        )
        return Response(plan)


class BoxMovementRemovalApplyAPIView(BoxMovementRemovalAPIView):
    """Apply a previewed removal when its fingerprint still matches."""

    def post(self, request, box_id, pk):
        scope = self.scope(request, box_id)
        if not isinstance(request.data, dict):
            return _invalid("The removal requires a JSON object.")
        fingerprint = request.data.get("expected_fingerprint")
        if not isinstance(fingerprint, str) or not FINGERPRINT.fullmatch(fingerprint):
            return _invalid("The removal requires the preview fingerprint.")
        result = apply_admin_movement_removal(
            **scope,
            movement_id=pk,
            expected_fingerprint=fingerprint,
            reason=request.data.get("reason"),
        )
        return Response({"box_id": box_id, **result})
