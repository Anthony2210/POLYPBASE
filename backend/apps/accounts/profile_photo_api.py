from uuid import uuid4

from django.http import HttpResponse, JsonResponse, UnreadablePostError
from django.urls import reverse
from django.utils.cache import patch_vary_headers
from django.views import View
from rest_framework.authentication import SessionAuthentication
from rest_framework.permissions import IsAuthenticated
from rest_framework.renderers import JSONRenderer
from rest_framework.response import Response
from rest_framework.views import APIView

from .models import UserProfilePhoto
from .profile_photo_jpeg import MAX_PHOTO_BYTES, jpeg_error

JPEG_TYPE = "image/jpeg"


def _url(version):
    if version is None:
        return None
    return reverse("api_profile_photo_image", kwargs={"version": version})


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
        version = (
            UserProfilePhoto.objects.filter(user_id=request.user.pk)
            .values_list("version", flat=True)
            .first()
        )
        return Response({"url": _url(version)})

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
            user_id=request.user.pk, defaults={"version": version, "jpeg": jpeg}
        )
        return Response({"url": _url(version)})

    def delete(self, request):
        UserProfilePhoto.objects.filter(user_id=request.user.pk).delete()
        return Response(status=204)


class ProfilePhotoImageView(View):
    """Serve the current JPEG only to its authenticated owner, even on a cache hit."""

    def get(self, request, version):
        if not request.user.is_authenticated:
            response = JsonResponse({"code": "not_authenticated"}, status=403)
        else:
            jpeg = (
                UserProfilePhoto.objects.filter(
                    user_id=request.user.pk, version=version
                )
                .values_list("jpeg", flat=True)
                .first()
            )
            response = (
                HttpResponse(bytes(jpeg), content_type=JPEG_TYPE)
                if jpeg is not None
                else JsonResponse({"code": "photo_not_found"}, status=404)
            )
        # A browser cache must check the session again after logout or replacement.
        response["Cache-Control"] = (
            "private, no-cache" if response.status_code == 200 else "private, no-store"
        )
        response["X-Content-Type-Options"] = "nosniff"
        response["Cross-Origin-Resource-Policy"] = "same-origin"
        patch_vary_headers(response, ("Cookie",))
        return response
