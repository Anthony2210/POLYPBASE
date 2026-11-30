"""Tests for the throttled admin error emails sent on unhandled 500 errors."""

import logging
import os
import sys
import tempfile
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from unittest.mock import patch

from django.conf import settings
from django.contrib.auth import get_user_model
from django.core import mail
from django.core.exceptions import ImproperlyConfigured
from django.test import Client, SimpleTestCase, TestCase, override_settings
from django.urls import path
from django.views.decorators.debug import sensitive_post_parameters, sensitive_variables

from config import settings as app_settings
from config.error_email import error_fingerprint


THROTTLE_DIR = Path(tempfile.mkdtemp(prefix="polypbase-test-error-email-"))
ADMINS = [("Ops", "ops@example.invalid")]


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


urlpatterns = [
    path("fail/", failing_view, name="fail"),
    path("fail-alt/", failing_view, name="fail-alt"),
    path("other-fail/", other_failing_view, name="other-fail"),
]


class AdminsSettingsTests(SimpleTestCase):
    BASE_ENV = {"DJANGO_DEBUG": "0", "DJANGO_SECRET_KEY": "unused-test-key"}

    def test_admins_default_to_empty_list(self):
        module = load_isolated_settings(self.BASE_ENV)
        self.assertEqual(module.ADMINS, [])

    def test_admins_parse_names_and_bare_addresses(self):
        module = load_isolated_settings(
            {
                **self.BASE_ENV,
                "DJANGO_ADMINS": "Ops Team <ops@example.invalid>, dev@example.invalid ,",
            }
        )
        self.assertEqual(
            module.ADMINS,
            [("Ops Team", "ops@example.invalid"), ("", "dev@example.invalid")],
        )

    def test_admins_reject_invalid_entry_at_startup(self):
        with self.assertRaises(ImproperlyConfigured):
            load_isolated_settings({**self.BASE_ENV, "DJANGO_ADMINS": "not-an-address"})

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

    def test_fingerprint_ignores_log_message_and_path(self):
        first = error_fingerprint(
            self.make_record("Internal Server Error: /a/", RuntimeError("boom"))
        )
        second = error_fingerprint(
            self.make_record("Internal Server Error: /b/", RuntimeError("boom"))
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
    EMAIL_BACKEND="django.core.mail.backends.locmem.EmailBackend",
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

    def test_distinct_errors_each_send_one_email(self):
        with patch("config.error_email._now", side_effect=[1000.0, 1100.0]):
            self.client.post("/fail/")
            self.client.post("/other-fail/")

        self.assertEqual(len(mail.outbox), 2)

    def test_error_emails_resume_after_the_throttle_period(self):
        with patch(
            "config.error_email._now",
            side_effect=[1000.0, 1000.0 + 3599, 1000.0 + 3601],
        ):
            self.client.post("/fail/")
            self.client.post("/fail/")
            self.client.post("/fail/")

        self.assertEqual(len(mail.outbox), 2)


@override_settings(
    ADMINS=ADMINS,
    EMAIL_BACKEND="django.core.mail.backends.locmem.EmailBackend",
    EMAIL_DELIVERY_ENABLED=True,
    ERROR_EMAIL_THROTTLE_DIR=THROTTLE_DIR,
    ERROR_EMAIL_THROTTLE_SECONDS=3600,
)
class ErrorEmailEndpointTests(TestCase):
    """The staff-only endpoint used to verify error emails on the server."""

    def setUp(self):
        self.client = Client(raise_request_exception=False)
        mail.outbox = []
        for marker in THROTTLE_DIR.iterdir():
            marker.unlink()
        user_model = get_user_model()
        self.staff = user_model.objects.create_user(
            username="staff",
            email="staff@example.invalid",
            password="secret",
            is_staff=True,
        )
        self.regular = user_model.objects.create_user(
            username="regular", email="regular@example.invalid", password="secret"
        )

    def test_anonymous_and_non_staff_users_get_no_error_email(self):
        response = self.client.get("/api/admin/error-email-test/")
        self.assertEqual(response.status_code, 403)

        self.client.force_login(self.regular)
        response = self.client.get("/api/admin/error-email-test/")
        self.assertEqual(response.status_code, 403)
        self.assertEqual(mail.outbox, [])

    def test_staff_trigger_sends_one_filtered_error_email(self):
        self.client.force_login(self.staff)
        response = self.client.post(
            "/api/admin/error-email-test/",
            {"password": "s3cr3t-post-value", "token": "s3cr3t-token-value"},
        )

        self.assertEqual(response.status_code, 500)
        self.assertEqual(len(mail.outbox), 1)
        email = mail.outbox[0]
        self.assertEqual(email.to, ["ops@example.invalid"])
        self.assertIn("Error-email test endpoint triggered", email.body)
        self.assertNotIn("s3cr3t-post-value", email.body)
        self.assertNotIn("s3cr3t-token-value", email.body)
