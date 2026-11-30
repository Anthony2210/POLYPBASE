"""Send one test error email through the production 500 error-email path."""

from django.conf import settings
from django.core.management.base import BaseCommand, CommandError
from django.http import HttpRequest
from django.http.request import QueryDict
from django.utils.log import request_logger

from config.error_email import ThrottledAdminEmailHandler


class Command(BaseCommand):
    help = (
        "Log one ERROR on the django.request logger with a synthetic request, so it "
        "goes through the same throttled mail_admins handler and the same "
        "sensitive-data filtering as a real 500 error email, and report the actual "
        "SMTP outcome. Exits non-zero when ADMINS is empty or the send fails. "
        "--force bypasses the throttle for this test only."
    )

    def add_arguments(self, parser):
        parser.add_argument(
            "--force",
            action="store_true",
            help="Bypass the error-email throttle for this test only.",
        )

    def handle(self, *args, **options):
        force = options["force"]
        if settings.DEBUG:
            raise CommandError(
                "Error emails are disabled while DEBUG is on; run with DJANGO_DEBUG=0 "
                "(as in production)."
            )
        if not settings.ADMINS:
            raise CommandError(
                "ADMINS is empty (DJANGO_ADMINS has no valid address): no error email "
                "can be sent. Set DJANGO_ADMINS in the server .env first."
            )

        request = self._fake_request()
        try:
            raise RuntimeError("send_test_error_email: synthetic 500 error")
        except RuntimeError:
            request_logger.error(
                "Internal Server Error: %s",
                request.path,
                exc_info=True,
                extra={
                    "request": request,
                    "status_code": 500,
                    "force_error_email": force,
                },
            )

        handler = self._throttled_handler()
        outcome = handler.last_outcome if handler is not None else None
        if outcome == "sent":
            recipients = ", ".join(address for _name, address in settings.ADMINS)
            self.stdout.write(f"Error email sent to {recipients}.")
            if force:
                self.stdout.write("Throttle bypassed for this test (--force).")
        elif outcome == "throttled":
            self.stdout.write(
                "Throttled: this error was already emailed within "
                f"{settings.ERROR_EMAIL_THROTTLE_SECONDS}s; rerun with --force to "
                "bypass."
            )
        elif outcome == "capped":
            self.stdout.write(
                "Capped: the error stream already sent "
                f"{settings.ERROR_EMAIL_MAX_PER_PERIOD} emails within "
                f"{settings.ERROR_EMAIL_THROTTLE_SECONDS}s; rerun with --force to "
                "bypass."
            )
        elif outcome == "failed":
            error = handler.last_error
            raise CommandError(
                f"Error email was not sent: {type(error).__name__}: {error}"
            )
        else:
            raise CommandError(f"Unexpected error-email outcome: {outcome!r}.")

    @staticmethod
    def _throttled_handler():
        for handler in request_logger.handlers:
            if isinstance(handler, ThrottledAdminEmailHandler):
                return handler
        return None

    @staticmethod
    def _fake_request():
        """Build a synthetic POST request carrying data that must be filtered."""
        request = HttpRequest()
        request.method = "POST"
        request.path = request.path_info = "/error-email-test/"
        request.META = {
            "REQUEST_METHOD": "POST",
            "REMOTE_ADDR": "127.0.0.1",
            "SERVER_NAME": "testserver",
            "SERVER_PORT": "443",
            "HTTP_HOST": "testserver",
            "HTTP_AUTHORIZATION": "Bearer synthetic-test-token",
        }
        request.GET = QueryDict("")
        request.POST = QueryDict("password=synthetic-test-password")
        request.COOKIES = {"sessionid": "synthetic-test-session-cookie"}
        # The same marker the sensitive_post_parameters decorator sets on real views.
        request.sensitive_post_parameters = ("password",)
        return request
