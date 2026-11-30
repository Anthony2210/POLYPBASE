"""Send one test error email through the production 500 error-email path."""

from django.conf import settings
from django.core.management.base import BaseCommand
from django.http import HttpRequest
from django.http.request import QueryDict
from django.utils.log import request_logger


class Command(BaseCommand):
    help = (
        "Log one ERROR on the django.request logger with a synthetic request, so it "
        "goes through the same throttled mail_admins handler and the same "
        "sensitive-data filtering as a real 500 error email. Prints whether ADMINS "
        "is empty. --force bypasses the throttle for this test only."
    )

    def add_arguments(self, parser):
        parser.add_argument(
            "--force",
            action="store_true",
            help="Bypass the error-email throttle for this test only.",
        )

    def handle(self, *args, **options):
        force = options["force"]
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

        if settings.ADMINS:
            recipients = ", ".join(address for _name, address in settings.ADMINS)
            self.stdout.write(f"ADMINS is set: {recipients}.")
        else:
            self.stdout.write(
                "ADMINS is empty: the error was logged but no email will be sent."
            )
        if force:
            self.stdout.write("Throttle bypassed for this test (--force).")
        else:
            self.stdout.write("Subject to the usual one-email-per-error throttle.")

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
