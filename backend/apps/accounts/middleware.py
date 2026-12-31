import itertools
import re
from datetime import timedelta

from django.conf import settings
from django.contrib.auth import SESSION_KEY
from django.contrib.sessions.middleware import SessionMiddleware
from django.db import transaction
from django.db.models import Q
from django.utils import timezone, translation

from .models import AccountSession, UserPreference
from .session_metadata import ACTIVITY, SIGN_IN, classify_device, session_time


class AccountSessionMiddleware(SessionMiddleware):
    """Record activity alongside Django's existing database session save."""

    activity_interval = timedelta(minutes=5)
    _activity_updates = itertools.count(1)

    def process_response(self, request, response):
        session = request.session
        if response.status_code >= 400 or not session.modified:
            return super().process_response(request, response)

        user_id = session.get(SESSION_KEY)
        if user_id is None:
            return super().process_response(request, response)

        now = timezone.now()
        cutoff = now - self.activity_interval
        last_activity = session_time(session.get(ACTIVITY))
        if (
            last_activity is not None
            and last_activity > cutoff
            and session.session_key == request.COOKIES.get(settings.SESSION_COOKIE_NAME)
        ):
            return super().process_response(request, response)

        session[ACTIVITY] = now.isoformat()
        with transaction.atomic():
            # Saving first obtains the session-row lock and handles a concurrent
            # deletion the same way as stock Django: never recreate that key.
            response = super().process_response(request, response)
            tracked, created = AccountSession.objects.get_or_create(
                session_id=session.session_key,
                user_id=user_id,
                defaults=self._initial_metadata(request, now),
            )
            if not created:
                AccountSession.objects.filter(
                    pk=tracked.pk, last_activity_at__lte=cutoff
                ).update(last_activity_at=now)
        if next(self._activity_updates) % 100 == 0:
            self._prune_inactive_metadata(now)
        return response

    @staticmethod
    def _prune_inactive_metadata(now):
        # Django expires the underlying credentials independently of this table.
        # The outer join also catches sessions removed by an older worker.
        stale = AccountSession.objects.filter(
            Q(session__expire_date__isnull=True) | Q(session__expire_date__lte=now)
        )
        ids = list(stale.order_by("pk").values_list("pk", flat=True)[:100])
        stale.filter(pk__in=ids).delete()

    @staticmethod
    def _initial_metadata(request, now):
        device, browser, os = classify_device(request.META.get("HTTP_USER_AGENT", ""))
        return {
            "device": device,
            "browser": browser,
            "os": os,
            "signed_in_at": session_time(request.session.get(SIGN_IN)),
            "last_activity_at": now,
        }


class UserInterfaceLanguageMiddleware:
    """Activate the interface language selected in the user's account settings."""

    def __init__(self, get_response):
        self.get_response = get_response

    def __call__(self, request):
        member_invitation_post = (
            request.method == "POST" and request.path_info == "/api/accounts/members/"
        )
        language = self._get_language(
            request, member_invitation_post=member_invitation_post
        )
        translation.activate(language)
        request.LANGUAGE_CODE = language

        try:
            response = self.get_response(request)
            if member_invitation_post and response.status_code == 201:
                request.session["interface_language"] = language
            response.set_cookie(
                settings.LANGUAGE_COOKIE_NAME,
                self._response_language(request, language),
                samesite="Lax",
            )
            return response
        finally:
            translation.deactivate()

    @staticmethod
    def _response_language(request, language):
        """Language active at the end of this request.

        Login and preference updates activate the new language inside the view (on
        a DRF request wrapper, so request.LANGUAGE_CODE is not visible here). The
        active language is context-local, never shared with another request.
        """
        if not request.user.is_authenticated:
            # Logout flushes the session without activating the anonymous default.
            session_language = request.session.get("interface_language")
            return (
                session_language
                if session_language in dict(settings.LANGUAGES)
                else settings.LANGUAGE_CODE.split("-")[0]
            )
        final_language = translation.get_language()
        return (
            final_language if final_language in dict(settings.LANGUAGES) else language
        )

    def _get_language(self, request, *, member_invitation_post=False):
        if request.user.is_authenticated and (
            member_invitation_post
            or request.path
            in {"/api/measurement-import/inspect/", "/api/measurement-import/preview/"}
            or re.fullmatch(
                r"/api/boxes/[0-9]+/(history|inactive-status-repairs)/preview/",
                request.path,
            )
        ):
            # Diagnostics and invitation validation must not create preferences
            # or persist sessions before the view runs.
            return (
                UserPreference.objects.filter(user=request.user)
                .values_list("interface_language", flat=True)
                .first()
                or settings.LANGUAGE_CODE.split("-")[0]
            )
        if request.user.is_authenticated:
            preference, _created = UserPreference.objects.get_or_create(
                user=request.user
            )
            # This write re-saves the session on every authenticated request,
            # refreshing the two-week expiry. Removing or conditioning it logs
            # active users out two weeks after sign-in.
            request.session["interface_language"] = preference.interface_language
            return preference.interface_language

        session_language = request.session.get("interface_language")
        if session_language in dict(settings.LANGUAGES):
            return session_language

        return settings.LANGUAGE_CODE.split("-")[0]
