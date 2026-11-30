"""Send one short ops alert email when a monitored systemd unit fails."""

import os
import re
import tempfile
import time
from pathlib import Path

from django.conf import settings
from django.core.mail import mail_admins
from django.core.management.base import BaseCommand, CommandError
from django.utils import timezone

BACKUP_SERVICE_UNIT = "polypbase-backup.service"
# The nightly broker exits 3 only after the backup was written and verified
# but retention failed: the archive is safe, an admin just has to check the
# RETENTION journal lines. See docs/operations/deployment-operations.md.
EXIT_STATUS_MEANINGS = {
    (BACKUP_SERVICE_UNIT, "3"): "backup kept, retention failed",
}

# At most one alert email per unit per hour.
THROTTLE_SECONDS = 3600.0

# The alert unit's StateDirectory= exports the persistent marker directory
# here. The unit hardens PrivateTmp=true, so /tmp is a fresh mount on every
# activation and cannot hold throttle state between runs.
STATE_DIRECTORY_ENV = "STATE_DIRECTORY"
DEFAULT_THROTTLE_DIR = Path(tempfile.gettempdir()) / "polypbase-ops-alerts"

# systemd >= 251 passes the failed unit's result and exit status to OnFailure=
# handlers through these MONITOR_-prefixed variables (systemd.exec(5)). The
# unprefixed SERVICE_RESULT / EXIT_STATUS names are only set for the failing
# unit's own ExecStopPost commands, and stay as a fallback for pre-251
# systems. A manually started alert instance receives none of them.
SERVICE_RESULT_ENVS = ("MONITOR_SERVICE_RESULT", "SERVICE_RESULT")
EXIT_STATUS_ENVS = ("MONITOR_EXIT_STATUS", "EXIT_STATUS")

# The unit name reaches the throttle marker file name, so accept only the
# systemd name characters that cannot escape the throttle directory.
UNIT_NAME = re.compile(r"[A-Za-z0-9._@:-]+")


def _now():
    return time.time()


def _first_environment(names):
    """Return the first of these environment variables that carries a value."""
    for name in names:
        value = os.environ.get(name, "").strip()
        if value:
            return value
    return ""


def _throttle_directory():
    configured = os.environ.get(STATE_DIRECTORY_ENV, "").strip()
    if configured:
        return Path(configured.split(os.pathsep)[0])
    return DEFAULT_THROTTLE_DIR


def _marker_path(unit):
    return _throttle_directory() / f"{unit}.sent"


def _last_sent_at(marker):
    """Return when this unit last alerted, or None when it never did."""
    try:
        return float(marker.read_text(encoding="ascii").strip())
    except (OSError, ValueError):
        try:
            return marker.stat().st_mtime
        except OSError:
            return None


def _record_send(marker, now):
    marker.parent.mkdir(parents=True, exist_ok=True)
    partial = marker.with_name(f"{marker.name}.{os.getpid()}.partial")
    partial.write_text(f"{now:.0f}\n", encoding="ascii")
    os.replace(partial, marker)


def alert_message(unit, service_result, exit_status, local_now):
    """Compose the short alert body; journal lines are never included."""
    lines = [f"Unit: {unit}"]
    lines.append(
        f"Result: {service_result}" if service_result else "Result: not available"
    )
    if exit_status:
        meaning = EXIT_STATUS_MEANINGS.get((unit, exit_status))
        detail = f" - {meaning}" if meaning else ""
        lines.append(f"Exit status: {exit_status}{detail}")
    else:
        lines.append("Exit status: not available")
    lines.append(f"Time: {local_now.strftime('%Y-%m-%d %H:%M:%S %z')}")
    lines.extend(
        ["", "Inspect the journal on the VM:", "", f"    journalctl -u {unit}"]
    )
    return "\n".join(lines) + "\n"


class Command(BaseCommand):
    help = (
        "Send one short alert email to the Django admins for a failed systemd "
        "unit, through mail_admins. The message carries the unit name, the "
        "result and exit status when systemd provides them, the local time, "
        "and the journalctl command to run; it never includes journal lines. "
        "At most one alert is sent per unit per hour, and nothing is sent "
        "when ADMINS is empty."
    )

    def add_arguments(self, parser):
        parser.add_argument(
            "unit",
            help="Failed systemd unit name, for example polypbase-backup.service.",
        )

    def handle(self, *args, **options):
        unit = options["unit"].strip()
        if not UNIT_NAME.fullmatch(unit):
            raise CommandError(f"{options['unit']!r} is not a valid systemd unit name.")
        if not settings.ADMINS:
            self.stdout.write("ADMINS is empty: no ops alert email was sent.")
            return
        # Nothing monitors the alert unit itself: a failure here must not put
        # it in a failed state, so any alerting error is only reported on
        # stderr and the command still exits successfully.
        try:
            self._send_alert(unit)
        except Exception as error:
            self.stderr.write(f"Ops alert for {unit} could not be sent: {error}")

    def _send_alert(self, unit):
        marker = _marker_path(unit)
        now = _now()
        last_sent = _last_sent_at(marker)
        if last_sent is not None and now - last_sent < THROTTLE_SECONDS:
            self.stdout.write(
                f"Ops alert for {unit} skipped: another alert was sent less than an hour ago."
            )
            return
        service_result = _first_environment(SERVICE_RESULT_ENVS)
        exit_status = _first_environment(EXIT_STATUS_ENVS)
        mail_admins(
            f"{unit} failed",
            alert_message(unit, service_result, exit_status, timezone.localtime()),
        )
        try:
            _record_send(marker, now)
        except OSError:
            # The alert was sent; a missing marker only means a repeated
            # failure within the hour can send one more email.
            self.stderr.write("Ops-alert throttle marker could not be written.")
        self.stdout.write(
            f"Ops alert email sent for {unit} to {len(settings.ADMINS)} admin(s)."
        )
