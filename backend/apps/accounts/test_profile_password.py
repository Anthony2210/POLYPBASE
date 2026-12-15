from datetime import datetime, timedelta
from unittest.mock import patch

from django.conf import settings
from django.contrib.auth import get_user_model
from django.contrib.auth.tokens import default_token_generator
from django.contrib.sessions.models import Session
from django.test import Client, TestCase, override_settings
from django.urls import reverse
from django.utils.http import urlsafe_base64_encode

from apps.audit.models import AuditLog


@override_settings(EMAIL_DELIVERY_ENABLED=True)
class ProfilePasswordTests(TestCase):
    def setUp(self):
        users = get_user_model().objects
        self.user = users.create_user("profile", "profile@example.org", "test-password")
        self.other = users.create_user("other", "other@example.org", "test-password")
        self.link_url = reverse("api_profile_password_link")
        self.client.force_login(self.user)

    def test_only_account_email_is_queued_and_public_throttle_is_shared(self):
        with (
            self.settings(AUTH_RESET_ACCOUNT_MAX_REQUESTS=2),
            patch(
                "apps.accounts.api_views.queue_password_reset_email", return_value=True
            ) as queue,
        ):
            self.assertEqual(
                self.client.post(
                    self.link_url, {"email": self.other.email}
                ).status_code,
                204,
            )
            queue.assert_called_once_with(self.user.email, account_id=self.user.pk)
            self.assert_security_audit("password_link_requested")
            self.assertEqual(
                Client()
                .post(reverse("api_password_reset_request"), {"email": self.user.email})
                .status_code,
                429,
            )
            self.assertEqual(queue.call_count, 1)

    def test_profile_link_requires_a_session_and_csrf(self):
        client = Client(enforce_csrf_checks=True)
        self.assertEqual(client.post(self.link_url).status_code, 403)
        client.force_login(self.user)
        self.assertEqual(client.post(self.link_url).status_code, 403)

    def test_audit_failure_does_not_turn_accepted_link_request_into_error(self):
        with (
            patch(
                "apps.accounts.api_views.queue_password_reset_email", return_value=True
            ) as queue,
            patch(
                "apps.audit.writer.AuditLog.objects.create",
                side_effect=RuntimeError("audit unavailable"),
            ),
            self.assertLogs("apps.accounts.api_views", level="ERROR") as logs,
        ):
            response = self.client.post(self.link_url)

        self.assertEqual(response.status_code, 204)
        queue.assert_called_once_with(self.user.email, account_id=self.user.pk)
        self.assertTrue(
            any(
                "Accepted password-link audit write failed" in line
                for line in logs.output
            )
        )

    def test_unavailable_link_requests_do_not_claim_success(self):
        with patch(
            "apps.accounts.api_views.queue_password_reset_email", return_value=False
        ):
            response = self.client.post(self.link_url)
        self.assertEqual(response.status_code, 503)
        self.assertEqual(response["Retry-After"], "60")
        with self.settings(EMAIL_DELIVERY_ENABLED=False):
            self.assertEqual(self.client.post(self.link_url).status_code, 503)
        self.assertFalse(
            AuditLog.objects.filter(user=self.user, object_type="account").exists()
        )

    def confirm(self, client, token):
        return client.post(
            reverse("api_password_reset_confirm"),
            {
                "uid": urlsafe_base64_encode(str(self.user.pk).encode()),
                "token": token,
                "password": "completely-new-test-password",
            },
        )

    def test_change_rotates_current_session_closes_other_sessions_and_consumes_token(
        self,
    ):
        previous_key = self.client.session.session_key
        tracked = Client()
        tracked.force_login(self.user)
        self.assertEqual(tracked.get(reverse("api_profile")).status_code, 200)
        legacy = Client()
        legacy.force_login(self.user)
        legacy_key = legacy.session.session_key
        tracked_key = tracked.session.session_key
        unrelated = Client()
        unrelated.force_login(self.other)
        self.user.refresh_from_db()
        token = default_token_generator.make_token(self.user)

        self.assertEqual(self.confirm(self.client, token).status_code, 204)
        self.assertNotEqual(self.client.session.session_key, previous_key)
        self.assertFalse(
            Session.objects.filter(
                pk__in=[previous_key, tracked_key, legacy_key]
            ).exists()
        )
        self.assertEqual(self.client.get(reverse("api_profile")).status_code, 200)
        self.assertEqual(unrelated.get(reverse("api_profile")).status_code, 200)
        self.assertEqual(self.confirm(Client(), token).status_code, 400)
        self.assert_security_audit("password_reset")

    def assert_security_audit(self, code):
        audit = AuditLog.objects.get(user=self.user, object_type="account")
        self.assertIsNone(audit.organization_id)
        self.assertEqual(audit.object_id, "")
        self.assertEqual(
            audit.metadata,
            {"catalogue_action": {"code": code, "fact_schema_version": 1, "facts": {}}},
        )

    def test_expired_token_is_rejected_without_closing_sessions(self):
        with patch.object(
            default_token_generator,
            "_now",
            return_value=datetime.now()
            - timedelta(seconds=settings.PASSWORD_RESET_TIMEOUT + 1),
        ):
            token = default_token_generator.make_token(self.user)
        self.assertEqual(self.confirm(Client(), token).status_code, 400)
        self.assertEqual(self.client.get(reverse("api_profile")).status_code, 200)

    def test_link_does_not_sign_anonymous_browser_in(self):
        self.user.refresh_from_db()
        client = Client()
        self.assertEqual(
            self.confirm(
                client, default_token_generator.make_token(self.user)
            ).status_code,
            204,
        )
        self.assertEqual(client.get(reverse("api_profile")).status_code, 403)
        self.assertEqual(self.client.get(reverse("api_profile")).status_code, 403)
