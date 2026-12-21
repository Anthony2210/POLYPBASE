"""Read-only API endpoint for a box's missing weekly measurements."""

from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response
from rest_framework.views import APIView

from apps.accounts.permissions import get_required_active_organization_from_request

from .identity_resolution import resolve_box_identity
from .missing_measurement_weeks import box_missing_measurement_weeks
from .models import Box


class BoxMissingMeasurementWeeksAPIView(APIView):
    """Return past ISO weeks without an ordinary measurement for one readable box.

    Requires an authenticated user and an explicitly selected active
    institution (``X-Organization-Id``). Resolves the box strictly within that
    institution (following same-institution merges) and returns ``404`` for
    missing or foreign boxes.
    """

    permission_classes = [IsAuthenticated]

    def get(self, request, box_id):
        organization = get_required_active_organization_from_request(request)
        box = resolve_box_identity(
            Box.objects.select_related("organization").filter(
                organization=organization
            ),
            box_id,
        )
        return Response(box_missing_measurement_weeks(box=box, user=request.user))
