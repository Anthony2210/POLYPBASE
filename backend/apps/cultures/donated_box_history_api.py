from django.shortcuts import get_object_or_404
from django.utils.decorators import method_decorator
from django.views.decorators.cache import never_cache
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response
from rest_framework.views import APIView

from apps.accounts.permissions import get_required_active_organization_from_request

from .donated_box_history import donated_box_history
from .models import Box
from .read_only_snapshot import read_only_snapshot


@method_decorator(never_cache, name="dispatch")
class DonatedBoxHistoryAPIView(APIView):
    """Box-page-only history for the authorized active institution's current holding."""

    permission_classes = [IsAuthenticated]

    def get(self, request, box_id):
        with read_only_snapshot():
            organization = get_required_active_organization_from_request(request)
            box = get_object_or_404(
                Box.objects.only("organization_id", "global_identity_id"),
                pk=box_id,
                organization=organization,
                merged_into__isnull=True,
            )
            return Response({"slices": donated_box_history(box=box)})
