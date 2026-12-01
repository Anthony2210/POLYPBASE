"""Security hardening of the public authentication endpoints.

Covers the two audit findings: the password-reset answer must not reveal
account existence through its content or its timing, and failed logins must
throttle the attacking client instead of locking the account remotely.
"""

from datetime import datetime, timedelta, timezone
import os
import threading
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.core import mail
from django.db import connection
from django.test import SimpleTestCase, TestCase, override_settings
from django.test.utils import CaptureQueriesContext
from django.urls import reverse

from apps.audit.models import AuditLog

from .checks import check_legacy_login_account_variables
from .models import AuthenticationThrottle
from .password_emails import deliver_password_reset_email, queue_password_reset_email


@override_settings(
    EMAIL_BACKEND="django.core.mail.backends.locmem.EmailBackend",
    EMAIL_DELIVERY_ENABLED=True,
    DEFAULT_FROM_EMAIL="Polypbase <noreply@polypbase.org>",
)
class PasswordResetDeliveryTests(TestCase):
    """The reset email must leave the request path, not the answer."""

    def setUp(self):
        user_model = get_user_model()
        self.user = user_model.objects.create_user(
            username="biologiste",
            email="bio@example.org",
            password="ancien-mot-de-passe",
        )
        self.url = reverse("api_password_reset_request")

    def post_reset(self, email):
        return self.client.post(
            self.url,
            data={"email": email},
            content_type="application/json",
        )

    def test_reset_answers_without_waiting_for_the_email(self):
        submitted = []

        class RecordingExecutor:
            def submit(self, function, *args):
                submitted.append((function, args))

        with patch("apps.accounts.password_emails._executor", RecordingExecutor()):
            known = self.post_reset("bio@example.org")
            unknown = self.post_reset("personne@example.org")

        # Same status and same body for an existing and an unknown address...
        self.assertEqual(known.status_code, 204)
        self.assertEqual(unknown.status_code, 204)
        self.assertEqual(known.content, unknown.content)
        # ...and no email was sent while answering: exactly one queued
        # delivery, for the existing account only.
        self.assertEqual(len(mail.outbox), 0)
        self.assertEqual(len(submitted), 1)
        function, args = submitted[0]
        self.assertEqual(args, (self.user.pk,))

        function(*args)
        self.assertEqual(len(mail.outbox), 1)
        self.assertEqual(mail.outbox[0].to, ["bio@example.org"])
        self.assertIn("/reset-password/", mail.outbox[0].body)

    def test_nothing_is_queued_when_email_delivery_is_disabled(self):
        with (
            override_settings(EMAIL_DELIVERY_ENABLED=False),
            patch("apps.accounts.password_emails._executor") as executor,
        ):
            response = self.post_reset("bio@example.org")

        self.assertEqual(response.status_code, 204)
        executor.submit.assert_not_called()
        self.assertEqual(len(mail.outbox), 0)

    def test_queued_delivery_sends_the_reset_link(self):
        deliver_password_reset_email(self.user.pk)

        self.assertEqual(len(mail.outbox), 1)
        self.assertEqual(mail.outbox[0].to, ["bio@example.org"])
        self.assertIn("/reset-password/", mail.outbox[0].body)

    def test_reset_known_and_unknown_run_the_same_queries(self):
        # Warm-up request so the per-IP throttle row already exists and both
        # measured requests do the same INSERT-or-not work on it.
        self.post_reset("warmup@example.org")

        with patch("apps.accounts.api_views.queue_password_reset_email") as queue:
            with CaptureQueriesContext(connection) as known:
                known_response = self.post_reset("bio@example.org")
            with CaptureQueriesContext(connection) as unknown:
                unknown_response = self.post_reset("personne@example.org")

        self.assertEqual(known_response.status_code, 204)
        self.assertEqual(unknown_response.status_code, 204)
        # Known and unknown addresses do the same throttle work and the same
        # number of queries; only the email queueing differs.
        self.assertEqual(len(known.captured_queries), len(unknown.captured_queries))
        self.assertEqual(queue.call_count, 1)
        queue.assert_called_once_with(self.user.pk)

    def test_full_queue_drops_the_email_and_keeps_the_answer(self):
        slots = threading.BoundedSemaphore(1)
        slots.acquire()  # the single pending slot is taken
        with (
            patch("apps.accounts.password_emails._pending_slots", slots),
            patch("apps.accounts.password_emails._executor") as executor,
            self.assertLogs("apps.accounts.password_emails", level="WARNING") as logs,
        ):
            response = self.post_reset("bio@example.org")

        # The HTTP answer is unchanged; the email is dropped and the warning
        # carries no address.
        self.assertEqual(response.status_code, 204)
        executor.submit.assert_not_called()
        self.assertTrue(any("queue full" in line for line in logs.output))
        self.assertFalse(any("bio@example.org" in line for line in logs.output))

    def test_delivery_releases_the_pending_slot(self):
        submitted = []

        class RecordingExecutor:
            def submit(self, function, *args):
                submitted.append((function, args))

        slots = threading.BoundedSemaphore(1)
        with (
            patch("apps.accounts.password_emails._pending_slots", slots),
            patch("apps.accounts.password_emails._executor", RecordingExecutor()),
        ):
            queue_password_reset_email(self.user.pk)
            self.assertEqual(len(submitted), 1)
            # The worker delivers the email and releases its slot...
            submitted[0][0](*submitted[0][1])
            self.assertEqual(len(mail.outbox), 1)
            # ...so the next reset email can be queued again.
            queue_password_reset_email(self.user.pk)
            self.assertEqual(len(submitted), 2)


class SessionLoginHardeningTests(TestCase):
    def setUp(self):
        user_model = get_user_model()
        self.user = user_model.objects.create_user(
            username="tech",
            email="tech@example.org",
            password="secret",
        )
        self.login_url = reverse("api_session_login")

    def post_login(self, email, password, **extra):
        return self.client.post(
            self.login_url,
            data={"email": email, "password": password},
            **extra,
        )

    @override_settings(
        AUTH_LOGIN_CLIENT_MAX_FAILURES=3,
        AUTH_LOGIN_CLIENT_WINDOW_SECONDS=900,
        AUTH_LOGIN_CLIENT_BLOCK_SECONDS=900,
        AUTH_LOGIN_CLIENT_MAX_BLOCK_SECONDS=86400,
    )
    def test_account_stays_reachable_when_another_client_hammers_it(self):
        attacker = {"REMOTE_ADDR": "203.0.113.9"}
        self.assertEqual(
            self.post_login(self.user.email, "wrong-password", **attacker).status_code,
            400,
        )
        self.assertEqual(
            self.post_login(self.user.email, "wrong-password", **attacker).status_code,
            400,
        )
        # The attempt reaching the limit is itself refused with 429, even with
        # the correct password...
        response = self.post_login(self.user.email, "secret", **attacker)
        self.assertEqual(response.status_code, 429)
        self.assertIn("Retry-After", response)

        # ...but the real user signs in from another client.
        response = self.post_login(
            self.user.email, "secret", REMOTE_ADDR="198.51.100.7"
        )
        self.assertEqual(response.status_code, 200)

    @override_settings(
        AUTH_LOGIN_IP_MAX_FAILURES=100,
        AUTH_LOGIN_CLIENT_MAX_FAILURES=5,
        AUTH_LOGIN_CLIENT_WINDOW_SECONDS=900,
        AUTH_LOGIN_CLIENT_BLOCK_SECONDS=900,
        AUTH_LOGIN_CLIENT_MAX_BLOCK_SECONDS=86400,
    )
    def test_known_and_unknown_addresses_get_identical_response_sequences(self):
        start = datetime(2026, 11, 30, 12, 0, tzinfo=timezone.utc)
        with patch("django.utils.timezone.now", return_value=start):
            known = [
                self.post_login(self.user.email, "wrong-password")
                for _attempt in range(6)
            ]
            unknown = [
                self.post_login("personne@example.org", "wrong-password")
                for _attempt in range(6)
            ]

        def sequence(responses):
            return [(r.status_code, r.content, dict(r.headers)) for r in responses]

        # Six failures from the same IP on a known and on an unknown address
        # produce the same statuses, bodies and headers (including Retry-After).
        self.assertEqual(sequence(known), sequence(unknown))
        self.assertEqual(
            [r.status_code for r in known],
            [400, 400, 400, 400, 429, 429],
        )

    @override_settings(
        AUTH_LOGIN_CLIENT_MAX_FAILURES=2,
        AUTH_LOGIN_CLIENT_WINDOW_SECONDS=900,
        AUTH_LOGIN_CLIENT_BLOCK_SECONDS=60,
        AUTH_LOGIN_CLIENT_MAX_BLOCK_SECONDS=240,
    )
    def test_repeated_blocks_back_off_exponentially(self):
        start = datetime(2026, 11, 30, 12, 0, tzinfo=timezone.utc)
        with patch("django.utils.timezone.now", return_value=start):
            self.assertEqual(
                self.post_login(self.user.email, "wrong-password").status_code,
                400,
            )
            response = self.post_login(self.user.email, "wrong-password")

        self.assertEqual(response.status_code, 429)
        self.assertEqual(int(response["Retry-After"]), 60)
        throttle = AuthenticationThrottle.objects.get(scope="login_client_account")
        self.assertEqual(throttle.block_count, 1)

        later = start + timedelta(seconds=61)
        with patch("django.utils.timezone.now", return_value=later):
            self.assertEqual(
                self.post_login(self.user.email, "wrong-password").status_code,
                400,
            )
            response = self.post_login(self.user.email, "wrong-password")

        # The block expired, so attempts are accepted again, but the second
        # block is doubled: the backoff survived the expired block.
        self.assertEqual(response.status_code, 429)
        self.assertEqual(int(response["Retry-After"]), 120)
        throttle = AuthenticationThrottle.objects.get(scope="login_client_account")
        self.assertEqual(throttle.block_count, 2)

    def test_failed_login_is_audited_and_logged_without_the_password(self):
        with self.assertLogs("apps.accounts.api_views", level="WARNING") as logs:
            response = self.post_login(self.user.email, "wrong-password")

        self.assertEqual(response.status_code, 400)
        entry = AuditLog.objects.get(action=AuditLog.Action.LOGIN)
        self.assertEqual(entry.user, self.user)
        self.assertEqual(entry.object_type, "account")
        self.assertEqual(entry.object_id, self.user.get_username())
        self.assertEqual(entry.description, "Failed login attempt")
        self.assertEqual(entry.metadata["client_ip"], "127.0.0.1")
        self.assertTrue(any("Failed login attempt" in line for line in logs.output))
        self.assertFalse(any("wrong-password" in line for line in logs.output))

    def test_failed_login_for_an_unknown_address_is_audited_too(self):
        with self.assertLogs("apps.accounts.api_views", level="WARNING"):
            response = self.post_login("personne@example.org", "wrong-password")

        self.assertEqual(response.status_code, 400)
        entry = AuditLog.objects.get(action=AuditLog.Action.LOGIN)
        self.assertIsNone(entry.user)
        self.assertEqual(entry.object_type, "account")
        self.assertEqual(entry.metadata["client_ip"], "127.0.0.1")
        # Probing an unknown address still does the per-client throttle work,
        # keyed by the submitted address itself.
        self.assertTrue(
            AuthenticationThrottle.objects.filter(scope="login_client_account").exists()
        )


class ThrottleMigrationTests(TestCase):
    def test_raw_insert_without_block_count_uses_the_database_default(self):
        # Old workers keep running between migrate and deploy: their INSERTs
        # omit block_count, so the column must carry a database-level default.
        with connection.cursor() as cursor:
            # Old code knows every column except block_count: its INSERTs
            # omit only the new column.
            now = datetime(2026, 11, 30, 12, 0, tzinfo=timezone.utc)
            cursor.execute(
                "INSERT INTO accounts_authenticationthrottle "
                "(scope, key_hash, event_count, window_started_at, updated_at) "
                "VALUES (%s, %s, %s, %s, %s)",
                ["login_ip", "raw-insert", 1, now, now],
            )
            cursor.execute(
                "SELECT block_count FROM accounts_authenticationthrottle "
                "WHERE scope = %s AND key_hash = %s",
                ["login_ip", "raw-insert"],
            )
            self.assertEqual(cursor.fetchone()[0], 0)


class LegacyLoginVariableCheckTests(SimpleTestCase):
    def test_legacy_login_account_variable_warns(self):
        with patch.dict(os.environ, {"AUTH_LOGIN_ACCOUNT_MAX_FAILURES": "20"}):
            warnings = check_legacy_login_account_variables(None)

        self.assertEqual(len(warnings), 1)
        self.assertEqual(warnings[0].id, "accounts.W001")
        self.assertIn("AUTH_LOGIN_ACCOUNT_MAX_FAILURES", str(warnings[0].msg))

    def test_no_legacy_variable_no_warning(self):
        cleaned = {
            key: value
            for key, value in os.environ.items()
            if not key.startswith("AUTH_LOGIN_ACCOUNT_")
        }
        with patch.dict(os.environ, cleaned, clear=True):
            self.assertEqual(check_legacy_login_account_variables(None), [])
