from datetime import timedelta
from unittest.mock import patch

from django.conf import settings
from django.contrib.auth import get_user_model
from django.test import TestCase
from django.urls import reverse
from django.utils import timezone

from .models import AccountSession
from .session_metadata import classify_device


class AccountSessionMetadataTests(TestCase):
    def setUp(self):
        self.user = get_user_model().objects.create_user(
            username="profile-user",
            email="profile@example.org",
            password="test-password",
        )

    def test_sign_in_records_coarse_metadata_and_logout_removes_it(self):
        response = self.client.post(
            reverse("api_session_login"),
            {"email": self.user.email, "password": "test-password"},
            content_type="application/json",
            HTTP_USER_AGENT="Mozilla/5.0 (Windows NT 10.0) Chrome/133 Edg/133",
        )
        self.assertEqual(response.status_code, 200)
        tracked = AccountSession.objects.get(user=self.user)
        self.assertEqual(
            (tracked.device, tracked.browser, tracked.os),
            ("desktop", "Edge", "Windows"),
        )
        self.assertEqual(
            tracked.session_id, self.client.cookies[settings.SESSION_COOKIE_NAME].value
        )
        self.assertIsNotNone(tracked.signed_in_at)
        self.assertGreaterEqual(tracked.last_activity_at, tracked.signed_in_at)
        self.assertEqual(
            self.client.post(reverse("api_session_logout")).status_code, 204
        )
        self.assertFalse(AccountSession.objects.exists())

    def test_activity_is_throttled_without_changing_sliding_expiry(self):
        self.client.force_login(self.user)
        now = timezone.now()
        for minutes in (0, 1, 5):
            with patch(
                "apps.accounts.middleware.timezone.now",
                return_value=now + timedelta(minutes=minutes),
            ):
                self.assertEqual(
                    self.client.get(reverse("api_profile")).status_code, 200
                )
            tracked = AccountSession.objects.get(user=self.user)
            self.assertEqual(
                tracked.last_activity_at,
                now + timedelta(minutes=5 if minutes == 5 else 0),
            )

    def test_unrecognized_agent_does_not_store_arbitrary_text(self):
        self.assertEqual(
            classify_device("synthetic private text"), ("unknown", None, None)
        )
        self.assertEqual(
            classify_device("Android Chrome/133"), ("tablet", "Chrome", "Android")
        )
        self.assertEqual(
            classify_device("iPhone Mobile Safari/604"), ("phone", "Safari", "iOS")
        )
