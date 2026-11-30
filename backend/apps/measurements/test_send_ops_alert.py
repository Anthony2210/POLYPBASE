"""Isolated regressions for the send_ops_alert operational command."""

import os
import tempfile
from io import StringIO
from pathlib import Path
from unittest.mock import patch

from django.core import mail
from django.core.management import call_command
from django.core.management.base import CommandError
from django.test import SimpleTestCase, override_settings

from apps.measurements.management.commands import send_ops_alert

ADMINS = [("Ops", "ops@example.invalid")]


@override_settings(
    ADMINS=ADMINS,
    EMAIL_BACKEND="django.core.mail.backends.locmem.EmailBackend",
)
class SendOpsAlertCommandTests(SimpleTestCase):
    def setUp(self):
        mail.outbox = []
        self.markers = tempfile.TemporaryDirectory()
        self.addCleanup(self.markers.cleanup)

    def marker_files(self):
        return sorted(Path(self.markers.name).glob("*"))

    def run_command(self, unit, now_values=(1000.0,), environ=None):
        """Call the command with an isolated throttle directory and clock."""
        variables = {
            # The host environment must never leak a result into the test.
            **{name: "" for name in send_ops_alert.SERVICE_RESULT_ENVS},
            **{name: "" for name in send_ops_alert.EXIT_STATUS_ENVS},
            send_ops_alert.STATE_DIRECTORY_ENV: self.markers.name,
        }
        variables.update(environ or {})
        output, errors = StringIO(), StringIO()
        with (
            patch.dict(os.environ, variables),
            patch.object(send_ops_alert, "_now", side_effect=list(now_values)),
        ):
            call_command("send_ops_alert", unit, stdout=output, stderr=errors)
        return output.getvalue(), errors.getvalue()

    def test_email_carries_unit_result_status_time_and_journalctl_command(self):
        output, errors = self.run_command(
            "polypbase-backup.service",
            environ={"MONITOR_SERVICE_RESULT": "exit-code", "MONITOR_EXIT_STATUS": "3"},
        )

        self.assertEqual(errors, "")
        self.assertIn("Ops alert email sent for polypbase-backup.service", output)
        self.assertEqual(len(mail.outbox), 1)
        email = mail.outbox[0]
        self.assertEqual(email.to, ["ops@example.invalid"])
        self.assertEqual(email.subject, "[Django] polypbase-backup.service failed")
        # The body is exactly the composed lines: no journal content, no more.
        lines = [line for line in email.body.splitlines() if line.strip()]
        self.assertEqual(len(lines), 6)
        self.assertEqual(lines[0], "Unit: polypbase-backup.service")
        self.assertEqual(lines[1], "Result: exit-code")
        self.assertEqual(lines[2], "Exit status: 3 - backup kept, retention failed")
        self.assertRegex(
            lines[3], r"^Time: \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} [+-]\d{4}$"
        )
        self.assertEqual(lines[4], "Inspect the journal on the VM:")
        self.assertEqual(lines[5], "    journalctl -u polypbase-backup.service")
        self.assertEqual(
            [path.name for path in self.marker_files()],
            ["polypbase-backup.service.sent"],
        )

    def test_exit_status_descriptions_are_unit_specific(self):
        self.run_command(
            "polypbase-backup.service",
            environ={"MONITOR_SERVICE_RESULT": "exit-code", "MONITOR_EXIT_STATUS": "1"},
        )
        self.assertIn("Exit status: 1", mail.outbox[0].body)
        self.assertNotIn("backup kept", mail.outbox[0].body)

        self.run_command(
            "polypbase-iminilide.service",
            environ={"MONITOR_SERVICE_RESULT": "exit-code", "MONITOR_EXIT_STATUS": "3"},
        )
        self.assertIn("Exit status: 3", mail.outbox[1].body)
        self.assertNotIn("backup kept", mail.outbox[1].body)

    def test_unprefixed_variables_fall_back_below_monitor_precedence(self):
        # Pre-251 systemd passes the unprefixed names to OnFailure handlers.
        self.run_command(
            "polypbase-backup.service",
            environ={"SERVICE_RESULT": "exit-code", "EXIT_STATUS": "3"},
        )
        self.assertIn("Result: exit-code", mail.outbox[0].body)
        self.assertIn(
            "Exit status: 3 - backup kept, retention failed", mail.outbox[0].body
        )

        # On systemd >= 251 the MONITOR_ names describe the failure and win.
        self.run_command(
            "polypbase-backup.service",
            now_values=[4600.0],
            environ={
                "MONITOR_SERVICE_RESULT": "signal",
                "MONITOR_EXIT_STATUS": "15",
                "SERVICE_RESULT": "exit-code",
                "EXIT_STATUS": "3",
            },
        )
        self.assertIn("Result: signal", mail.outbox[1].body)
        self.assertIn("Exit status: 15", mail.outbox[1].body)
        self.assertNotIn("exit-code", mail.outbox[1].body)

    def test_missing_result_and_exit_status_are_reported_as_unavailable(self):
        self.run_command("polypbase-iminilide.service")

        self.assertEqual(len(mail.outbox), 1)
        body = mail.outbox[0].body
        self.assertIn("Unit: polypbase-iminilide.service", body)
        self.assertIn("Result: not available", body)
        self.assertIn("Exit status: not available", body)
        self.assertIn("journalctl -u polypbase-iminilide.service", body)

    def test_no_email_and_no_marker_when_admins_is_empty(self):
        with self.settings(ADMINS=[]):
            output, errors = self.run_command("polypbase-backup.service")

        self.assertIn("ADMINS is empty", output)
        self.assertEqual(errors, "")
        self.assertEqual(mail.outbox, [])
        self.assertEqual(self.marker_files(), [])

    def test_at_most_one_email_per_unit_per_hour(self):
        self.run_command("polypbase-backup.service", now_values=[1000.0])
        self.assertEqual(len(mail.outbox), 1)
        output, _ = self.run_command("polypbase-backup.service", now_values=[1100.0])
        self.assertIn("less than an hour ago", output)
        self.assertEqual(len(mail.outbox), 1)

        # Another unit has its own hour.
        self.run_command("polypbase-iminilide.service", now_values=[1100.0])
        self.assertEqual(len(mail.outbox), 2)

        # After the hour, the same unit can alert again.
        self.run_command("polypbase-backup.service", now_values=[1000.0 + 3600.0])
        self.assertEqual(len(mail.outbox), 3)
        self.assertEqual(
            [path.name for path in self.marker_files()],
            ["polypbase-backup.service.sent", "polypbase-iminilide.service.sent"],
        )

    def test_a_sending_failure_is_reported_without_failing_the_command(self):
        with patch.object(
            send_ops_alert, "mail_admins", side_effect=RuntimeError("SMTP down")
        ):
            output, errors = self.run_command("polypbase-backup.service")

        self.assertIn("could not be sent", errors)
        self.assertEqual(mail.outbox, [])
        # No marker was recorded, so the next failure retries the alert.
        self.assertEqual(self.marker_files(), [])

    def test_an_unwritable_marker_does_not_fail_the_command(self):
        with patch.object(
            send_ops_alert, "_record_send", side_effect=OSError("read-only")
        ):
            output, errors = self.run_command("polypbase-backup.service")

        self.assertIn("throttle marker could not be written", errors)
        self.assertEqual(len(mail.outbox), 1)

    def test_invalid_unit_names_are_rejected_without_sending_or_writing(self):
        for unit in ("", "   ", "unit/with/slash", "../escape", "with space"):
            with self.subTest(unit=unit), self.assertRaises(CommandError):
                self.run_command(unit)

        self.assertEqual(mail.outbox, [])
        self.assertEqual(self.marker_files(), [])
