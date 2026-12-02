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
        # The row lock serializes admission and in-flight reservations count
        # against the budget: exactly 5 of the 10 requests reach the password
        # check (counted in test_concurrent_logins_run_at_most_limit_password_checks).
        # The first four failures answer 400; the fifth trips the block (429);
        # the other five are refused at admission (429) before any password
        # work. All reservations are released or committed.
        self.assertEqual(statuses.count(400), 4)
        self.assertEqual(statuses.count(429), 6)
        throttle = AuthenticationThrottle.objects.get(scope="login_client_account")
        self.assertEqual(throttle.event_count, 5)
        self.assertEqual(throttle.reserved_count, 0)
        self.assertIsNotNone(throttle.blocked_until)

    @override_settings(
        AUTH_LOGIN_IP_MAX_FAILURES=100,
        AUTH_LOGIN_CLIENT_MAX_FAILURES=5,
        AUTH_LOGIN_CLIENT_WINDOW_SECONDS=900,
        AUTH_LOGIN_CLIENT_BLOCK_SECONDS=900,
        AUTH_LOGIN_CLIENT_MAX_BLOCK_SECONDS=86400,
    )
    def test_concurrent_logins_run_at_most_limit_password_checks(self):
        checks = []
        checks_lock = threading.Lock()
        real_authenticate = api_views.authenticate

        def counting_authenticate(*args, **kwargs):
            with checks_lock:
                checks.append(1)
            return real_authenticate(*args, **kwargs)

        def attempt():
            client = Client()
            return client.post(
                self.login_url,
                data={"email": self.user.email, "password": "wrong-password"},
                REMOTE_ADDR=ATTACKER_IP,
            )

        with patch("apps.accounts.api_views.authenticate", counting_authenticate):
            responses = self._burst([attempt] * CONCURRENCY)

        statuses = [response.status_code for response in responses]
        # With 10 parallel requests and a limit of 5, at most 5 requests reach
        # the password check: admission is one atomic step under the row lock,
        # and in-flight reservations count against the budget.
        self.assertLessEqual(len(checks), 5)
        self.assertEqual(len(checks), 5)
        self.assertEqual(statuses.count(400), 4)
        self.assertEqual(statuses.count(429), 6)

    @override_settings(
        AUTH_LOGIN_IP_MAX_FAILURES=100,
        AUTH_LOGIN_CLIENT_MAX_FAILURES=5,
        AUTH_LOGIN_CLIENT_WINDOW_SECONDS=900,
        AUTH_LOGIN_CLIENT_BLOCK_SECONDS=900,
        AUTH_LOGIN_CLIENT_MAX_BLOCK_SECONDS=86400,
    )
    def test_concurrent_mixed_burst_respects_the_budget_on_one_key(self):
        limit = 5
        all_held = threading.Event()
        release_held = threading.Event()
        in_flight = 0
        max_in_flight = 0
        checks_lock = threading.Lock()
        real_authenticate = api_views.authenticate

        def counting_authenticate(request, username=None, password=None, **kwargs):
            nonlocal in_flight, max_in_flight
            with checks_lock:
                in_flight += 1
                max_in_flight = max(max_in_flight, in_flight)
                if in_flight == limit - 1:
                    all_held.set()
            try:
                if password == "wrong-password":
                    # Hold this wrong-password check in flight until the
                    # correct login below has completed and released its
                    # reservation on the same key.
                    release_held.wait(WAIT)
                return real_authenticate(
                    request, username=username, password=password, **kwargs
                )
            finally:
                with checks_lock:
                    in_flight -= 1

        def attempt(password):
            def run():
                client = Client()
                return client.post(
                    self.login_url,
                    data={"email": self.user.email, "password": password},
                    REMOTE_ADDR=ATTACKER_IP,
                )

            return run

        with patch("apps.accounts.api_views.authenticate", counting_authenticate):
            # 1) limit-1 wrong-password attempts on the same (client, account)
            #    key are admitted and their password checks are held in flight.
            held_futures = [
                self.pool.submit(_in_thread(attempt("wrong-password")))
                for _ in range(limit - 1)
            ]
            self.assertTrue(all_held.wait(WAIT))
            # 2) A correct login completes while those checks are still held:
            #    it must release only its own reservation, not zero the count.
            response = Client().post(
                self.login_url,
                data={"email": self.user.email, "password": "secret"},
                REMOTE_ADDR=ATTACKER_IP,
            )
            self.assertEqual(response.status_code, 200)
            # 3) Extra attempts on the same key while the checks are held: the
            #    budget still counts the held reservations, so exactly one more
            #    fits and the rest are refused at admission with 429.
            extra_futures = [
                self.pool.submit(_in_thread(attempt("also-wrong")))
                for _ in range(limit)
            ]
            extra_responses = [future.result(WAIT) for future in extra_futures]
            extra_statuses = [r.status_code for r in extra_responses]
            self.assertEqual(extra_statuses.count(400), 1)
            self.assertEqual(extra_statuses.count(429), limit - 1)
            self.assertLessEqual(max_in_flight, limit)
            # 4) Let the held checks finish; they commit their failures.
            release_held.set()
            held_responses = [future.result(WAIT) for future in held_futures]

        statuses = [r.status_code for r in held_responses] + extra_statuses + [200]
        self.assertIn(200, statuses)
        self.assertIn(400, statuses)
        # Password checks never exceeded the limit at any instant.
        self.assertLessEqual(max_in_flight, limit)
        throttle = AuthenticationThrottle.objects.get(scope="login_client_account")
        # Every request finished: no reservation is left behind.
        self.assertEqual(throttle.reserved_count, 0)
        # event_count matches the committed failures (limit-1 held + 1 extra);
        # the last one trips the block.
        self.assertEqual(throttle.event_count, limit)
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

        # In-flight reservations count against the shared-IP budget (limit 5):
        # at least the limit may be in flight and the rest are refused at
        # admission with 429 — but successes release their reservation, so no
        # failure is ever committed and no block is ever tripped.
        statuses = [r.status_code for r in responses]
        self.assertTrue(set(statuses) <= {200, 429})
        self.assertGreaterEqual(statuses.count(200), 5)
        for response in responses:
            if response.status_code == 429:
                self.assertIn("Retry-After", response)
        throttle = AuthenticationThrottle.objects.get(scope="login_ip")
        self.assertEqual(throttle.event_count, 0)
        self.assertEqual(throttle.reserved_count, 0)
        self.assertIsNone(throttle.blocked_until)
        # The budget is free again: a later login from the same IP succeeds.
        response = Client().post(
            self.login_url,
            data={"email": self.user.email, "password": "secret"},
            REMOTE_ADDR=ATTACKER_IP,
        )
        self.assertEqual(response.status_code, 200)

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
    def test_mixed_logins_block_on_failures_only(self):
        # Four valid sign-ins from the shared IP succeed and record nothing:
        # a success releases its reservation instead of committing a failure.
        for _attempt in range(4):
            response = Client().post(
                self.login_url,
                data={"email": self.user.email, "password": "secret"},
                REMOTE_ADDR=ATTACKER_IP,
            )
            self.assertEqual(response.status_code, 200)
        throttle = AuthenticationThrottle.objects.get(scope="login_ip")
        self.assertEqual(throttle.event_count, 0)
        self.assertIsNone(throttle.blocked_until)

        # A concurrent burst of six failures from the same IP: at most five
        # are admitted. The first four answer 400, the fifth trips the
        # shared-IP block (429), and the sixth is refused at admission (429).
        def make_attempt(index):
            def attempt():
                client = Client()
                return client.post(
                    self.login_url,
                    data={
                        "email": f"sonde{index}@example.org",
                        "password": "wrong-password",
                    },
                    REMOTE_ADDR=ATTACKER_IP,
                )

            return attempt

        responses = self._burst([make_attempt(index) for index in range(6)])

        statuses = [response.status_code for response in responses]
        self.assertEqual(statuses.count(400), 4)
        self.assertEqual(statuses.count(429), 2)
        throttle.refresh_from_db()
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
        self.assertEqual([args for args in submitted], [(self.reset_user.email,)] * 2)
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
            executor = MigrationExecutor(connection)
            if target is None:
                target = executor.loader.graph.leaf_nodes()
            executor.migrate(target)

        self.addCleanup(migrate, None)  # always restore the head schema
        migrate(zero_eight)
        migrate(zero_nine)
        # Immediately after 0009, before 0010: block_count exists and the
        # old-code INSERT omitting it succeeds with the database default.
        self._assert_old_code_insert("block_count", (0,), key="old-code-after-0009")
        migrate(None)
        # At head (0010 added reserved_count): the same old-code INSERT omits
        # both new columns and both defaults apply.
        self._assert_old_code_insert(
            "block_count, reserved_count", (0, 0), key="old-code-at-head"
        )

    def _assert_old_code_insert(self, columns, expected, *, key):
        with connection.cursor() as cursor:
            now = timezone.now()
            cursor.execute(
                "INSERT INTO accounts_authenticationthrottle "
                "(scope, key_hash, event_count, window_started_at, updated_at) "
                "VALUES (%s, %s, %s, %s, %s)",
                ["login_ip", key, 1, now, now],
            )
            cursor.execute(
                f"SELECT {columns} FROM accounts_authenticationthrottle "
                "WHERE scope = %s AND key_hash = %s",
                ["login_ip", key],
            )
            self.assertEqual(cursor.fetchone(), expected)
