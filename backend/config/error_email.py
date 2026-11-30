"""Admin emails for unhandled errors, with flood protection.

Django's error email path (`mail_admins` on the `django.request` logger) has no
built-in throttling, so this module provides a handler that sends at most one
email per distinct error per period. See `LOGGING` in `config/settings.py`.
"""

import hashlib
import logging
import os
import tempfile
import time
import traceback
from pathlib import Path

from django.conf import settings
from django.utils.log import AdminEmailHandler


logger = logging.getLogger(__name__)

DEFAULT_THROTTLE_DIR = Path(tempfile.gettempdir()) / "polypbase-error-emails"


def _now():
    """Wall-clock seconds; isolated in a function so tests can move it forward."""
    return time.time()


def error_fingerprint(record):
    """Return a stable key identifying one distinct error.

    The log message and request path are deliberately excluded: the same
    failure reached through different URLs must throttle together.
    """
    exc_type, exc_value, tb = record.exc_info or (None, None, None)
    parts = []
    if exc_type is not None:
        parts.append(f"{exc_type.__module__}.{exc_type.__qualname__}")
        parts.append(str(exc_value))
        frames = traceback.extract_tb(tb) if tb is not None else []
        if frames:
            innermost = frames[-1]
            parts.extend((innermost.filename, str(innermost.lineno), innermost.name))
    else:
        parts.extend((record.getMessage(), record.pathname, str(record.lineno)))
    digest = hashlib.sha256("\x00".join(parts).encode("utf-8", "replace")).hexdigest()
    return digest


class ThrottledAdminEmailHandler(AdminEmailHandler):
    """Email the admins about an error, at most once per distinct error per period.

    Each send is recorded in a small marker file named after the error
    fingerprint. The marker directory lives in the service's private /tmp,
    which systemd shares between all Gunicorn workers of the service, so the
    limit holds across workers. When a marker cannot be written, the email is
    still sent: reporting the error matters more than throttling.
    """

    def emit(self, record):
        # A record flagged by send_test_error_email --force bypasses the
        # throttle and does not record a send, so a test cannot suppress
        # later real error emails.
        if getattr(record, "force_error_email", False):
            super().emit(record)
            return
        if self._is_throttled(record):
            return
        super().emit(record)

    def _is_throttled(self, record):
        period = getattr(settings, "ERROR_EMAIL_THROTTLE_SECONDS", 3600)
        directory = Path(
            getattr(settings, "ERROR_EMAIL_THROTTLE_DIR", DEFAULT_THROTTLE_DIR)
        )
        fingerprint = error_fingerprint(record)
        now = _now()
        marker = directory / f"{fingerprint}.sent"
        sent_at = self._read_sent_at(marker)
        if sent_at is not None and now - sent_at < period:
            return True
        try:
            directory.mkdir(parents=True, exist_ok=True)
            self._prune(directory, period, now)
            partial = marker.with_name(f"{fingerprint}.{os.getpid()}.partial")
            partial.write_text(f"{now:.0f}\n", encoding="ascii")
            os.replace(partial, marker)
        except OSError:
            logger.warning("Error-email throttle marker could not be written.")
        return False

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
