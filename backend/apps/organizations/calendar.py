"""Institution working-calendar helpers backed by ``Organization.time_zone``.

All working-calendar dates (today, refused future dates, ISO weeks, weekly
planning, missing weeks, Overview) read the institution's stored IANA time zone
here instead of scattering ``ZoneInfo`` lookups or activating a global Django
time zone.
"""

from datetime import date, datetime, timedelta
from functools import lru_cache
from zoneinfo import ZoneInfo

from django.utils import timezone

from .models import DEFAULT_INSTITUTION_TIME_ZONE


@lru_cache(maxsize=128)
def _zone_info(name: str) -> ZoneInfo:
    return ZoneInfo(name)


def institution_zone(organization) -> ZoneInfo:
    """Return the ``ZoneInfo`` for ``organization`` (defaulting to Europe/Paris)."""
    name = getattr(organization, "time_zone", None) or DEFAULT_INSTITUTION_TIME_ZONE
    return _zone_info(name)


def institution_now(organization, *, now: datetime | None = None) -> datetime:
    """Return the current aware datetime in ``organization``'s time zone."""
    return timezone.localtime(now, institution_zone(organization))


def institution_localdate(organization, value: datetime | None = None) -> date:
    """Return ``value`` (or now) as a calendar date in ``organization``'s time zone."""
    return timezone.localdate(value, institution_zone(organization))


def institution_today(organization, *, now: datetime | None = None) -> date:
    """Return today's calendar date in ``organization``'s time zone."""
    return institution_localdate(organization, now)


def institution_week_start(organization, *, now: datetime | None = None) -> date:
    """Return the ISO Monday of the current week in ``organization``'s time zone."""
    today = institution_today(organization, now=now)
    return today - timedelta(days=today.weekday())


def institution_iso_week(
    organization, *, now: datetime | None = None
) -> tuple[int, int]:
    """Return ``(iso_year, iso_week)`` for today in ``organization``'s time zone."""
    iso = institution_today(organization, now=now).isocalendar()
    return iso.year, iso.week
