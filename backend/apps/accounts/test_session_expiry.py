from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import patch

from django.conf import settings
from django.contrib.auth import get_user_model
from django.contrib.sessions.models import Session
from django.test import TestCase
from django.urls import reverse


class SlidingSessionExpiryTests(TestCase):
    def setUp(self):
        self.user = get_user_model().objects.create_user(
            username="session-user",
            email="session-user@example.org",
            password="secret",
        )
        self.client.force_login(self.user)
        self.session_key = self.client.cookies[settings.SESSION_COOKIE_NAME].value

    def test_authenticated_requests_save_session_and_extend_expiry(self):
        clock = [datetime.now(timezone.utc)]
        session_clock = SimpleNamespace(now=lambda: clock[0])

        # Replace only the session base module's clock; authentication keeps the
        # real django.utils.timezone module and its current time.
        with patch("django.contrib.sessions.backends.base.timezone", session_clock):
            first_response = self.client.get(reverse("api_profile"))
            self.assertEqual(first_response.status_code, 200)

            session = Session.objects.get(session_key=self.session_key)
            first_expiry = session.expire_date
            self.assertEqual(
                first_expiry,
                clock[0] + timedelta(seconds=settings.SESSION_COOKIE_AGE),
            )
            self.assertEqual(session.get_decoded()["interface_language"], "fr")

            clock[0] += timedelta(days=1)
            second_response = self.client.get(reverse("api_profile"))
            self.assertEqual(second_response.status_code, 200)

            session.refresh_from_db()
            self.assertEqual(
                session.expire_date,
                clock[0] + timedelta(seconds=settings.SESSION_COOKIE_AGE),
            )
            self.assertGreater(session.expire_date, first_expiry)
