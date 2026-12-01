"""PostgreSQL evidence that throttle admission is atomic under real parallel connections.

Skipped on SQLite, which proves nothing about PostgreSQL row locks. Run only
against a disposable local cluster (see `config.test_settings` with
POLYPBASE_TEST_POSTGRES=1), never a shared one.
"""

from concurrent.futures import ThreadPoolExecutor
import threading
from unittest import skipUnless
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.db import connection, connections
from django.db.migrations.executor import MigrationExecutor
from django.test import Client, TransactionTestCase, override_settings
from django.urls import reverse
from django.utils import timezone

from apps.accounts import api_views

from .models import AuthenticationThrottle

WAIT = 20
ATTACKER_IP = "203.0.113.9"
CONCURRENCY = 10


def _in_thread(function):
    """Run in a worker with its own connection; return the response."""

    def run():
        try:
            return function()
        finally:
            connections.close_all()

    return run


@skipUnless(connection.vendor == "postgresql", "Requires PostgreSQL row locks.")
class ThrottleAdmissionConcurrencyTests(TransactionTestCase):
    """One barrier-released burst per test: the row lock must serialize admission."""

    def setUp(self):
        user_model = get_user_model()
        self.user = user_model.objects.create_user(
            username="tech",
            email="tech@example.org",
            password="secret",
        )
        self.reset_user = user_model.objects.create_user(
            username="biologiste",
            email="bio@example.org",
            password="ancien-mot-de-passe",
        )
        self.login_url = reverse("api_session_login")
        self.reset_url = reverse("api_password_reset_request")
        self.pool = ThreadPoolExecutor(max_workers=CONCURRENCY)
        self.addCleanup(self.pool.shutdown, wait=True)

    def _burst(self, make_requests):
        """Run each request factory in its own thread, all released at once."""
        count = len(make_requests)
        barrier = threading.Barrier(count)
        original_get_client_ip = api_views.get_client_ip

        def synchronized_get_client_ip(request):
            barrier.wait(WAIT)
            return original_get_client_ip(request)

        with patch("apps.accounts.api_views.get_client_ip", synchronized_get_client_ip):
            futures = [
                self.pool.submit(_in_thread(make_request))
                for make_request in make_requests
            ]
            return [future.result(WAIT) for future in futures]

    @override_settings(
        AUTH_LOGIN_IP_MAX_FAILURES=100,
        AUTH_LOGIN_CLIENT_MAX_FAILURES=5,
        AUTH_LOGIN_CLIENT_WINDOW_SECONDS=900,
        AUTH_LOGIN_CLIENT_BLOCK_SECONDS=900,
        AUTH_LOGIN_CLIENT_MAX_BLOCK_SECONDS=86400,
    )
    def test_concurrent_failed_logins_admit_only_up_to_the_limit(self):
        def attempt():
            client = Client()
            return client.post(
                self.login_url,
                data={"email": self.user.email, "password": "wrong-password"},
                REMOTE_ADDR=ATTACKER_IP,
            )

        responses = self._burst([attempt] * CONCURRENCY)

        statuses = [response.status_code for response in responses]
        # The row lock serializes admission: the first max-1 failures reach the
        # password check (400); the failure reaching the limit trips the block
        # (429), and every later one is refused at admission (429) before any
        # password work. All reservations are released or committed.
        self.assertEqual(statuses.count(400), 4)
        self.assertEqual(statuses.count(429), 6)
        throttle = AuthenticationThrottle.objects.get(scope="login_client_account")
        self.assertEqual(throttle.event_count, 5)
        self.assertEqual(throttle.reserved_count, 0)
        self.assertIsNotNone(throttle.blocked_until)

    @override_settings(
        AUTH_LOGIN_IP_MAX_FAILURES=5,
        AUTH_LOGIN_IP_WINDOW_SECONDS=900,
        AUTH_LOGIN_IP_BLOCK_SECONDS=900,
        AUTH_LOGIN_IP_MAX_BLOCK_SECONDS=3600,
        AUTH_LOGIN_CLIENT_MAX_FAILURES=100,
        AUTH_LOGIN_CLIENT_WINDOW_SECONDS=900,
        AUTH_LOGIN_CLIENT_BLOCK_SECONDS=900,
        AUTH_LOGIN_CLIENT_MAX_BLOCK_SECONDS=86400,
    )
    def test_concurrent_successful_logins_do_not_consume_the_shared_ip_budget(self):
        def attempt():
            client = Client()
            return client.post(
                self.login_url,
                data={"email": self.user.email, "password": "secret"},
                REMOTE_ADDR=ATTACKER_IP,
            )

        responses = self._burst([attempt] * CONCURRENCY)

        # Ten concurrent valid logins from one shared IP all succeed even
        # though the IP limit is 5: successes release their reservation.
        self.assertEqual([r.status_code for r in responses], [200] * CONCURRENCY)
        throttle = AuthenticationThrottle.objects.get(scope="login_ip")
        self.assertEqual(throttle.event_count, 0)
        self.assertEqual(throttle.reserved_count, 0)
        self.assertIsNone(throttle.blocked_until)

    @override_settings(
        AUTH_LOGIN_IP_MAX_FAILURES=5,
        AUTH_LOGIN_IP_WINDOW_SECONDS=900,
        AUTH_LOGIN_IP_BLOCK_SECONDS=900,
        AUTH_LOGIN_IP_MAX_BLOCK_SECONDS=3600,
        AUTH_LOGIN_CLIENT_MAX_FAILURES=100,
        AUTH_LOGIN_CLIENT_WINDOW_SECONDS=900,
        AUTH_LOGIN_CLIENT_BLOCK_SECONDS=900,
        AUTH_LOGIN_CLIENT_MAX_BLOCK_SECONDS=86400,
    )
    def test_concurrent_mixed_logins_block_on_failures_only(self):
        attempts = [(self.user.email, "secret")] * 4 + [
            (f"sonde{index}@example.org", "wrong-password") for index in range(6)
        ]

        def make_attempt(email, password):
            def attempt():
                client = Client()
                return client.post(
                    self.login_url,
                    data={"email": email, "password": password},
                    REMOTE_ADDR=ATTACKER_IP,
                )

            return attempt

        responses = self._burst([make_attempt(*attempt) for attempt in attempts])

        statuses = [response.status_code for response in responses]
        # Four valid logins succeed; of the six failures, the first four are
        # plain 400 and the last two trip/see the shared-IP block (429).
        self.assertEqual(statuses.count(200), 4)
        self.assertEqual(statuses.count(400), 4)
        self.assertEqual(statuses.count(429), 2)
        throttle = AuthenticationThrottle.objects.get(scope="login_ip")
        self.assertEqual(throttle.event_count, 5)
        self.assertEqual(throttle.reserved_count, 0)
        self.assertIsNotNone(throttle.blocked_until)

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
    def test_blocked_ip_concurrent_distinct_identifiers_create_no_rows(self):
        for _attempt in range(3):
            response = Client().post(
                self.login_url,
                data={"email": self.user.email, "password": "wrong-password"},
                REMOTE_ADDR=ATTACKER_IP,
            )
        self.assertEqual(response.status_code, 429)
        client_rows_before = AuthenticationThrottle.objects.filter(
            scope="login_client_account"
        ).count()

        def attempt(index):
            def run():
                client = Client()
                return client.post(
                    self.login_url,
                    data={"email": f"sonde{index}@example.org", "password": "x"},
                    REMOTE_ADDR=ATTACKER_IP,
                )

            return run

        responses = self._burst([attempt(index) for index in range(CONCURRENCY)])

        self.assertEqual([r.status_code for r in responses], [429] * CONCURRENCY)
        # The blocked IP never reached the per-identifier scope.
        self.assertEqual(
            AuthenticationThrottle.objects.filter(scope="login_client_account").count(),
            client_rows_before,
        )
        ip_row = AuthenticationThrottle.objects.get(scope="login_ip")
        self.assertEqual(ip_row.reserved_count, 0)

    @override_settings(
        EMAIL_BACKEND="django.core.mail.backends.locmem.EmailBackend",
        EMAIL_DELIVERY_ENABLED=True,
        AUTH_RESET_IP_MAX_REQUESTS=100,
        AUTH_RESET_ACCOUNT_MAX_REQUESTS=3,
        AUTH_RESET_ACCOUNT_WINDOW_SECONDS=3600,
        AUTH_RESET_ACCOUNT_BLOCK_SECONDS=3600,
    )
    def test_concurrent_resets_queue_only_up_to_the_limit(self):
        submitted = []
        submitted_lock = threading.Lock()

        class RecordingExecutor:
            def submit(self, function, *args):
                with submitted_lock:
                    submitted.append(args)

        def attempt():
            client = Client()
            return client.post(
                self.reset_url,
                data={"email": self.reset_user.email},
                content_type="application/json",
                REMOTE_ADDR=ATTACKER_IP,
            )

        with patch("apps.accounts.password_emails._executor", RecordingExecutor()):
            responses = self._burst([attempt] * CONCURRENCY)

        statuses = [response.status_code for response in responses]
        # Exactly max-1 requests are admitted and queue an email; the one
        # reaching the account limit and every later one get 429 without
        # queueing anything.
        self.assertEqual(statuses.count(204), 2)
        self.assertEqual(statuses.count(429), 8)
        self.assertEqual(len(submitted), 2)
        self.assertEqual([args for args in submitted], [(self.reset_user.pk,)] * 2)
        throttle = AuthenticationThrottle.objects.get(scope="password_reset_account")
        self.assertEqual(throttle.event_count, 3)
        self.assertIsNotNone(throttle.blocked_until)


@skipUnless(
    connection.vendor == "postgresql", "Requires PostgreSQL catalog inspection."
)
class IntermediateMigrationCompatibilityTests(TransactionTestCase):
    """Old workers keep running between migrate and deploy: their INSERTs omit
    the new NOT NULL columns, so every intermediate committed schema must carry
    a database-level default. Proves the state right after accounts.0009
    (before 0010) and the head state on real PostgreSQL."""

    def test_old_code_inserts_succeed_after_0009_and_at_head(self):
        zero_nine = [("accounts", "0009_authenticationthrottle_block_count")]
        zero_eight = [("accounts", "0008_interface_language_japanese")]

        def migrate(target):
            MigrationExecutor(connection).migrate(target)

        self.addCleanup(migrate, None)  # always restore the head schema
        migrate(zero_eight)
        migrate(zero_nine)
        # Immediately after 0009, before 0010: block_count exists and the
        # old-code INSERT omitting it succeeds with the database default.
        self._assert_old_code_insert("block_count", (0,))
        migrate(None)
        # At head (0010 added reserved_count): the same old-code INSERT omits
        # both new columns and both defaults apply.
        self._assert_old_code_insert("block_count, reserved_count", (0, 0))

    def _assert_old_code_insert(self, columns, expected):
        with connection.cursor() as cursor:
            now = timezone.now()
            cursor.execute(
                "INSERT INTO accounts_authenticationthrottle "
                "(scope, key_hash, event_count, window_started_at, updated_at) "
                "VALUES (%s, %s, %s, %s, %s)",
                ["login_ip", "old-code-insert", 1, now, now],
            )
            cursor.execute(
                f"SELECT {columns} FROM accounts_authenticationthrottle "
                "WHERE scope = %s AND key_hash = %s",
                ["login_ip", "old-code-insert"],
            )
            self.assertEqual(cursor.fetchone(), expected)
