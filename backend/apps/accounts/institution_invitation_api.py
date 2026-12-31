"""HTTP surface for institution creation and Responsable invitations.

Two disjoint families:

- Holder routes (`/api/institution-invitations/...`): require an authenticated
  active account holding the invisible `can_create_institutions` platform
  privilege (no superuser bypass, no organization context).
- Public routes (`/api/institution-invitations/inspect/`, `.../accept/`):
  POST-only secret submission so tokens never appear in URLs or logs, IP
  rate-limited, CSRF-protected, and anti-enumeration hardened.

Every response is `Cache-Control: no-store` and `Vary: Cookie`.
"""

from django.contrib.auth import login
from django.utils import translation
from django.utils.cache import patch_vary_headers
from django.utils.decorators import method_decorator
from django.views.decorators.csrf import csrf_protect, ensure_csrf_cookie
from django.views.decorators.debug import sensitive_post_parameters, sensitive_variables
from rest_framework import status
from rest_framework.permissions import AllowAny
from rest_framework.response import Response
from rest_framework.views import APIView

from . import institution_invitations as services
from .auth_responses import too_many_attempts
from .institution_invitations import InstitutionInvitationError
from .models import UserPreference
from .throttling import (
    INSTITUTION_INVITATION_IP_SCOPE,
    admit_event,
    get_client_ip,
    institution_invitation_ip_policy,
)


class InstitutionInvitationAPIView(APIView):
    """Stable `{detail, code}` errors and uncacheable responses."""

    def handle_exception(self, exc):
        if isinstance(exc, InstitutionInvitationError):
            return Response(
                {"detail": exc.detail, "code": exc.code, **exc.extra},
                status=exc.status,
            )
        return super().handle_exception(exc)

    def finalize_response(self, request, response, *args, **kwargs):
        response = super().finalize_response(request, response, *args, **kwargs)
        response["Cache-Control"] = "no-store"
        patch_vary_headers(response, ["Cookie"])
        return response


def _throttle_public_request(request):
    retry_seconds = admit_event(
        INSTITUTION_INVITATION_IP_SCOPE,
        get_client_ip(request),
        institution_invitation_ip_policy(),
    )
    if retry_seconds:
        return too_many_attempts(retry_seconds)
    return None


@method_decorator(ensure_csrf_cookie, name="dispatch")
class InstitutionInvitationListCreateAPIView(InstitutionInvitationAPIView):
    """List pending institution invitations and create a new empty institution with invitation."""

    def get(self, request):
        items, now = services.list_pending_institution_invitations(actor=request.user)
        return Response({"invitations": items, "server_time": now.isoformat()})

    def post(self, request):
        item, now = services.create_institution_with_invitation(
            actor=request.user, data=request.data
        )
        return Response(
            {"invitation": item, "server_time": now.isoformat()},
            status=status.HTTP_201_CREATED,
        )


@method_decorator(ensure_csrf_cookie, name="dispatch")
class InstitutionInvitationResendAPIView(InstitutionInvitationAPIView):
    """Reissue a pending institution invitation and invalidate earlier links."""

    def post(self, request, pk):
        item, now = services.resend_institution_invitation(
            actor=request.user,
            invitation_id=pk,
            data=request.data,
        )
        return Response({"invitation": item, "server_time": now.isoformat()})


@method_decorator(ensure_csrf_cookie, name="dispatch")
class InstitutionInvitationCancelAPIView(InstitutionInvitationAPIView):
    """Cancel an unaccepted invitation and delete the institution only if empty."""

    def post(self, request, pk):
        item, now = services.cancel_institution_invitation(
            actor=request.user,
            invitation_id=pk,
        )
        return Response({"invitation": item, "server_time": now.isoformat()})


@method_decorator(ensure_csrf_cookie, name="dispatch")
@method_decorator(csrf_protect, name="dispatch")
@method_decorator(sensitive_post_parameters("token"), name="dispatch")
@method_decorator(sensitive_variables("token"), name="dispatch")
class InstitutionInvitationInspectAPIView(InstitutionInvitationAPIView):
    """Publicly read an institution invitation without consuming it or revealing accounts."""

    permission_classes = [AllowAny]

    def get(self, request):
        return Response({"detail": "CSRF cookie set."})

    def post(self, request):
        throttled = _throttle_public_request(request)
        if throttled is not None:
            return throttled
        token = request.data.get("token") if isinstance(request.data, dict) else None
        data = services.inspect_institution_invitation(
            user=request.user,
            token=token,
        )
        return Response({"invitation": data})


@method_decorator(ensure_csrf_cookie, name="dispatch")
@method_decorator(csrf_protect, name="dispatch")
@method_decorator(sensitive_post_parameters("token", "password"), name="dispatch")
@method_decorator(sensitive_variables("token", "password"), name="dispatch")
class InstitutionInvitationAcceptAPIView(InstitutionInvitationAPIView):
    """Accept an institution invitation with a new or signed-in existing account."""

    permission_classes = [AllowAny]

    def get(self, request):
        return Response({"detail": "CSRF cookie set."})

    def post(self, request):
        throttled = _throttle_public_request(request)
        if throttled is not None:
            return throttled
        payload, accepted_user, account_created = (
            services.accept_institution_invitation(
                user=request.user,
                data=request.data,
            )
        )
        if account_created:
            login(request, accepted_user)
            preference, _created = UserPreference.objects.get_or_create(
                user=accepted_user
            )
            request.session["interface_language"] = preference.interface_language
            translation.activate(preference.interface_language)
            request.LANGUAGE_CODE = preference.interface_language
        return Response(payload)
