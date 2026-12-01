"""Email the admins when active collected probes have had no new reading for too long."""

from django.conf import settings
from django.core.mail import mail_admins
from django.core.management.base import BaseCommand, CommandError
from django.utils import timezone

from apps.measurements.management.commands import send_ops_alert
from apps.measurements.probe_freshness import (
    freshness_alert_message,
    stale_collected_probes,
)

# The one-email-per-hour throttle reuses the PR #84 marker helpers instead of
# duplicating them: the marker is keyed by this unit's name and lives in the
# same StateDirectory=polypbase-ops-alerts directory as the failure alerts.
ALERT_KEY = "polypbase-probe-freshness.service"


def _now():
    return timezone.now()


class Command(BaseCommand):
    help = (
        "Read-only check of iMinilide probe freshness: list the active collected probes "
        "whose latest reading (raw or condensed) is older than "
        "PROBE_FRESHNESS_THRESHOLD_MINUTES (default 60) and email them to the Django "
        "admins through mail_admins, at most one email per hour. Exit codes: "
        "0 = every active collected probe is fresh, 1 = stale probes were found "
        "(the email is still skipped when ADMINS is empty or throttled). "
        "--dry-run prints the report and sends nothing."
    )

    def add_arguments(self, parser):
        parser.add_argument(
            "--dry-run",
            action="store_true",
            help="Print the stale probes and send no email; no throttle marker is written.",
        )

    def handle(self, *args, **options):
        now = _now()
        threshold = settings.PROBE_FRESHNESS_THRESHOLD_MINUTES
        stale = stale_collected_probes(now=now, threshold_minutes=threshold)
        if not stale:
            self.stdout.write(
                f"All active collected probes have a reading less than {threshold} minutes old."
            )
            return
        report = freshness_alert_message(
            stale, threshold_minutes=threshold, local_now=timezone.localtime(now)
        )
        self.stdout.write(report)
        if options["dry_run"]:
            self.stdout.write("Dry run: no email sent, no throttle marker written.")
        else:
            self._send_alert(stale, now=now, threshold_minutes=threshold)
        raise CommandError(
            f"{len(stale)} active collected probe(s) have no reading "
            f"less than {threshold} minutes old."
        )

    def _send_alert(self, stale, *, now, threshold_minutes):
        if not settings.ADMINS:
            self.stdout.write("ADMINS is empty: no freshness alert email was sent.")
            return
        marker = send_ops_alert._marker_path(ALERT_KEY)
        last_sent = send_ops_alert._last_sent_at(marker)
        if (
            last_sent is not None
            and now.timestamp() - last_sent < send_ops_alert.THROTTLE_SECONDS
        ):
            self.stdout.write(
                "Freshness alert skipped: another alert was sent less than an hour ago."
            )
            return
        try:
            mail_admins(
                "Stale iMinilide probes: no new reading",
                freshness_alert_message(
                    stale,
                    threshold_minutes=threshold_minutes,
                    local_now=timezone.localtime(now),
                ),
            )
        except Exception as error:
            # Staleness is reported by the exit code regardless; without a marker
            # the next run retries the email.
            self.stderr.write(f"Probe freshness alert could not be sent: {error}")
            return
        try:
            send_ops_alert._record_send(marker, now.timestamp())
        except OSError:
            # The alert was sent; a missing marker only means one more email
            # within the hour.
            self.stderr.write("Ops-alert throttle marker could not be written.")
        self.stdout.write(
            f"Probe freshness alert email sent to {len(settings.ADMINS)} admin(s)."
        )
