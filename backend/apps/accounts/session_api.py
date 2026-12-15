"""Authenticated account session controls; independent of institution context."""

from django.contrib.auth import get_user_model
from django.contrib.auth.hashers import check_password

from django.db import transaction
from django.http import Http404
from django.utils.decorators import method_decorator
from django.views.decorators.cache import never_cache
from django.views.decorators.debug import sensitive_post_parameters, sensitive_variables
from rest_framework import serializers, status
from rest_framework.response import Response
from rest_framework.views import APIView

from apps.audit.writer import write_account_security_action

from .auth_failures import record_failed_login
from .auth_responses import normalize_email, too_many_attempts
from .session_control import (
    has_live_session,
    list_sessions,
    revoke_other_sessions,
    revoke_session,
)
from .throttling import finish_password_attempt, get_client_ip, reserve_password_attempt


@method_decorator(never_cache, name="dispatch")
class ProfileSessionListAPIView(APIView):
    def get(self, request):
        return Response(list_sessions(request.user, request.session.session_key))


class PasswordConfirmationSerializer(serializers.Serializer):
    password = serializers.CharField(trim_whitespace=False, write_only=True)


@method_decorator(never_cache, name="dispatch")
@method_decorator(sensitive_post_parameters("password"), name="dispatch")
class ProfileSessionCloseAPIView(APIView):
    """Re-authenticate before closing one session or all other sessions."""

    @sensitive_variables()
    def post(self, request, session_id=None):
        confirmation = PasswordConfirmationSerializer(data=request.data)
        confirmation.is_valid(raise_exception=True)
        user = request.user
        client_ip = get_client_ip(request)
        email = normalize_email(user.email)
        retry_seconds = reserve_password_attempt(client_ip, email)
        if retry_seconds:
            return too_many_attempts(retry_seconds)

        # No setter: password verification must not change the stored hash.
        verified = check_password(
            confirmation.validated_data["password"], user.password
        )
        if not verified:
            record_failed_login(account=user, email=email, client_ip=client_ip)
        retry_seconds = finish_password_attempt(client_ip, email, success=verified)
        if retry_seconds:
            return too_many_attempts(retry_seconds)
        if not verified:
            return Response(status=status.HTTP_400_BAD_REQUEST)

        with transaction.atomic():
            locked = (
                get_user_model()
                .objects.select_for_update()
                .filter(pk=user.pk, is_active=True)
                .first()
            )
            current_key = request.session.session_key

            # A password change or another revocation may have won the race
            # since this request originally authenticated and checked its password.
            if (
                locked is None
                or locked.password != user.password
                or not has_live_session(locked, current_key)
            ):
                # SessionMiddleware must not recreate or refresh a credential
                # that another request revoked while this request was running.
                request.session.modified = False
                raise Http404

            if session_id is None:
                if revoke_other_sessions(locked, current_key):
                    write_account_security_action(
                        "other_account_sessions_closed", actor=locked
                    )
            elif revoke_session(locked, current_key, session_id):
                write_account_security_action("account_session_closed", actor=locked)
            else:
                raise Http404
        return Response(status=status.HTTP_204_NO_CONTENT)
