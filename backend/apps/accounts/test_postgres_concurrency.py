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
from django.test import Client, TransactionTestCase, override_settings
from django.urls import reverse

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

    def _burst(self, make_request):
        """Run `make_request` in CONCURRENCY threads released at the same instant."""
        barrier = threading.Barrier(CONCURRENCY)
        original_get_client_ip = api_views.get_client_ip

        def synchronized_get_client_ip(request):
            barrier.wait(WAIT)
            return original_get_client_ip(request)

        with patch("apps.accounts.api_views.get_client_ip", synchronized_get_client_ip):
            futures = [
                self.pool.submit(_in_thread(make_request)) for _ in range(CONCURRENCY)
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

        responses = self._burst(attempt)

        statuses = [response.status_code for response in responses]
        # The row lock serializes admission: exactly max-1 attempts reach the
        # password check (400); the one reaching the limit and every later one
        # are refused (429) before any password work.
        self.assertEqual(statuses.count(400), 4)
        self.assertEqual(statuses.count(429), 6)
        throttle = AuthenticationThrottle.objects.get(scope="login_client_account")
        self.assertEqual(throttle.event_count, 5)
        self.assertIsNotNone(throttle.blocked_until)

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
            responses = self._burst(attempt)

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
