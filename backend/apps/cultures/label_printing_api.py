from rest_framework import status
from rest_framework.exceptions import PermissionDenied
from rest_framework.permissions import IsAuthenticated
from rest_framework.response import Response
from rest_framework.views import APIView

from apps.accounts.permissions import (
    get_required_active_organization_from_request,
    user_can_write_lab_data,
)

from .label_printing import confirm_box_labels_printed
from .serializers import BoxLabelPrintConfirmationSerializer


class BoxLabelPrintConfirmationAPIView(APIView):
    """Confirm printed labels for boxes in the explicitly active institution."""

    permission_classes = [IsAuthenticated]

    def post(self, request):
        organization = get_required_active_organization_from_request(request)
        if not user_can_write_lab_data(request.user, organization):
            raise PermissionDenied("This account cannot confirm printed labels.")

        serializer = BoxLabelPrintConfirmationSerializer(data=request.data)
        serializer.is_valid(raise_exception=True)
        result = confirm_box_labels_printed(
            organization=organization,
            actor=request.user,
            request_id=serializer.validated_data["request_id"],
            box_ids=serializer.validated_data["box_ids"],
        )
        return Response(result, status=status.HTTP_200_OK)
