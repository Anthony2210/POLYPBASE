"""Isolated regressions for the check_probe_freshness operational command."""

import os
import tempfile
from datetime import datetime, timedelta, timezone as datetime_timezone
from decimal import Decimal
from io import StringIO
from pathlib import Path
from unittest.mock import patch

from django.core import mail
from django.core.management import call_command
from django.core.management.base import CommandError
from django.test import TestCase, override_settings

from apps.cultures.models import ThermalZone
from apps.measurements.management.commands import check_probe_freshness, send_ops_alert
from apps.measurements.models import (
    Probe,
    ProbeLocationAssignment,
    ProbeTemperatureBucket,
    TemperatureMeasurement,
)
from apps.measurements.probe_freshness import stale_collected_probes
from apps.organizations.models import Organization

ADMINS = [("Ops", "ops@example.invalid")]

UTC = datetime_timezone.utc
NOW = datetime(2026, 10, 29, 12, 0, tzinfo=UTC)
# Distinctive value proving the alert never carries a temperature.
TEMPERATURE = Decimal("25.55")


def minutes_ago(minutes, seconds=0):
    return NOW - timedelta(minutes=minutes, seconds=seconds)


@override_settings(
    ADMINS=ADMINS,
    EMAIL_BACKEND="django.core.mail.backends.locmem.EmailBackend",
    PROBE_FRESHNESS_THRESHOLD_MINUTES=60,
)
class CheckProbeFreshnessCommandTests(TestCase):
    def setUp(self):
        mail.outbox = []
        self.markers = tempfile.TemporaryDirectory()
        self.addCleanup(self.markers.cleanup)
        self.organization = Organization.objects.create(name="Demo institution")
        self.zone = ThermalZone.objects.create(
            organization=self.organization, name="Demo zone"
        )
        self.other_organization = Organization.objects.create(
            name="Other demo institution"
        )
        self.other_zone = ThermalZone.objects.create(
            organization=self.other_organization, name="Other demo zone"
        )

    def marker_files(self):
        return sorted(Path(self.markers.name).glob("*"))

    def make_probe(
        self,
        code,
        *,
        channel=1,
        serial="DEMO-LOGGER-01",
        organization=None,
        zone=None,
        active=True,
        probe_type=Probe.ProbeType.IMINILIDE,
        location="",
    ):
        organization = organization or self.organization
        zone = zone or self.zone
        collected = probe_type == Probe.ProbeType.IMINILIDE
        probe = Probe.objects.create(
            organization=organization,
            thermal_zone=zone,
            code=code,
            probe_type=probe_type,
            external_serial=serial if collected else "",
            external_channel=channel if collected else None,
            is_active=active,
            location=location,
        )
        ProbeLocationAssignment.objects.create(
            probe=probe, thermal_zone=zone, valid_from=NOW - timedelta(days=30)
        )
        return probe

    def add_reading(self, probe, measured_at):
        TemperatureMeasurement.objects.create(
            probe=probe,
            measured_at=measured_at,
            temperature_c=TEMPERATURE,
            source="iminilide",
        )

    def add_bucket(self, probe, last_measured_at):
        period_start = last_measured_at - timedelta(minutes=15)
        ProbeTemperatureBucket.objects.create(
            probe=probe,
            period_start=period_start,
            period_minutes=15,
            last_measured_at=last_measured_at,
            min_temperature_c=TEMPERATURE,
            average_temperature_c=TEMPERATURE,
            max_temperature_c=TEMPERATURE,
            measurement_count=15,
            temperature_sum_c=TEMPERATURE * 15,
        )

    def run_command(self, now_values=(NOW,), dry_run=False):
        """Call the command with an isolated throttle directory and clock."""
        output, errors = StringIO(), StringIO()
        args = ["--dry-run"] if dry_run else []
        with (
            patch.dict(
                os.environ, {send_ops_alert.STATE_DIRECTORY_ENV: self.markers.name}
            ),
            patch.object(check_probe_freshness, "_now", side_effect=list(now_values)),
        ):
            try:
                call_command(
                    "check_probe_freshness", *args, stdout=output, stderr=errors
                )
                raised = None
            except CommandError as error:
                raised = error
        return output.getvalue(), errors.getvalue(), raised

    def test_fresh_probe_exits_zero_and_sends_nothing(self):
        probe = self.make_probe("DEMO PROBE FRESH", channel=1)
        self.add_reading(probe, minutes_ago(10))

        output, errors, raised = self.run_command()

        self.assertIsNone(raised)
        self.assertIn("less than 60 minutes old", output)
        self.assertEqual(mail.outbox, [])
        self.assertEqual(self.marker_files(), [])

    def test_stale_probe_sends_one_email_and_exits_one(self):
        probe = self.make_probe("DEMO PROBE STALE", channel=1, location="Demo shelf")
        self.add_reading(probe, minutes_ago(90))

        output, errors, raised = self.run_command()

        self.assertIsNotNone(raised)  # CommandError: exit code 1
        self.assertEqual(len(mail.outbox), 1)
        email = mail.outbox[0]
        self.assertEqual(email.to, ["ops@example.invalid"])
        self.assertEqual(
            email.subject, "[Django] Stale iMinilide probes: no new reading"
        )
        self.assertIn("DEMO PROBE STALE", email.body)
        self.assertIn("institution: Demo institution", email.body)
        self.assertIn("zone: Demo zone", email.body)
        self.assertIn("location: Demo shelf", email.body)
        self.assertIn("90 min since last reading", email.body)
        self.assertRegex(
            email.body, r"last reading: \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} [+-]\d{4}"
        )
        # The alert reports instants only, never a temperature value.
        self.assertNotIn(str(TEMPERATURE), email.body)
        self.assertIn("journalctl -u polypbase-iminilide.service", email.body)
        # The whole report is also printed on stdout.
        self.assertIn("DEMO PROBE STALE", output)
        self.assertEqual(
            [path.name for path in self.marker_files()],
            [f"{check_probe_freshness.ALERT_KEY}.sent"],
        )

    def test_threshold_boundary_is_still_fresh_strictly_above_is_stale(self):
        boundary = self.make_probe("DEMO PROBE BOUNDARY", channel=1)
        self.add_reading(boundary, minutes_ago(60))  # exactly at the threshold: fresh
        beyond = self.make_probe("DEMO PROBE BEYOND", channel=2)
        self.add_reading(beyond, minutes_ago(60, seconds=1))  # strictly older: stale

        output, errors, raised = self.run_command()

        self.assertIsNotNone(raised)
        self.assertEqual(len(mail.outbox), 1)
        self.assertIn("DEMO PROBE BEYOND", mail.outbox[0].body)
        self.assertNotIn("DEMO PROBE BOUNDARY", mail.outbox[0].body)

    def test_shared_probe_is_reported_once_and_pre_assignment_reading_is_ignored(self):
        shared = self.make_probe("DEMO SHARED STALE", channel=1)
        other_zone = ThermalZone.objects.create(
            organization=self.organization, name="Second assigned zone"
        )
        ProbeLocationAssignment.objects.create(
            probe=shared, thermal_zone=other_zone, valid_from=NOW - timedelta(days=1)
        )
        not_yet_read = self.make_probe("DEMO PREASSIGNMENT READING", channel=2)
        ProbeLocationAssignment.objects.filter(probe=not_yet_read).update(
            valid_from=NOW - timedelta(minutes=30)
        )
        self.add_reading(not_yet_read, minutes_ago(90))

        stale = stale_collected_probes(now=NOW, threshold_minutes=60)

        self.assertEqual(
            [probe.code for probe in stale],
            ["DEMO PREASSIGNMENT READING", "DEMO SHARED STALE"],
        )

    def test_inactive_probe_is_never_reported(self):
        inactive = self.make_probe("DEMO PROBE INACTIVE", channel=1, active=False)
        self.add_reading(inactive, minutes_ago(7 * 60))
        self.make_probe("DEMO PROBE REPLACED", channel=2, active=False)

        output, errors, raised = self.run_command()

        self.assertIsNone(raised)
        self.assertEqual(mail.outbox, [])
        self.assertNotIn("DEMO PROBE INACTIVE", output)
        self.assertNotIn("DEMO PROBE REPLACED", output)

    def test_non_collected_probes_are_never_reported(self):
        manual = self.make_probe(
            "DEMO PROBE MANUAL", channel=1, probe_type=Probe.ProbeType.MANUAL
        )
        self.add_reading(manual, minutes_ago(7 * 60))

        output, errors, raised = self.run_command()

        self.assertIsNone(raised)
        self.assertEqual(mail.outbox, [])
        self.assertNotIn("DEMO PROBE MANUAL", output)

    def test_multiple_institutions_are_listed_in_one_email(self):
        first = self.make_probe("DEMO PROBE ONE", channel=1)
        self.add_reading(first, minutes_ago(120))
        second = self.make_probe(
            "DEMO PROBE TWO",
            channel=1,
            serial="DEMO-LOGGER-02",
            organization=self.other_organization,
            zone=self.other_zone,
        )
        self.add_reading(second, minutes_ago(75))

        output, errors, raised = self.run_command()

        self.assertIsNotNone(raised)
        self.assertEqual(len(mail.outbox), 1)
        body = mail.outbox[0].body
        self.assertIn("DEMO PROBE ONE", body)
        self.assertIn("institution: Demo institution", body)
        self.assertIn("DEMO PROBE TWO", body)
        self.assertIn("institution: Other demo institution", body)
        self.assertIn("120 min since last reading", body)
        self.assertIn("75 min since last reading", body)

    def test_at_most_one_email_per_hour_while_the_problem_lasts(self):
        probe = self.make_probe("DEMO PROBE STALE", channel=1)
        self.add_reading(probe, minutes_ago(90))

        self.run_command(now_values=[NOW])
        self.assertEqual(len(mail.outbox), 1)

        output, _, raised = self.run_command(now_values=[NOW + timedelta(minutes=30)])
        self.assertIsNotNone(raised)
        self.assertIn("less than an hour ago", output)
        self.assertEqual(len(mail.outbox), 1)

        # After the hour, the same stale probe alerts again.
        self.run_command(now_values=[NOW + timedelta(minutes=61)])
        self.assertEqual(len(mail.outbox), 2)
        self.assertEqual(
            [path.name for path in self.marker_files()],
            [f"{check_probe_freshness.ALERT_KEY}.sent"],
        )

    def test_no_admins_sends_nothing_but_still_exits_one(self):
        probe = self.make_probe("DEMO PROBE STALE", channel=1)
        self.add_reading(probe, minutes_ago(90))

        with self.settings(ADMINS=[]):
            output, errors, raised = self.run_command()

        self.assertIsNotNone(raised)
        self.assertIn("ADMINS is empty", output)
        self.assertEqual(mail.outbox, [])
        self.assertEqual(self.marker_files(), [])

    def test_dry_run_prints_the_report_and_sends_nothing(self):
        probe = self.make_probe("DEMO PROBE STALE", channel=1, location="Demo shelf")
        self.add_reading(probe, minutes_ago(90))

        output, errors, raised = self.run_command(dry_run=True)

        self.assertIsNotNone(raised)  # the exit code still reports staleness
        self.assertIn("DEMO PROBE STALE", output)
        self.assertIn("90 min since last reading", output)
        self.assertIn("Dry run: no email sent", output)
        self.assertEqual(mail.outbox, [])
        self.assertEqual(self.marker_files(), [])

    def test_condensed_bucket_tier_counts_as_last_reading(self):
        fresh = self.make_probe("DEMO PROBE BUCKET FRESH", channel=1)
        self.add_bucket(fresh, minutes_ago(5))  # no raw rows at all
        stale = self.make_probe("DEMO PROBE BUCKET STALE", channel=2)
        self.add_bucket(stale, minutes_ago(2 * 60))

        output, errors, raised = self.run_command()

        self.assertIsNotNone(raised)
        self.assertEqual(len(mail.outbox), 1)
        self.assertIn("DEMO PROBE BUCKET STALE", mail.outbox[0].body)
        self.assertIn("120 min since last reading", mail.outbox[0].body)
        self.assertNotIn("DEMO PROBE BUCKET FRESH", mail.outbox[0].body)

    def test_a_fresh_raw_reading_wins_over_a_stale_condensed_bucket(self):
        # Steady state after condensation: old buckets plus recent raw rows.
        probe = self.make_probe("DEMO PROBE MIXED TIERS", channel=1)
        self.add_bucket(probe, minutes_ago(120))
        self.add_reading(probe, minutes_ago(10))

        output, errors, raised = self.run_command()

        self.assertIsNone(raised)
        self.assertIn("less than 60 minutes old", output)
        self.assertEqual(mail.outbox, [])

    def test_probe_without_any_reading_is_stale(self):
        self.make_probe("DEMO PROBE NEVER READ", channel=1)

        output, errors, raised = self.run_command()

        self.assertIsNotNone(raised)
        self.assertEqual(len(mail.outbox), 1)
        self.assertIn("DEMO PROBE NEVER READ", mail.outbox[0].body)
        self.assertIn("no reading stored yet", mail.outbox[0].body)

    def test_the_whole_check_is_one_database_statement(self):
        probe = self.make_probe("DEMO PROBE STALE", channel=1)
        self.add_reading(probe, minutes_ago(90))

        with self.assertNumQueries(1):
            stale = stale_collected_probes(now=NOW, threshold_minutes=60)

        self.assertEqual([item.code for item in stale], ["DEMO PROBE STALE"])
        self.assertEqual(stale[0].minutes_since_last, 90)

    def test_a_sending_failure_is_reported_but_still_exits_one(self):
        probe = self.make_probe("DEMO PROBE STALE", channel=1)
        self.add_reading(probe, minutes_ago(90))

        with patch.object(
            check_probe_freshness, "mail_admins", side_effect=RuntimeError("SMTP down")
        ):
            output, errors, raised = self.run_command()

        self.assertIsNotNone(raised)
        self.assertIn("could not be sent", errors)
        self.assertEqual(mail.outbox, [])
        # No marker was recorded, so the next run retries the alert.
        self.assertEqual(self.marker_files(), [])

    def test_an_unwritable_throttle_marker_still_sends_and_exits_one(self):
        # An unwritable state directory makes _record_send fail with OSError.
        probe = self.make_probe("DEMO PROBE STALE", channel=1)
        self.add_reading(probe, minutes_ago(90))

        with patch.object(
            send_ops_alert, "_record_send", side_effect=OSError("read-only")
        ):
            output, errors, raised = self.run_command()

        # The email was sent and the error reported; the exit code still
        # reports the stale probes (1), and no marker was recorded.
        self.assertIsNotNone(raised)
        self.assertEqual(len(mail.outbox), 1)
        self.assertIn("throttle marker could not be written", errors)
        self.assertEqual(self.marker_files(), [])
