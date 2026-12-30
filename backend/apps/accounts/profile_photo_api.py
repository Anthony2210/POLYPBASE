import json
from uuid import uuid4

from django.db.models import Exists, OuterRef, Q
from django.http import HttpResponse, JsonResponse, UnreadablePostError
from django.urls import reverse
from django.utils.cache import patch_vary_headers
from django.views import View
from rest_framework.authentication import SessionAuthentication
from rest_framework.permissions import IsAuthenticated
from rest_framework.renderers import JSONRenderer
from rest_framework.response import Response
from rest_framework.views import APIView

from .models import OrganizationMembership, UserProfilePhoto
from .profile_photo_jpeg import MAX_PHOTO_BYTES, jpeg_error

JPEG_TYPE = "image/jpeg"
JSON_TYPE = "application/json"
MAX_PATCH_BYTES = 1024


def photo_url_for_version(version):
    if version is None:
        return None
    return reverse("api_profile_photo_image", kwargs={"version": version})


def visible_photo_urls_for_members(*, viewer_is_active_member, user_ids):
    """Return shown photo URLs for already-authorized visible active members.

    SECURITY: callers must pass only user IDs that are active, non-hidden
    members of the active institution and must check ``viewer_is_active_member``
    in that same institution so returned URLs match ``ProfilePhotoImageView``.
    """
    if not viewer_is_active_member or not user_ids:
        return {}
    return {
        user_id: photo_url_for_version(version)
        for user_id, version in UserProfilePhoto.objects.filter(
            user_id__in=user_ids,
            visible_to_colleagues=True,
        ).values_list("user_id", "version")
    }


def _authorized_photo_jpeg(*, viewer, version):
    """Return photo bytes when the viewer is the owner or an active colleague."""
    if not viewer.is_active:
        return None
    # SECURITY: colleagues may read a photo only when it is shown and they share
    # an active institution where the owner's membership is active and not
    # hidden from the team list. No superuser bypass.
    viewer_organization_ids = OrganizationMembership.objects.filter(
        user_id=viewer.pk,
        is_active=True,
        organization__is_active=True,
    ).values("organization_id")
    shared_membership = OrganizationMembership.objects.filter(
        user_id=OuterRef("user_id"),
        organization_id__in=viewer_organization_ids,
        is_active=True,
        is_hidden_from_team=False,
    )
    return (
        UserProfilePhoto.objects.filter(version=version)
        .filter(
            Q(user_id=viewer.pk)
            | (
                Q(visible_to_colleagues=True, user__is_active=True)
                & Exists(shared_membership)
            )
        )
        .values_list("jpeg", flat=True)
        .first()
    )


class ProfilePhotoAPIView(APIView):
    """Read or mutate the signed-in account's photo, independent of institution."""

    authentication_classes = [SessionAuthentication]
    permission_classes = [IsAuthenticated]
    renderer_classes = [JSONRenderer]
    parser_classes = []

    def finalize_response(self, request, response, *args, **kwargs):
        response = super().finalize_response(request, response, *args, **kwargs)
        response["Cache-Control"] = "private, no-store"
        patch_vary_headers(response, ("Cookie",))
        return response

    def get(self, request):
        row = (
            UserProfilePhoto.objects.filter(user_id=request.user.pk)
            .values_list("version", "visible_to_colleagues")
            .first()
        )
        if row is None:
            return Response({"url": None, "visible_to_colleagues": False})
        version, visible = row
        return Response(
            {
                "url": photo_url_for_version(version),
                "visible_to_colleagues": visible,
            }
        )

    def put(self, request):
        if request.content_type != JPEG_TYPE:
            return Response({"code": "photo_invalid_type"}, status=400)
        try:
            jpeg = request.read(MAX_PHOTO_BYTES + 1)
        except UnreadablePostError:
            return Response({"code": "photo_invalid_jpeg"}, status=400)
        if len(jpeg) > MAX_PHOTO_BYTES:
            return Response({"code": "photo_too_large"}, status=400)
        if code := jpeg_error(jpeg):
            return Response({"code": code}, status=400)

        version = uuid4()
        UserProfilePhoto.objects.update_or_create(
            user_id=request.user.pk,
            defaults={
                "version": version,
                "jpeg": jpeg,
                "visible_to_colleagues": True,
            },
        )
        return Response(
            {
                "url": photo_url_for_version(version),
                "visible_to_colleagues": True,
            }
        )

    def patch(self, request):
        if request.content_type != JSON_TYPE:
            return Response({"code": "photo_invalid_visibility"}, status=400)
        try:
            raw = request.read(MAX_PATCH_BYTES + 1)
        except UnreadablePostError:
            return Response({"code": "photo_invalid_visibility"}, status=400)
        if len(raw) > MAX_PATCH_BYTES:
            return Response({"code": "photo_invalid_visibility"}, status=400)
        try:
            payload = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            return Response({"code": "photo_invalid_visibility"}, status=400)
        if not isinstance(payload, dict) or set(payload) != {"visible_to_colleagues"}:
            return Response({"code": "photo_invalid_visibility"}, status=400)
        visible = payload["visible_to_colleagues"]
        if not isinstance(visible, bool):
            return Response({"code": "photo_invalid_visibility"}, status=400)

        photo = (
            UserProfilePhoto.objects.filter(user_id=request.user.pk)
            .only("user_id", "version", "visible_to_colleagues")
            .first()
        )
        if photo is None:
            return Response({"code": "photo_not_found"}, status=404)
        if photo.visible_to_colleagues != visible:
            photo.visible_to_colleagues = visible
            photo.save(update_fields=["visible_to_colleagues"])
        return Response(
            {
                "url": photo_url_for_version(photo.version),
                "visible_to_colleagues": photo.visible_to_colleagues,
            }
        )

    def delete(self, request):
        UserProfilePhoto.objects.filter(user_id=request.user.pk).delete()
        return Response(status=204)


class ProfilePhotoImageView(View):
    """Serve the current JPEG to its owner or an active colleague when shown."""

    def get(self, request, version):
        if not request.user.is_authenticated:
            response = JsonResponse({"code": "not_authenticated"}, status=403)
        else:
            jpeg = _authorized_photo_jpeg(viewer=request.user, version=version)
            response = (
                HttpResponse(bytes(jpeg), content_type=JPEG_TYPE)
                if jpeg is not None
                else JsonResponse({"code": "photo_not_found"}, status=404)
            )
        # A browser cache must check the session again after logout, hiding or replacement.
        response["Cache-Control"] = (
            "private, no-cache" if response.status_code == 200 else "private, no-store"
        )
        response["X-Content-Type-Options"] = "nosniff"
        response["Cross-Origin-Resource-Policy"] = "same-origin"
        patch_vary_headers(response, ("Cookie",))
        return response
