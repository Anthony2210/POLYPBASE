"""HTTP contract for the admin edit of a Box's notes, volume and entry date."""

from django.core.exceptions import ValidationError as DjangoValidationError
from django.http import Http404
from django.shortcuts import get_object_or_404
from rest_framework import status
from rest_framework.exceptions import PermissionDenied
from rest_framework.exceptions import ValidationError as DRFValidationError
from rest_framework.response import Response
from rest_framework.views import APIView

from apps.accounts.permissions import (
    get_active_admin_organization_ids,
    get_active_organization_ids,
)

from .box_details import (
    ENTERED_ON_IN_FUTURE,
    BoxDetailsUpdateSerializer,
    update_box_details,
)
from .api_views import box_queryset_for_user
from .models import Box
from .serializers import BoxDetailSerializer


def _invalid_response(error):
    """Return field errors, with the stable code of a future entry date."""
    codes = error.get_codes()
    payload = error.detail
    if (
        isinstance(codes, dict)
        and isinstance(codes.get("entered_on"), list)
        and ENTERED_ON_IN_FUTURE in codes["entered_on"]
    ):
        payload = {**payload, "code": ENTERED_ON_IN_FUTURE}
    return Response(payload, status=status.HTTP_400_BAD_REQUEST)


class BoxDetailsAPIView(APIView):
    """Edit the notes, volume and entry date of one box (admins only)."""

    def patch(self, request, box_id):
        # SECURITY: Scope the lookup first: another institution's box is a 404.
        box = get_object_or_404(
            Box.objects.select_related("organization"),
            organization_id__in=get_active_organization_ids(request),
            merged_into__isnull=True,
            id=box_id,
        )
        if box.organization_id not in get_active_admin_organization_ids(request):
            raise PermissionDenied()
        serializer = BoxDetailsUpdateSerializer(data=request.data)
        try:
            serializer.is_valid(raise_exception=True)
        except DRFValidationError as error:
            return _invalid_response(error)
        try:
            # SECURITY: The write is scoped to the institution authorized above.
            update_box_details(
                box=box,
                organization=box.organization,
                user=request.user,
                **serializer.validated_data,
            )
        except Box.DoesNotExist as exc:
            raise Http404 from exc
        except DjangoValidationError as exc:
            raise DRFValidationError(exc.messages) from exc
        # Serialize only after the service's transaction has committed.
        updated_box = get_object_or_404(
            box_queryset_for_user(
                request.user, organization_ids=get_active_organization_ids(request)
            ),
            id=box.id,
        )
        return Response(
            BoxDetailSerializer(updated_box, context={"request": request}).data
        )
