"""Tests for the shared institution working-calendar helpers."""

from datetime import date, datetime, timezone as dt_timezone
from unittest.mock import patch

from django.test import SimpleTestCase
from django.utils import timezone

from apps.organizations.calendar import (
    institution_iso_week,
    institution_localdate,
    institution_now,
    institution_today,
    institution_week_start,
    institution_zone,
)
from apps.organizations.models import Organization


class InstitutionCalendarHelperTests(SimpleTestCase):
    def setUp(self):
        self.paris = Organization(name="Paris", time_zone="Europe/Paris")
        self.tokyo = Organization(name="Tokyo", time_zone="Asia/Tokyo")
        self.new_york = Organization(name="New York", time_zone="America/New_York")

    def test_paris_matches_django_default_timezone_and_none_fallback(self):
        instant = datetime(2026, 6, 15, 22, 30, 0, tzinfo=dt_timezone.utc)
        self.assertEqual(
            str(institution_zone(self.paris)),
            str(timezone.get_default_timezone()),
        )
        self.assertEqual(institution_zone(None), institution_zone(self.paris))
        self.assertEqual(
            institution_today(self.paris, now=instant),
            timezone.localdate(instant, timezone.get_default_timezone()),
        )
        self.assertEqual(institution_today(None, now=instant), date(2026, 6, 16))
        self.assertEqual(
            institution_now(self.paris, now=instant),
            timezone.localtime(instant, timezone.get_default_timezone()),
        )

    def test_just_before_and_after_local_midnight_tokyo_and_new_york(self):
        # Asia/Tokyo is UTC+9: 14:59:59Z is 23:59:59 local; 15:00:00Z is 00:00:00 next day.
        before_tokyo = datetime(2026, 6, 15, 14, 59, 59, tzinfo=dt_timezone.utc)
        after_tokyo = datetime(2026, 6, 15, 15, 0, 0, tzinfo=dt_timezone.utc)
        self.assertEqual(
            institution_today(self.tokyo, now=before_tokyo), date(2026, 6, 15)
        )
        self.assertEqual(
            institution_today(self.tokyo, now=after_tokyo), date(2026, 6, 16)
        )
        # Paris is still on June 15 at both instants.
        self.assertEqual(
            institution_today(self.paris, now=before_tokyo), date(2026, 6, 15)
        )
        self.assertEqual(
            institution_today(self.paris, now=after_tokyo), date(2026, 6, 15)
        )

        # America/New_York in June is EDT (UTC-4): 03:59:59Z is 23:59:59 June 14; 04:00:00Z is 00:00:00 June 15.
        before_ny = datetime(2026, 6, 15, 3, 59, 59, tzinfo=dt_timezone.utc)
        after_ny = datetime(2026, 6, 15, 4, 0, 0, tzinfo=dt_timezone.utc)
        self.assertEqual(
            institution_today(self.new_york, now=before_ny), date(2026, 6, 14)
        )
        self.assertEqual(
            institution_today(self.new_york, now=after_ny), date(2026, 6, 15)
        )
        # Paris is already on June 15 at both instants.
        self.assertEqual(
            institution_today(self.paris, now=before_ny), date(2026, 6, 15)
        )
        self.assertEqual(institution_today(self.paris, now=after_ny), date(2026, 6, 15))

    def test_sunday_to_monday_iso_week_rollover_across_zones(self):
        # 2026-06-14 is Sunday (2026-W24); 2026-06-15 is Monday (2026-W25).
        # At 2026-06-14 15:00Z: Tokyo is Monday W25, Paris and New York are Sunday W24.
        instant = datetime(2026, 6, 14, 15, 0, 0, tzinfo=dt_timezone.utc)
        with patch("django.utils.timezone.now", return_value=instant):
            self.assertEqual(institution_today(self.tokyo), date(2026, 6, 15))
            self.assertEqual(institution_week_start(self.tokyo), date(2026, 6, 15))
            self.assertEqual(institution_iso_week(self.tokyo), (2026, 25))

            self.assertEqual(institution_today(self.paris), date(2026, 6, 14))
            self.assertEqual(institution_week_start(self.paris), date(2026, 6, 8))
            self.assertEqual(institution_iso_week(self.paris), (2026, 24))

            self.assertEqual(institution_today(self.new_york), date(2026, 6, 14))
            self.assertEqual(institution_week_start(self.new_york), date(2026, 6, 8))
            self.assertEqual(institution_iso_week(self.new_york), (2026, 24))

        # At 2026-06-14 22:30Z: Paris (CEST, UTC+2) is Monday W25; New York (EDT, UTC-4) is Sunday W24.
        instant_west = datetime(2026, 6, 14, 22, 30, 0, tzinfo=dt_timezone.utc)
        with patch("django.utils.timezone.now", return_value=instant_west):
            self.assertEqual(institution_iso_week(self.paris), (2026, 25))
            self.assertEqual(institution_iso_week(self.new_york), (2026, 24))

    def test_year_end_with_iso_week_53(self):
        # 2026 has 53 ISO weeks: 2026-12-28 (Mon) through 2027-01-03 (Sun) is 2026-W53.
        # 2027-01-04 (Mon) is 2027-W01.
        # At 2026-12-31 23:30Z: Tokyo is 2027-01-01 (still 2026-W53), Paris is 2027-01-01 (2026-W53),
        # New York is 2026-12-31 (2026-W53).
        new_year_instant = datetime(2026, 12, 31, 23, 30, 0, tzinfo=dt_timezone.utc)
        self.assertEqual(
            institution_today(self.tokyo, now=new_year_instant), date(2027, 1, 1)
        )
        self.assertEqual(
            institution_iso_week(self.tokyo, now=new_year_instant), (2026, 53)
        )
        self.assertEqual(
            institution_week_start(self.tokyo, now=new_year_instant), date(2026, 12, 28)
        )

        self.assertEqual(
            institution_today(self.new_york, now=new_year_instant), date(2026, 12, 31)
        )
        self.assertEqual(
            institution_iso_week(self.new_york, now=new_year_instant), (2026, 53)
        )

        # At 2027-01-03 15:00Z: Tokyo is Monday 2027-01-04 (2027-W01); Paris & NY are still 2026-W53.
        rollover = datetime(2027, 1, 3, 15, 0, 0, tzinfo=dt_timezone.utc)
        self.assertEqual(institution_today(self.tokyo, now=rollover), date(2027, 1, 4))
        self.assertEqual(institution_iso_week(self.tokyo, now=rollover), (2027, 1))
        self.assertEqual(
            institution_week_start(self.tokyo, now=rollover), date(2027, 1, 4)
        )

        self.assertEqual(institution_today(self.paris, now=rollover), date(2027, 1, 3))
        self.assertEqual(institution_iso_week(self.paris, now=rollover), (2026, 53))
        self.assertEqual(
            institution_week_start(self.paris, now=rollover), date(2026, 12, 28)
        )

        # At 2027-01-03 23:30Z: Paris (CET, UTC+1) is Monday 2027-01-04 (2027-W01);
        # New York (EST, UTC-5) is Sunday 2027-01-03 (2026-W53).
        rollover_west = datetime(2027, 1, 3, 23, 30, 0, tzinfo=dt_timezone.utc)
        self.assertEqual(institution_iso_week(self.paris, now=rollover_west), (2027, 1))
        self.assertEqual(
            institution_iso_week(self.new_york, now=rollover_west), (2026, 53)
        )

    def test_daylight_saving_transitions_in_new_york_and_paris(self):
        # America/New_York spring forward: 2026-03-08 02:00 EST -> 03:00 EDT.
        # Midnight before DST (2026-03-08 00:00 EST = 05:00Z): 04:59:59Z is Mar 7, 05:00:00Z is Mar 8.
        # Midnight after DST (2026-03-09 00:00 EDT = 04:00Z): 03:59:59Z is Mar 8, 04:00:00Z is Mar 9.
        self.assertEqual(
            institution_localdate(
                self.new_york, datetime(2026, 3, 8, 4, 59, 59, tzinfo=dt_timezone.utc)
            ),
            date(2026, 3, 7),
        )
        self.assertEqual(
            institution_localdate(
                self.new_york, datetime(2026, 3, 8, 5, 0, 0, tzinfo=dt_timezone.utc)
            ),
            date(2026, 3, 8),
        )
        self.assertEqual(
            institution_localdate(
                self.new_york, datetime(2026, 3, 9, 3, 59, 59, tzinfo=dt_timezone.utc)
            ),
            date(2026, 3, 8),
        )
        self.assertEqual(
            institution_localdate(
                self.new_york, datetime(2026, 3, 9, 4, 0, 0, tzinfo=dt_timezone.utc)
            ),
            date(2026, 3, 9),
        )

        # America/New_York fall back: 2026-11-01 02:00 EDT -> 01:00 EST.
        # Midnight before fallback (2026-11-01 00:00 EDT = 04:00Z); after fallback (2026-11-02 00:00 EST = 05:00Z).
        self.assertEqual(
            institution_localdate(
                self.new_york, datetime(2026, 11, 2, 4, 59, 59, tzinfo=dt_timezone.utc)
            ),
            date(2026, 11, 1),
        )
        self.assertEqual(
            institution_localdate(
                self.new_york, datetime(2026, 11, 2, 5, 0, 0, tzinfo=dt_timezone.utc)
            ),
            date(2026, 11, 2),
        )

        # Europe/Paris spring forward: 2026-03-29 02:00 CET -> 03:00 CEST.
        # Midnight after DST (2026-03-30 00:00 CEST = 2026-03-29 22:00Z).
        self.assertEqual(
            institution_localdate(
                self.paris, datetime(2026, 3, 29, 21, 59, 59, tzinfo=dt_timezone.utc)
            ),
            date(2026, 3, 29),
        )
        self.assertEqual(
            institution_localdate(
                self.paris, datetime(2026, 3, 29, 22, 0, 0, tzinfo=dt_timezone.utc)
            ),
            date(2026, 3, 30),
        )
