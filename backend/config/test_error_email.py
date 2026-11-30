"""Tests for the throttled admin error emails sent on unhandled 500 errors."""

import logging
import os
import sys
import tempfile
import time
from importlib.util import module_from_spec, spec_from_file_location
from io import StringIO
from pathlib import Path
from unittest.mock import patch

from django.conf import settings
from django.contrib.auth import get_user_model
from django.contrib.auth.tokens import default_token_generator
from django.core import mail
from django.core.mail.backends.base import BaseEmailBackend
from django.core.management import call_command
from django.core.management.base import CommandError
from django.test import Client, SimpleTestCase, TestCase, override_settings
from django.urls import path
from django.utils.encoding import force_bytes
from django.utils.http import urlsafe_base64_encode
from django.views.decorators.debug import sensitive_post_parameters, sensitive_variables

from config import settings as app_settings
from config.error_email import error_fingerprint


THROTTLE_DIR = Path(tempfile.mkdtemp(prefix="polypbase-test-error-email-"))
ADMINS = [("Ops", "ops@example.invalid")]
LOCMEM = "django.core.mail.backends.locmem.EmailBackend"


class FailingEmailBackend(BaseEmailBackend):
    """Simulate an SMTP failure without any network access."""

    def send_messages(self, messages):
        raise OSError("simulated SMTP failure")


def load_isolated_settings(env):
    """Load config.settings in isolation, like the slow-API logging tests do."""
    spec = spec_from_file_location(
        "config._isolated_error_email_settings", app_settings.__file__
    )
    module = module_from_spec(spec)
    with patch.dict(os.environ, env, clear=True), patch("dotenv.load_dotenv"):
        spec.loader.exec_module(module)
    return module


@sensitive_post_parameters("password")
@sensitive_variables("password")
def failing_view(request):
    password = request.POST.get("password", "")
    raise RuntimeError(f"failing view exploded ({len(password)} chars)")


def other_failing_view(request):
    raise ValueError("a different failure")


def varying_message_view(request):
    raise RuntimeError(f"failure for item {request.POST.get('item', '')}")


def _raise_inspect_boom(*args, **kwargs):
    raise RuntimeError("inspect invitation boom")


def _raise_accept_boom(*args, **kwargs):
    raise RuntimeError("accept invitation boom")


def _make_cap_view(index):
    """Create a view whose raise site (filename) is unique per index."""
    source = f"def cap_view(request):\n    raise RuntimeError('failure {index}')\n"
    namespace = {"__name__": "cap_views", "__module__": "cap_views"}
    exec(compile(source, f"cap_view_{index}.py", "exec"), namespace)
    return namespace["cap_view"]


urlpatterns = [
    path("fail/", failing_view, name="fail"),
    path("fail-alt/", failing_view, name="fail-alt"),
    path("other-fail/", other_failing_view, name="other-fail"),
    path("fail-varying/", varying_message_view, name="fail-varying"),
]
urlpatterns += [
    path(f"cap-{index}/", _make_cap_view(index), name=f"cap-{index}")
    for index in range(12)
]


class AdminsSettingsTests(SimpleTestCase):
    BASE_ENV = {"DJANGO_DEBUG": "0", "DJANGO_SECRET_KEY": "unused-test-key"}

    def test_admins_default_to_empty_list(self):
        module = load_isolated_settings(self.BASE_ENV)
        self.assertEqual(module.ADMINS, [])

    def test_admins_parse_names_bare_addresses_quoted_commas_and_dotless_domains(self):
        module = load_isolated_settings(
            {
                **self.BASE_ENV,
                "DJANGO_ADMINS": '"Doe, Jane" <jane@example.invalid>, ops@localhost, dev@example.invalid',
            }
        )
        self.assertEqual(
            module.ADMINS,
            [
                ("Doe, Jane", "jane@example.invalid"),
                ("", "ops@localhost"),
                ("", "dev@example.invalid"),
            ],
        )

    def test_invalid_admins_entries_are_ignored_with_one_warning(self):
        with self.assertLogs(level="WARNING") as logged:
            module = load_isolated_settings(
                {
                    **self.BASE_ENV,
                    "DJANGO_ADMINS": "ops@example.invalid, not-an-address, also bad",
                }
            )
        self.assertEqual(module.ADMINS, [("", "ops@example.invalid")])
        self.assertEqual(len(logged.output), 1)
        self.assertIn("position(s) 2, 3", logged.output[0])
        # The warning names the problem, never the full entry value.
        self.assertNotIn("not-an-address", logged.output[0])
        self.assertNotIn("also bad", logged.output[0])

    def test_server_email_defaults_to_default_from_email(self):
        module = load_isolated_settings(self.BASE_ENV)
        self.assertEqual(module.SERVER_EMAIL, module.DEFAULT_FROM_EMAIL)


class FingerprintTests(SimpleTestCase):
    def make_record(self, message, exception):
        try:
            raise exception
        except Exception:
            return logging.LogRecord(
                "django.request",
                logging.ERROR,
                __file__,
                10,
                message,
                None,
                sys.exc_info(),
            )

    def test_fingerprint_ignores_message_path_and_exception_message(self):
        first = error_fingerprint(
            self.make_record("Internal Server Error: /a/", RuntimeError("boom 1"))
        )
        second = error_fingerprint(
            self.make_record(
                "Internal Server Error: /b/", RuntimeError("boom 2 with id 42")
            )
        )
        self.assertEqual(first, second)

    def test_fingerprint_distinguishes_errors(self):
        first = error_fingerprint(
            self.make_record("Internal Server Error: /a/", RuntimeError("boom"))
        )
        second = error_fingerprint(
            self.make_record("Internal Server Error: /a/", ValueError("boom"))
        )
        self.assertNotEqual(first, second)


@override_settings(
    ROOT_URLCONF=__name__,
    ADMINS=ADMINS,
    EMAIL_BACKEND=LOCMEM,
    EMAIL_DELIVERY_ENABLED=True,
    ERROR_EMAIL_THROTTLE_DIR=THROTTLE_DIR,
    ERROR_EMAIL_THROTTLE_SECONDS=3600,
)
class ErrorEmailTests(TestCase):
    def setUp(self):
        self.client = Client(raise_request_exception=False)
        mail.outbox = []
        for marker in THROTTLE_DIR.iterdir():
            marker.unlink()

    def test_500_sends_one_filtered_email_to_admins(self):
        self.client.cookies["sessionid"] = "s3cr3t-session-cookie"
        response = self.client.post(
            "/fail/",
            {"password": "s3cr3t-post-value"},
            HTTP_AUTHORIZATION="Bearer s3cr3t-header-token",
        )

        self.assertEqual(response.status_code, 500)
        self.assertEqual(len(mail.outbox), 1)
        email = mail.outbox[0]
        self.assertEqual(email.to, ["ops@example.invalid"])
        self.assertIn("Internal Server Error", email.subject)
        self.assertIn("failing view exploded", email.body)
        for secret in (
            "s3cr3t-post-value",
            "s3cr3t-header-token",
            "s3cr3t-session-cookie",
            settings.SECRET_KEY,
        ):
            self.assertNotIn(secret, email.body)
        self.assertIn("********************", email.body)

    def test_no_admins_means_no_email(self):
        with self.settings(ADMINS=[]):
            response = self.client.post("/fail/", {"password": "s3cr3t-post-value"})
        self.assertEqual(response.status_code, 500)
        self.assertEqual(mail.outbox, [])

    def test_repeated_identical_errors_are_throttled(self):
        with patch("config.error_email._now", side_effect=[1000.0, 1100.0, 1200.0]):
            first = self.client.post("/fail/")
            second = self.client.post("/fail-alt/")  # same error through another path
            third = self.client.post("/fail/")

        self.assertEqual(
            (first.status_code, second.status_code, third.status_code), (500, 500, 500)
        )
        self.assertEqual(len(mail.outbox), 1)

    def test_same_error_with_varying_messages_sends_one_email(self):
        with patch("config.error_email._now", side_effect=[1000.0, 1100.0]):
            self.client.post("/fail-varying/", {"item": "42"})
            self.client.post("/fail-varying/", {"item": "999"})

        self.assertEqual(len(mail.outbox), 1)

    def test_distinct_errors_each_send_one_email(self):
        with patch("config.error_email._now", side_effect=[1000.0, 1100.0]):
            self.client.post("/fail/")
            self.client.post("/other-fail/")

        self.assertEqual(len(mail.outbox), 2)

    def test_global_cap_limits_emails_per_period_across_errors(self):
        with patch(
            "config.error_email._now",
            side_effect=[1000.0 + index for index in range(12)],
        ):
            for index in range(12):
                self.client.post(f"/cap-{index}/")

        self.assertEqual(len(mail.outbox), 10)

    def test_cap_budget_is_separate_per_stream(self):
        with self.settings(ERROR_EMAIL_MAX_PER_PERIOD=2):
            with patch(
                "config.error_email._now",
                side_effect=[1000.0 + index for index in range(4)],
            ):
                self.client.post("/cap-0/")  # error stream: sent
                self.client.post("/cap-1/")  # error stream: sent, cap reached
                self.client.post("/cap-2/")  # error stream: capped
                # Security stream has its own budget: still sent.
                self.client.get("/fail/", HTTP_HOST="evil.example")

        self.assertEqual(len(mail.outbox), 3)
        self.assertEqual(len(list(THROTTLE_DIR.glob("error-*.sent"))), 2)
        self.assertEqual(len(list(THROTTLE_DIR.glob("security-*.sent"))), 1)

    def test_cap_suppression_logs_one_warning(self):
        with self.settings(ERROR_EMAIL_MAX_PER_PERIOD=1):
            with patch("config.error_email._now", side_effect=[1000.0, 1100.0]):
                with self.assertLogs("config.error_email", level="WARNING") as logged:
                    self.client.post("/cap-0/")
                    self.client.post("/cap-1/")

        self.assertEqual(len(mail.outbox), 1)
        self.assertEqual(len(logged.output), 1)
        self.assertIn("error stream", logged.output[0])
        self.assertIn("cap of 1 emails", logged.output[0])

    def test_error_emails_resume_after_the_throttle_period(self):
        with patch(
            "config.error_email._now",
            side_effect=[1000.0, 1000.0 + 3599, 1000.0 + 3601],
        ):
            self.client.post("/fail/")
            self.client.post("/fail/")
            self.client.post("/fail/")

        self.assertEqual(len(mail.outbox), 2)

    def test_failed_send_logs_a_warning_and_keeps_the_window(self):
        with self.settings(EMAIL_BACKEND="config.test_error_email.FailingEmailBackend"):
            with self.assertLogs("config.error_email", level="WARNING") as logged:
                self.client.post("/fail/", {"password": "x"})

        self.assertEqual(mail.outbox, [])
        self.assertEqual(list(THROTTLE_DIR.glob("*.sent")), [])
        self.assertTrue(any("was not sent" in line for line in logged.output))
        # The failed send did not consume the window: a working backend sends now.
        self.client.post("/fail/")
        self.assertEqual(len(mail.outbox), 1)
        self.assertEqual(len(list(THROTTLE_DIR.glob("*.sent"))), 1)

    def test_unwritable_throttle_dir_still_sends_the_email(self):
        blocker = THROTTLE_DIR / "blocker"
        blocker.write_text("not a directory", encoding="utf-8")
        with self.settings(ERROR_EMAIL_THROTTLE_DIR=blocker):
            with self.assertLogs("config.error_email", level="WARNING"):
                response = self.client.post("/fail/")

        self.assertEqual(response.status_code, 500)
        self.assertEqual(len(mail.outbox), 1)

    def test_security_event_on_django_security_is_emailed(self):
        response = self.client.get("/fail/", HTTP_HOST="evil.example")

        self.assertEqual(response.status_code, 400)
        self.assertEqual(len(mail.outbox), 1)
        email = mail.outbox[0]
        self.assertEqual(email.to, ["ops@example.invalid"])
        self.assertIn("DisallowedHost", email.body)
        self.assertIn("evil.example", email.subject)


@override_settings(
    ADMINS=ADMINS,
    EMAIL_BACKEND=LOCMEM,
    EMAIL_DELIVERY_ENABLED=True,
    ERROR_EMAIL_THROTTLE_DIR=THROTTLE_DIR,
    ERROR_EMAIL_THROTTLE_SECONDS=3600,
)
class DecoratedViewMaskingTests(TestCase):
    """Masking through the real dispatch-level decorated DRF views."""

    def setUp(self):
        self.client = Client(raise_request_exception=False)
        mail.outbox = []
        for marker in THROTTLE_DIR.iterdir():
            marker.unlink()

    def test_login_view_masks_the_posted_password(self):
        with patch(
            "apps.accounts.api_views.authenticate", side_effect=RuntimeError("boom")
        ):
            response = self.client.post(
                "/api/auth/session/",
                {
                    "email": "someone@example.invalid",
                    "password": "s3cr3t-login-password",
                },
            )

        self.assertEqual(response.status_code, 500)
        self.assertEqual(len(mail.outbox), 1)
        body = mail.outbox[0].body
        self.assertNotIn("s3cr3t-login-password", body)
        self.assertIn("********************", body)

    def test_password_reset_confirm_masks_token_and_password(self):
        user = get_user_model().objects.create_user(
            username="reset-user", email="reset@example.invalid", password="old-secret"
        )
        uid = urlsafe_base64_encode(force_bytes(user.pk))
        token = default_token_generator.make_token(user)
        with patch(
            "apps.accounts.api_views.validate_password",
            side_effect=RuntimeError("boom"),
        ):
            response = self.client.post(
                "/api/auth/password-reset/confirm/",
                {"uid": uid, "token": token, "password": "s3cr3t-new-password"},
            )

        self.assertEqual(response.status_code, 500)
        self.assertEqual(len(mail.outbox), 1)
        body = mail.outbox[0].body
        self.assertNotIn(token, body)
        self.assertNotIn("s3cr3t-new-password", body)
        self.assertIn("********************", body)

    def test_sharing_invitation_views_mask_the_token(self):
        user = get_user_model().objects.create_user(
            username="sharer", email="sharer@example.invalid", password="secret"
        )
        self.client.force_login(user)
        with patch(
            "apps.sharing.services.inspect_invitation", side_effect=_raise_inspect_boom
        ):
            response = self.client.post(
                "/api/shared-boxes/invitations/inspect/",
                {"token": "s3cr3t-share-token"},
            )
        self.assertEqual(response.status_code, 500)
        with patch(
            "apps.sharing.services.accept_invitation", side_effect=_raise_accept_boom
        ):
            response = self.client.post(
                "/api/shared-boxes/invitations/accept/", {"token": "s3cr3t-other-token"}
            )
        self.assertEqual(response.status_code, 500)

        self.assertEqual(len(mail.outbox), 2)
        for email in mail.outbox:
            self.assertNotIn("s3cr3t-share-token", email.body)
            self.assertNotIn("s3cr3t-other-token", email.body)
            self.assertIn("********************", email.body)


@override_settings(
    ADMINS=ADMINS,
    EMAIL_BACKEND=LOCMEM,
    EMAIL_DELIVERY_ENABLED=True,
    ERROR_EMAIL_THROTTLE_DIR=THROTTLE_DIR,
    ERROR_EMAIL_THROTTLE_SECONDS=3600,
)
class SendTestErrorEmailCommandTests(SimpleTestCase):
    """The send_test_error_email command exercises the real 500 email path."""

    def setUp(self):
        mail.outbox = []
        for marker in THROTTLE_DIR.iterdir():
            marker.unlink()

    def call_command(self, **options):
        output = StringIO()
        call_command("send_test_error_email", stdout=output, **options)
        return output.getvalue()

    def test_sends_one_filtered_email_and_reports_the_outcome(self):
        output = self.call_command()

        self.assertIn("Error email sent to ops@example.invalid.", output)
        self.assertEqual(len(mail.outbox), 1)
        email = mail.outbox[0]
        self.assertEqual(email.to, ["ops@example.invalid"])
        self.assertIn("Internal Server Error", email.subject)
        self.assertIn("synthetic 500 error", email.body)
        for secret in (
            "synthetic-test-password",
            "synthetic-test-token",
            "synthetic-test-session-cookie",
            settings.SECRET_KEY,
        ):
            self.assertNotIn(secret, email.body)
        self.assertIn("********************", email.body)

    def test_empty_admins_exits_non_zero_with_clear_message(self):
        with self.settings(ADMINS=[]):
            with self.assertRaises(CommandError) as raised:
                self.call_command()

        self.assertIn("ADMINS is empty", str(raised.exception))
        self.assertEqual(mail.outbox, [])

    def test_failed_send_exits_non_zero_and_keeps_the_window(self):
        with self.settings(EMAIL_BACKEND="config.test_error_email.FailingEmailBackend"):
            with self.assertRaises(CommandError) as raised:
                self.call_command(force=True)

        self.assertIn("was not sent", str(raised.exception))
        self.assertIn("simulated SMTP failure", str(raised.exception))
        self.assertEqual(mail.outbox, [])
        self.assertEqual(list(THROTTLE_DIR.glob("*.sent")), [])
        # The failed send did not consume the window:
        self.call_command()
        self.assertEqual(len(mail.outbox), 1)

    def test_repeated_calls_are_throttled_and_force_bypasses_it(self):
        with patch(
            "config.error_email._now",
            side_effect=[1000.0, 1100.0, 1200.0, 1300.0],
        ):
            self.call_command()  # sent
            throttled = self.call_command()  # throttled, exit 0
            forced = self.call_command(force=True)  # sent despite the marker
            self.call_command()  # still throttled: --force records nothing

        self.assertIn("Throttled", throttled)
        self.assertIn("Throttle bypassed", forced)
        self.assertEqual(len(mail.outbox), 2)

    @override_settings(ERROR_EMAIL_MAX_PER_PERIOD=1)
    def test_capped_outcome_is_reported(self):
        # A recent marker from another error already exhausts the error budget,
        # so this send is suppressed by the cap (not by the per-error throttle).
        marker = THROTTLE_DIR / f"error-{'0' * 64}.sent"
        marker.write_text(f"{time.time():.0f}\n", encoding="ascii")

        output = self.call_command()

        self.assertIn("Capped", output)
        self.assertEqual(mail.outbox, [])
