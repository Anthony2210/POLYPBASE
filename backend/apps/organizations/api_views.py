from django.utils.decorators import method_decorator
from django.views.decorators.cache import never_cache
from rest_framework import generics, status
from rest_framework.exceptions import PermissionDenied
from rest_framework.response import Response
from rest_framework.views import APIView

from apps.accounts.permissions import (
    get_required_active_organization_from_request,
    user_can_administer_organization,
)

from .models import Organization
from .serializers import OrganizationCreateSerializer
from .temperature_thresholds import (
    TemperatureThresholdsInvalid,
    update_temperature_thresholds,
    validate_temperature_thresholds,
)


class OrganizationDetailAPIView(generics.RetrieveAPIView):
    """Read organization details. Reserved to superusers."""

    queryset = Organization.objects.all()
    serializer_class = OrganizationCreateSerializer

    def initial(self, request, *args, **kwargs):
        super().initial(request, *args, **kwargs)
        if not request.user.is_superuser:
            raise PermissionDenied("Ce compte ne peut pas modifier une structure.")


def _serialize_institution_settings(organization, *, can_edit):
    return {
        "time_zone": organization.time_zone,
        "temperature_watch_threshold_c": format(
            organization.temperature_watch_threshold_c, "f"
        ),
        "temperature_out_threshold_c": format(
            organization.temperature_out_threshold_c, "f"
        ),
        "can_edit": can_edit,
    }


@method_decorator(never_cache, name="dispatch")
class InstitutionSettingsAPIView(APIView):
    """Read settings for the explicitly selected active institution.

    Every active member can read them; only its administrators replace thresholds. The
    institution always comes from the authorized ``X-Organization-Id`` context,
    never from the payload.
    """

    def get(self, request):
        organization = get_required_active_organization_from_request(request)
        return Response(
            _serialize_institution_settings(
                organization,
                can_edit=user_can_administer_organization(request.user, organization),
            )
        )

    def put(self, request):
        organization = get_required_active_organization_from_request(request)
        if not user_can_administer_organization(request.user, organization):
            raise PermissionDenied(
                "This account cannot change the institution settings."
            )
        if isinstance(request.data, dict) and "time_zone" in request.data:
            return Response(
                {"code": "time_zone_locked"}, status=status.HTTP_400_BAD_REQUEST
            )
        try:
            values = validate_temperature_thresholds(request.data)
        except TemperatureThresholdsInvalid as error:
            return Response(
                {"code": "invalid_temperature_thresholds", "errors": error.errors},
                status=status.HTTP_400_BAD_REQUEST,
            )
        organization = update_temperature_thresholds(
            organization_id=organization.pk, actor=request.user, values=values
        )
        return Response(_serialize_institution_settings(organization, can_edit=True))
