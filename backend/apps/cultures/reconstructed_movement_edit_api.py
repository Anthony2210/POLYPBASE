"""HTTP contract for previewing, applying, and undoing stored movement edits.

Reuses ``BoxMovementRemovalAPIView`` scoping, exception mapping, and ``no-store``
headers so recorded and reconstructed movement edits share one HTTP contract.
"""

from rest_framework import status
from rest_framework.response import Response

from .movement_corrections import BoxMovementInvalid
from .movement_removal_api import FINGERPRINT, BoxMovementRemovalAPIView
from .reconstructed_movement_edits import (
    apply_reconstructed_movement_correction,
    apply_reconstructed_movement_removal,
    apply_reconstructed_movement_undo,
    plan_reconstructed_movement_correction,
    plan_reconstructed_movement_removal,
    plan_reconstructed_movement_undo,
)

INVALID = "reconstructed_movement_edit_invalid"


def _invalid(detail):
    return Response(
        {"code": INVALID, "detail": detail}, status=status.HTTP_400_BAD_REQUEST
    )


class ReconstructedMovementEditAPIView(BoxMovementRemovalAPIView):
    def handle_exception(self, exc):
        if isinstance(exc, BoxMovementInvalid):
            return Response(
                {
                    "code": exc.error_code or INVALID,
                    "detail": exc.detail,
                    **getattr(exc, "extra", {}),
                },
                status=status.HTTP_400_BAD_REQUEST,
            )
        return super().handle_exception(exc)

    def _parse_fingerprint(self, request, *, label):
        if not isinstance(request.data, dict):
            return None, _invalid(f"The {label} requires a JSON object.")
        fingerprint = request.data.get("expected_fingerprint")
        if not isinstance(fingerprint, str) or not FINGERPRINT.fullmatch(fingerprint):
            return None, _invalid(f"The {label} requires the preview fingerprint.")
        return fingerprint, None


class ReconstructedMovementRemovalPreviewAPIView(ReconstructedMovementEditAPIView):
    """Read-only preview of removing one stored reconstructed movement."""

    def get(self, request, box_id, transition_id):
        plan = plan_reconstructed_movement_removal(
            **self.scope(request, box_id), transition_id=transition_id
        )
        return Response(plan)


class ReconstructedMovementRemovalApplyAPIView(ReconstructedMovementEditAPIView):
    """Apply a previewed removal of one stored reconstructed movement."""

    def post(self, request, box_id, transition_id):
        scope = self.scope(request, box_id)
        fingerprint, error = self._parse_fingerprint(request, label="removal")
        if error is not None:
            return error
        result = apply_reconstructed_movement_removal(
            **scope,
            transition_id=transition_id,
            expected_fingerprint=fingerprint,
            reason=request.data.get("reason"),
        )
        return Response({"box_id": box_id, **result})


class ReconstructedMovementCorrectionPreviewAPIView(ReconstructedMovementEditAPIView):
    """Read-only preview of correcting one stored movement's ISO-week interval."""

    def get(self, request, box_id, transition_id):
        scope = self.scope(request, box_id)
        plan = plan_reconstructed_movement_correction(
            **scope,
            transition_id=transition_id,
            starts_on=request.query_params.get("starts_on"),
            ends_before=request.query_params.get("ends_before"),
        )
        return Response(plan)


class ReconstructedMovementCorrectionApplyAPIView(ReconstructedMovementEditAPIView):
    """Apply a previewed interval correction on one stored reconstructed movement."""

    def post(self, request, box_id, transition_id):
        scope = self.scope(request, box_id)
        fingerprint, error = self._parse_fingerprint(request, label="correction")
        if error is not None:
            return error
        result = apply_reconstructed_movement_correction(
            **scope,
            transition_id=transition_id,
            starts_on=request.data.get("starts_on"),
            ends_before=request.data.get("ends_before"),
            expected_fingerprint=fingerprint,
            reason=request.data.get("reason"),
        )
        return Response({"box_id": box_id, **result})


class ReconstructedMovementUndoPreviewAPIView(ReconstructedMovementEditAPIView):
    """Read-only preview of undoing one stored movement edit receipt."""

    def get(self, request, box_id, receipt_id):
        plan = plan_reconstructed_movement_undo(
            **self.scope(request, box_id), receipt_id=receipt_id
        )
        return Response(plan)


class ReconstructedMovementUndoApplyAPIView(ReconstructedMovementEditAPIView):
    """Apply a previewed undo of one stored movement edit receipt."""

    def post(self, request, box_id, receipt_id):
        scope = self.scope(request, box_id)
        fingerprint, error = self._parse_fingerprint(request, label="undo")
        if error is not None:
            return error
        result = apply_reconstructed_movement_undo(
            **scope,
            receipt_id=receipt_id,
            expected_fingerprint=fingerprint,
            reason=request.data.get("reason"),
        )
        return Response({"box_id": box_id, **result})
