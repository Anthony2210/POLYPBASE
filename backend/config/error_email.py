"""Admin emails for errors, with flood protection.

Django's error email path (`mail_admins` on the `django.request` and
`django.security` loggers) has no built-in throttling, so this module provides
a handler that limits how many emails are sent per period. See `LOGGING` in
`config/settings.py`.
"""

import hashlib
import logging
import os
import time
import traceback
from pathlib import Path

from django.conf import settings
from django.core.mail import get_connection
from django.utils.log import AdminEmailHandler


logger = logging.getLogger(__name__)


def _now():
    """Wall-clock seconds; isolated in a function so tests can move it forward."""
    return time.time()


def error_fingerprint(record):
    """Return a stable key identifying one distinct error.

    Only the exception type and the innermost frame (where the exception was
    raised) count: exception messages often carry varying data (ids, submitted
    values), which must not multiply emails. The log message and the request
    path are likewise excluded, so the same failure reached through different
    URLs or with different messages throttles together.
    """
    exc_type, _exc_value, tb = record.exc_info or (None, None, None)
    if exc_type is not None:
        parts = [f"{exc_type.__module__}.{exc_type.__qualname__}"]
        frames = traceback.extract_tb(tb) if tb is not None else []
        if frames:
            innermost = frames[-1]
            parts.extend((innermost.filename, str(innermost.lineno), innermost.name))
        else:
            parts.append("<no frame>")
    else:
        # Security events (DisallowedHost, CSRF failures...) are logged without
        # an exception; the log call site is static per event type.
        parts = [record.name, record.pathname, str(record.lineno), record.funcName]
    digest = hashlib.sha256("\x00".join(parts).encode("utf-8", "replace")).hexdigest()
    return digest


def error_category(record):
    """Return the throttle stream of a record: "security" or "error".

    django.security records (DisallowedHost, CSRF failures...) get their own
    budget, so security noise can never use up the budget for real 500s.
    """
    return "security" if record.name.startswith("django.security") else "error"


class ThrottledAdminEmailHandler(AdminEmailHandler):
    """Email the admins about an error, with flood protection.

    At most one email per distinct error (fingerprint) per
    ERROR_EMAIL_THROTTLE_SECONDS, and at most ERROR_EMAIL_MAX_PER_PERIOD emails
    in total per period, with a separate budget per stream: "security" for
    django.security records, "error" for everything else, so security noise
    cannot use up the budget for real 500s. Send times are recorded in marker
    files named `<category>-<fingerprint>.sent` under
    settings.ERROR_EMAIL_THROTTLE_DIR (the service's private /tmp, shared by
    all Gunicorn workers; the markers disappear when the service stops, so
    the throttle resets on restart). The email is sent first and the marker
    is written only after a successful send, so a failed send does not
    consume the window; the failure is logged as one WARNING, and so is an
    email suppressed by the cap. If a marker cannot be written, the email has
    still been sent. Records flagged force_error_email (send_test_error_email
    --force) bypass the throttle without recording a send. `last_outcome` and
    `last_error` expose the most recent outcome to the send_test_error_email
    command.
    """

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.last_outcome = (
            None  # "sent" | "failed" | "throttled" | "capped" | "no_admins"
        )
        self.last_error = None
        self._send_succeeded = False
        self._send_error = None

    def emit(self, record):
        now = _now()
        self.last_error = None
        force = getattr(record, "force_error_email", False)
        category = error_category(record)
        if not settings.ADMINS:
            self.last_outcome = "no_admins"
            return
        if not force:
            if self._is_recently_sent(record, category, now):
                self.last_outcome = "throttled"
                return
            if self._cap_reached(category, now):
                self.last_outcome = "capped"
                logger.warning(
                    "Error email not sent: the %s stream reached the cap of %d "
                    "emails per %ds (ERROR_EMAIL_MAX_PER_PERIOD / "
                    "ERROR_EMAIL_THROTTLE_SECONDS).",
                    category,
                    settings.ERROR_EMAIL_MAX_PER_PERIOD,
                    settings.ERROR_EMAIL_THROTTLE_SECONDS,
                )
                return
        if self._send(record):
            self.last_outcome = "sent"
            if not force:
                self._record_sent(record, category, now)
        else:
            self.last_outcome = "failed"

    def connection(self):
        # fail_silently=False so a failed send raises instead of being
        # swallowed; send_mail catches it and reports it once, as a WARNING.
        return get_connection(backend=self.email_backend, fail_silently=False)

    def send_mail(self, subject, message, *args, **kwargs):
        kwargs.pop("fail_silently", None)
        try:
            super().send_mail(subject, message, *args, **kwargs)
        except Exception as error:
            self._send_error = error
            return
        self._send_succeeded = True

    def _send(self, record):
        """Run AdminEmailHandler.emit and return True when the email was sent."""
        self._send_succeeded = False
        self._send_error = None
        super().emit(record)
        if self._send_succeeded:
            return True
        if self._send_error is None:
            self._send_error = RuntimeError("the report could not be built or sent")
        self.last_error = self._send_error
        logger.warning(
            "Error email to ADMINS was not sent: %s: %s",
            type(self._send_error).__name__,
            self._send_error,
        )
        return False

    @staticmethod
    def _marker_path(record, category):
        directory = Path(settings.ERROR_EMAIL_THROTTLE_DIR)
        return directory / f"{category}-{error_fingerprint(record)}.sent"

    def _is_recently_sent(self, record, category, now):
        sent_at = self._read_sent_at(self._marker_path(record, category))
        return (
            sent_at is not None
            and now - sent_at < settings.ERROR_EMAIL_THROTTLE_SECONDS
        )

    def _cap_reached(self, category, now):
        period = settings.ERROR_EMAIL_THROTTLE_SECONDS
        directory = Path(settings.ERROR_EMAIL_THROTTLE_DIR)
        recent = self._count_recent(directory, category, period, now)
        return recent >= settings.ERROR_EMAIL_MAX_PER_PERIOD

    def _record_sent(self, record, category, now):
        period = settings.ERROR_EMAIL_THROTTLE_SECONDS
        directory = Path(settings.ERROR_EMAIL_THROTTLE_DIR)
        marker = self._marker_path(record, category)
        try:
            directory.mkdir(parents=True, exist_ok=True)
            self._prune(directory, period, now)
            partial = marker.with_name(f"{marker.name}.{os.getpid()}.partial")
            partial.write_text(f"{now:.0f}\n", encoding="ascii")
            os.replace(partial, marker)
        except OSError:
            logger.warning(
                "Error-email throttle marker could not be written; "
                "the email was still sent."
            )

    @staticmethod
    def _count_recent(directory, category, period, now):
        try:
            markers = list(directory.glob(f"{category}-*.sent"))
        except OSError:
            return 0
        count = 0
        for marker in markers:
            sent_at = ThrottledAdminEmailHandler._read_sent_at(marker)
            if sent_at is not None and now - sent_at < period:
                count += 1
        return count

    @staticmethod
    def _read_sent_at(marker):
        """Return when the marker was recorded, or None when there is none."""
        try:
            return float(marker.read_text(encoding="ascii").strip())
        except (OSError, ValueError):
            try:
                return marker.stat().st_mtime
            except OSError:
                return None

    @staticmethod
    def _prune(directory, period, now):
        """Delete markers older than the period so the directory stays small."""
        for old in directory.glob("*.sent"):
            sent_at = ThrottledAdminEmailHandler._read_sent_at(old)
            if sent_at is not None and now - sent_at >= period:
                try:
                    old.unlink()
                except OSError:
                    pass
