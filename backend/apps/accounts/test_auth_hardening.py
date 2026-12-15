"""Security hardening of the public authentication endpoints.

Covers the two audit findings: the password-reset answer must not reveal
account existence through its content or its timing, and failed logins must
throttle the attacking client instead of locking the account remotely.
"""

from datetime import datetime, timedelta, timezone
import itertools
import os
import threading
from unittest.mock import ANY, patch
import uuid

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
from .throttling import (
    _SWEEP_EVERY,
    ThrottlePolicy,
    admit_event,
    commit_event,
    release_and_clear_events,
    release_event,
    reserve_event,
    sweep_expired_rows,
)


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
        # ...and no email was sent while answering: both addresses did the same
        # queue work (one queued delivery each), and the worker resolves the
        # account, so only the existing account receives an email.
        self.assertEqual(len(mail.outbox), 0)
        self.assertEqual(len(submitted), 2)
        self.assertCountEqual(
            [args for _function, args in submitted],
            [("bio@example.org",), ("personne@example.org",)],
        )

        for function, args in submitted:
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
        deliver_password_reset_email(self.user.email)

        self.assertEqual(len(mail.outbox), 1)
        self.assertEqual(mail.outbox[0].to, ["bio@example.org"])
        self.assertIn("/reset-password/", mail.outbox[0].body)

    def test_reset_known_and_unknown_run_the_same_queries(self):
        # Warm-up request so the per-IP throttle row already exists and both
        # measured requests do the same INSERT-or-not work on it.
        self.post_reset("warmup@example.org")

        # The periodic sweep is account-independent but can add queries to
        # either measured request depending on the order of the test suite.
        with (
            patch("apps.accounts.api_views.queue_password_reset_email") as queue,
            patch("apps.accounts.throttling._admission_counter", itertools.count(1)),
        ):
            with CaptureQueriesContext(connection) as known:
                known_response = self.post_reset("bio@example.org")
            with CaptureQueriesContext(connection) as unknown:
                unknown_response = self.post_reset("personne@example.org")

        self.assertEqual(known_response.status_code, 204)
        self.assertEqual(unknown_response.status_code, 204)
        # Known and unknown addresses do the same throttle work and the same
        # number of queries; the account lookup happens on the worker, so no
        # request-path query even touches the user table.
        self.assertEqual(len(known.captured_queries), len(unknown.captured_queries))
        user_table = get_user_model()._meta.db_table
        for captured in (known.captured_queries, unknown.captured_queries):
            self.assertFalse(any(user_table in query["sql"] for query in captured))
        self.assertEqual(queue.call_count, 2)
        self.assertCountEqual(
            [call.args[0] for call in queue.call_args_list],
            ["bio@example.org", "personne@example.org"],
        )

    def test_saturated_queue_answers_503_for_known_and_unknown_alike(self):
        slots = threading.BoundedSemaphore(1)
        slots.acquire()  # the single pending slot is taken
        with (
            patch("apps.accounts.password_emails._pending_slots", slots),
            patch("apps.accounts.password_emails._executor") as executor,
            self.assertLogs("apps.accounts.password_emails", level="WARNING") as logs,
        ):
            known = self.post_reset("bio@example.org")
            unknown = self.post_reset("personne@example.org")

        # Saturation is a uniform temporary unavailability, never a silent drop
        # behind a normal 204, and identical for both addresses.
        self.assertEqual(known.status_code, 503)
        self.assertEqual(unknown.status_code, 503)
        self.assertEqual(known.content, unknown.content)
        self.assertEqual(known["Retry-After"], unknown["Retry-After"])
        executor.submit.assert_not_called()
        self.assertTrue(any("queue full" in line for line in logs.output))
        self.assertFalse(
            any(
                "bio@example.org" in line or "personne@example.org" in line
                for line in logs.output
            )
        )

    def test_queue_recovers_after_saturation(self):
        slots = threading.BoundedSemaphore(1)
        slots.acquire()
        with (
            patch("apps.accounts.password_emails._pending_slots", slots),
            patch("apps.accounts.password_emails._executor") as executor,
        ):
            saturated = self.post_reset("bio@example.org")
            self.assertEqual(saturated.status_code, 503)
            executor.submit.assert_not_called()

            slots.release()  # the worker finished; a pending slot is free again
            recovered = self.post_reset("bio@example.org")

        self.assertEqual(recovered.status_code, 204)
        executor.submit.assert_called_once_with(ANY, "bio@example.org")

    def test_executor_submission_failure_releases_the_slot_and_answers_503(self):
        slots = threading.BoundedSemaphore(1)
        with (
            patch("apps.accounts.password_emails._pending_slots", slots),
            patch("apps.accounts.password_emails._executor") as executor,
            self.assertLogs("apps.accounts.password_emails", level="ERROR") as logs,
        ):
            executor.submit.side_effect = RuntimeError("executor shut down")
            known = self.post_reset("bio@example.org")
            unknown = self.post_reset("personne@example.org")

        self.assertEqual(known.status_code, 503)
        self.assertEqual(unknown.status_code, 503)
        self.assertEqual(known.content, unknown.content)
        # The failed submissions released their slots: the bound is full again.
        self.assertTrue(slots.acquire(blocking=False))
        slots.release()
        # No address leaks into the logs.
        self.assertFalse(
            any(
                "bio@example.org" in line or "personne@example.org" in line
                for line in logs.output
            )
        )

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
            queue_password_reset_email(self.user.email)
            self.assertEqual(len(submitted), 1)
            # The worker delivers the email and releases its slot...
            submitted[0][0](*submitted[0][1])
            self.assertEqual(len(mail.outbox), 1)
            # ...so the next reset email can be queued again.
            queue_password_reset_email(self.user.email)
            self.assertEqual(len(submitted), 2)

    @override_settings(
        AUTH_RESET_IP_MAX_REQUESTS=2,
        AUTH_RESET_IP_WINDOW_SECONDS=900,
        AUTH_RESET_IP_BLOCK_SECONDS=900,
        AUTH_RESET_ACCOUNT_MAX_REQUESTS=100,
        AUTH_RESET_ACCOUNT_WINDOW_SECONDS=3600,
        AUTH_RESET_ACCOUNT_BLOCK_SECONDS=3600,
    )
    def test_blocked_ip_cannot_create_reset_address_rows(self):
        self.assertEqual(self.post_reset("premiere@example.org").status_code, 204)
        # The second request trips the IP block and is refused before the
        # per-address scope is touched.
        response = self.post_reset("seconde@example.org")
        self.assertEqual(response.status_code, 429)
        self.assertEqual(
            AuthenticationThrottle.objects.filter(
                scope="password_reset_account"
            ).count(),
            1,
        )

        for index in range(20):
            response = self.post_reset(f"sonde{index}@example.org")
            self.assertEqual(response.status_code, 429)
        self.assertEqual(
            AuthenticationThrottle.objects.filter(
                scope="password_reset_account"
            ).count(),
            1,
        )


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
        # The failed attempt reaching the limit trips the block and is itself
        # refused with 429...
        response = self.post_login(self.user.email, "wrong-password", **attacker)
        self.assertEqual(response.status_code, 429)
        self.assertIn("Retry-After", response)

        # ...so even the correct password is refused while the client key is
        # blocked...
        response = self.post_login(self.user.email, "secret", **attacker)
        self.assertEqual(response.status_code, 429)

        # ...but the real user signs in from another client.
        response = self.post_login(
            self.user.email, "secret", REMOTE_ADDR="198.51.100.7"
        )
        self.assertEqual(response.status_code, 200)

    @override_settings(
        AUTH_LOGIN_IP_MAX_FAILURES=3,
        AUTH_LOGIN_IP_WINDOW_SECONDS=900,
        AUTH_LOGIN_IP_BLOCK_SECONDS=900,
        AUTH_LOGIN_IP_MAX_BLOCK_SECONDS=3600,
    )
    def test_successful_logins_do_not_consume_the_shared_ip_budget(self):
        # Five valid sign-ins from one shared IP stay admitted even though the
        # IP limit is 3: successes only hold a temporary reservation.
        for _attempt in range(5):
            response = self.post_login(self.user.email, "secret")
            self.assertEqual(response.status_code, 200)

        # One real failure afterwards is a plain 400, not a block.
        response = self.post_login(self.user.email, "wrong-password")
        self.assertEqual(response.status_code, 400)
        throttle = AuthenticationThrottle.objects.get(scope="login_ip")
        self.assertEqual(throttle.event_count, 1)
        self.assertEqual(throttle.reserved_count, 0)
        self.assertIsNone(throttle.blocked_until)

    @override_settings(
        AUTH_LOGIN_IP_MAX_FAILURES=3,
        AUTH_LOGIN_IP_WINDOW_SECONDS=900,
        AUTH_LOGIN_IP_BLOCK_SECONDS=900,
        AUTH_LOGIN_IP_MAX_BLOCK_SECONDS=3600,
    )
    def test_successful_login_keeps_other_users_failures_on_the_shared_ip(self):
        user_model = get_user_model()
        other = user_model.objects.create_user(
            username="autre",
            email="autre@example.org",
            password="secret",
        )
        self.assertEqual(
            self.post_login(self.user.email, "wrong-password").status_code, 400
        )
        self.assertEqual(
            self.post_login(self.user.email, "wrong-password").status_code, 400
        )
        throttle = AuthenticationThrottle.objects.get(scope="login_ip")
        self.assertEqual(throttle.event_count, 2)

        # Another user's successful login neither consumes nor resets the
        # shared-IP failure budget.
        self.assertEqual(self.post_login(other.email, "secret").status_code, 200)
        throttle.refresh_from_db()
        self.assertEqual(throttle.event_count, 2)
        self.assertEqual(throttle.reserved_count, 0)

        # The next failure trips the shared-IP block.
        response = self.post_login(self.user.email, "wrong-password")
        self.assertEqual(response.status_code, 429)

    @override_settings(
        AUTH_LOGIN_IP_MAX_FAILURES=3,
        AUTH_LOGIN_IP_WINDOW_SECONDS=900,
        AUTH_LOGIN_IP_BLOCK_SECONDS=900,
        AUTH_LOGIN_IP_MAX_BLOCK_SECONDS=3600,
        AUTH_LOGIN_CLIENT_MAX_FAILURES=100,
        AUTH_LOGIN_CLIENT_WINDOW_SECONDS=900,
        AUTH_LOGIN_CLIENT_BLOCK_SECONDS=900,
        AUTH_LOGIN_CLIENT_MAX_BLOCK_SECONDS=86400,
    )
    def test_blocked_ip_cannot_create_login_identifier_rows(self):
        attacker = {"REMOTE_ADDR": "203.0.113.9"}
        for _attempt in range(2):
            self.assertEqual(
                self.post_login(
                    self.user.email, "wrong-password", **attacker
                ).status_code,
                400,
            )
        response = self.post_login(self.user.email, "wrong-password", **attacker)
        self.assertEqual(response.status_code, 429)

        self.assertEqual(
            AuthenticationThrottle.objects.filter(scope="login_ip").count(), 1
        )
        before = AuthenticationThrottle.objects.filter(
            scope="login_client_account"
        ).count()

        # A blocked IP hammering many distinct identifiers gets 429 before the
        # per-identifier scope is touched: no new rows are created.
        for index in range(20):
            response = self.post_login(
                f"sonde{index}@example.org", "wrong-password", **attacker
            )
            self.assertEqual(response.status_code, 429)
        self.assertEqual(
            AuthenticationThrottle.objects.filter(scope="login_client_account").count(),
            before,
        )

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
    def test_raw_insert_without_the_new_columns_uses_the_database_defaults(self):
        # Old workers keep running between migrate and deploy: their INSERTs
        # omit block_count and reserved_count, so both columns must carry a
        # database-level default.
        with connection.cursor() as cursor:
            # Old code knows every column except the new ones: its INSERTs
            # omit only those.
            now = datetime(2026, 11, 30, 12, 0, tzinfo=timezone.utc)
            cursor.execute(
                "INSERT INTO accounts_authenticationthrottle "
                "(scope, key_hash, event_count, window_started_at, updated_at) "
                "VALUES (%s, %s, %s, %s, %s)",
                ["login_ip", "raw-insert", 1, now, now],
            )
            cursor.execute(
                "SELECT block_count, reserved_count FROM accounts_authenticationthrottle "
                "WHERE scope = %s AND key_hash = %s",
                ["login_ip", "raw-insert"],
            )
            self.assertEqual(cursor.fetchone(), (0, 0))


class ThrottleRetentionTests(TestCase):
    """Expired throttle rows are swept; active blocks and backoff memory stay."""

    POLICY = ThrottlePolicy(
        max_events=5,
        window=timedelta(minutes=15),
        block_for=timedelta(minutes=15),
    )

    def _row(self, *, blocked_until, block_count=0, event_count=1, age_minutes=5):
        now = datetime(2026, 11, 30, 12, 0, tzinfo=timezone.utc)
        return AuthenticationThrottle.objects.create(
            scope="login_ip",
            key_hash=uuid.uuid4().hex,
            event_count=event_count,
            block_count=block_count,
            blocked_until=blocked_until,
            window_started_at=now - timedelta(minutes=age_minutes),
        )

    def test_sweep_deletes_only_fully_expired_rows(self):
        now = datetime(2026, 11, 30, 12, 0, tzinfo=timezone.utc)
        active_block = self._row(blocked_until=now + timedelta(minutes=5))
        expired_block_with_backoff = self._row(
            blocked_until=now - timedelta(minutes=5), block_count=1
        )
        cooled_down_block = self._row(
            blocked_until=now - timedelta(minutes=20), block_count=2, age_minutes=30
        )
        live_window = self._row(blocked_until=None, event_count=3)
        self._row(blocked_until=None, event_count=2, age_minutes=20)
        backoff_memory = self._row(
            blocked_until=None, block_count=1, event_count=0, age_minutes=20
        )

        deleted, _ = sweep_expired_rows("login_ip", self.POLICY, now)

        self.assertEqual(deleted, 2)
        remaining = set(AuthenticationThrottle.objects.values_list("pk", flat=True))
        self.assertEqual(
            remaining,
            {
                active_block.pk,
                expired_block_with_backoff.pk,
                live_window.pk,
                backoff_memory.pk,
            },
        )
        self.assertFalse(
            AuthenticationThrottle.objects.filter(pk=cooled_down_block.pk).exists()
        )

    def test_admissions_sweep_periodically(self):
        stale = self._row(blocked_until=None, event_count=2, age_minutes=20)
        # Move the shared counter onto a multiple of _SWEEP_EVERY so the next
        # admission triggers the sweep, without lowering _SWEEP_EVERY itself.
        with patch(
            "apps.accounts.throttling._admission_counter", itertools.count(_SWEEP_EVERY)
        ):
            admit_event("login_ip", "fresh-key", self.POLICY)
        self.assertFalse(AuthenticationThrottle.objects.filter(pk=stale.pk).exists())

    def test_one_triggered_sweep_covers_every_scope(self):
        now = datetime.now(tz=timezone.utc)
        stale_ip = self._row(blocked_until=None, event_count=2, age_minutes=20)
        stale_client = AuthenticationThrottle.objects.create(
            scope="login_client_account",
            key_hash=uuid.uuid4().hex,
            event_count=1,
            window_started_at=now - timedelta(minutes=20),
        )
        # An active block in another scope must survive the sweep.
        active_reset_block = AuthenticationThrottle.objects.create(
            scope="password_reset_account",
            key_hash=uuid.uuid4().hex,
            event_count=3,
            block_count=1,
            blocked_until=now + timedelta(minutes=5),
            window_started_at=now - timedelta(minutes=5),
        )

        with patch(
            "apps.accounts.throttling._admission_counter", itertools.count(_SWEEP_EVERY)
        ):
            # A single admission in the IP scope triggers the sweep.
            admit_event("login_ip", "fresh-key", self.POLICY)

        self.assertFalse(AuthenticationThrottle.objects.filter(pk=stale_ip.pk).exists())
        self.assertFalse(
            AuthenticationThrottle.objects.filter(pk=stale_client.pk).exists()
        )
        self.assertTrue(
            AuthenticationThrottle.objects.filter(pk=active_reset_block.pk).exists()
        )


class ThrottleReservationTests(TestCase):
    """In-flight reservations count against the admission budget."""

    POLICY = ThrottlePolicy(
        max_events=2,
        window=timedelta(minutes=15),
        block_for=timedelta(minutes=15),
    )

    def test_reservations_count_against_the_budget(self):
        self.assertEqual(reserve_event("login_ip", "10.0.0.1", self.POLICY), 0)
        self.assertEqual(reserve_event("login_ip", "10.0.0.1", self.POLICY), 0)
        # The budget (event_count + reserved_count) is now exhausted: the
        # next admission is refused without taking a reservation.
        retry = reserve_event("login_ip", "10.0.0.1", self.POLICY)
        self.assertGreater(retry, 0)
        throttle = AuthenticationThrottle.objects.get(scope="login_ip")
        self.assertEqual(throttle.reserved_count, 2)
        self.assertEqual(throttle.event_count, 0)

        # Releasing one reservation frees budget for one more admission.
        release_event("login_ip", "10.0.0.1")
        self.assertEqual(reserve_event("login_ip", "10.0.0.1", self.POLICY), 0)
        throttle.refresh_from_db()
        self.assertEqual(throttle.reserved_count, 2)

    def test_success_releases_only_its_own_reservation(self):
        # Two requests hold reservations on the same key (budget 2 exhausted).
        self.assertEqual(reserve_event("login_client_account", "key", self.POLICY), 0)
        self.assertEqual(reserve_event("login_client_account", "key", self.POLICY), 0)
        self.assertGreater(reserve_event("login_client_account", "key", self.POLICY), 0)

        # The first request succeeds: its own reservation is released and the
        # committed failure state is reset, but the second request's
        # reservation survives — the budget is still spent.
        release_and_clear_events("login_client_account", "key")
        throttle = AuthenticationThrottle.objects.get(scope="login_client_account")
        self.assertEqual(throttle.reserved_count, 1)
        self.assertEqual(throttle.event_count, 0)
        self.assertEqual(throttle.block_count, 0)
        self.assertIsNone(throttle.blocked_until)
        # ...so one more admission fits the budget, and no more.
        self.assertEqual(reserve_event("login_client_account", "key", self.POLICY), 0)
        self.assertGreater(reserve_event("login_client_account", "key", self.POLICY), 0)
        throttle.refresh_from_db()
        self.assertEqual(throttle.reserved_count, 2)

        # The second request fails: its reservation becomes a committed
        # failure, and every reservation is accounted for at the end.
        self.assertEqual(commit_event("login_client_account", "key", self.POLICY), 0)
        throttle.refresh_from_db()
        self.assertEqual(throttle.reserved_count, 1)
        self.assertEqual(throttle.event_count, 1)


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
