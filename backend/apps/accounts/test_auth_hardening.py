"""Security hardening of the public authentication endpoints.

Covers the password-reset audit finding: the reset answer must not reveal
account existence through its content or its timing.
"""

from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.core import mail
from django.test import TestCase, override_settings
from django.urls import reverse

from .password_emails import deliver_password_reset_email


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
        with override_settings(EMAIL_DELIVERY_ENABLED=False), patch(
            "apps.accounts.password_emails._executor"
        ) as executor:
            response = self.post_reset("bio@example.org")

        self.assertEqual(response.status_code, 204)
        executor.submit.assert_not_called()
        self.assertEqual(len(mail.outbox), 0)

    def test_queued_delivery_sends_the_reset_link(self):
        deliver_password_reset_email(self.user.pk)

        self.assertEqual(len(mail.outbox), 1)
        self.assertEqual(mail.outbox[0].to, ["bio@example.org"])
        self.assertIn("/reset-password/", mail.outbox[0].body)
