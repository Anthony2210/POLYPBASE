"""Tests for GET /api/boxes/<box_id>/missing-measurement-weeks/."""

from datetime import date, datetime, timedelta, timezone as utc_timezone
from unittest.mock import patch
from zoneinfo import ZoneInfo

from django.contrib.auth import get_user_model
from django.db import connection
from django.test import override_settings
from django.test.utils import CaptureQueriesContext
from django.urls import reverse
from django.utils import timezone

from apps.accounts.models import OrganizationMembership
from apps.audit.models import AuditLog
from apps.measurements.models import BiologicalMeasurement
from apps.measurements.services import create_box_creation_measurement
from apps.taxonomy.models import Species, Strain

from .missing_measurement_weeks import (
    box_missing_measurement_weeks,
    evaluate_week_fillability,
)
from .models import (
    Box,
    BoxLocation,
    BoxMovement,
    SubcultureEvent,
    ThermalZone,
)
from .polyp_state import resolve_current_polyp_state
from .services import (
    create_subculture,
    deactivate_box,
    qualify_pending_box,
    reactivate_box,
    set_box_planned_weekday,
)
from .test_box_planned_weekday import PlannedWeekdayTestBase, Role

PARIS = ZoneInfo("Europe/Paris")


def paris(year, month, day, hour=12, minute=0):
    return datetime(year, month, day, hour, minute, tzinfo=PARIS)


@override_settings(SECURE_SSL_REDIRECT=False, TIME_ZONE="Europe/Paris")
class MissingMeasurementWeeksAPITests(PlannedWeekdayTestBase):
    def setUp(self):
        super().setUp()
        # Wednesday 2026-10-14 (ISO week 2026-W42, Monday 2026-10-12).
        # Previous ISO week is 2026-W41 (Monday 2026-10-05).
        self.now = paris(2026, 10, 14, 12)
        self.today = self.now.date()
        self.configure(
            self.box,
            weekday=3,
            entered_on=date(2026, 9, 7),
        )
        self.client.force_login(self.admin)

    def configure(self, box, *, weekday, entered_on=date(2026, 9, 7), status=None):
        updates = {"planned_weekday": weekday, "entered_on": entered_on}
        if status is not None:
            updates["status"] = status
        Box.objects.filter(pk=box.pk).update(**updates)
        box.refresh_from_db()
        return box

    def record(self, box, day, *, polyp_count=10, ephyrae_count=0, **kwargs):
        return BiologicalMeasurement.objects.create(
            box=box,
            measured_on=day,
            polyp_count=polyp_count,
            ephyrae_count=ephyrae_count,
            **kwargs,
        )

    def fetch(self, box_id=None, *, instant=None, org=None, include_org_header=True):
        target = self.box.pk if box_id is None else box_id
        headers = {}
        if include_org_header:
            headers["HTTP_X_ORGANIZATION_ID"] = str((org or self.org).pk)
        with patch.object(timezone, "now", return_value=instant or self.now):
            return self.client.get(
                reverse("api_box_missing_measurement_weeks", args=[target]),
                **headers,
            )

    def test_regular_weeks_with_gaps_preserves_zero_and_separates_current_week(self):
        # Range: 2026-W37 (2026-09-07) through 2026-W41 (2026-10-05); current: 2026-W42.
        # Record W37 (regular), W39 (explicit 0/0 scientific measurement), and W42 (current).
        # Gaps: W38 (2026-09-14), W40 (2026-09-28), W41 (2026-10-05).
        self.record(self.box, date(2026, 9, 9), polyp_count=12, ephyrae_count=2)
        self.record(self.box, date(2026, 9, 23), polyp_count=0, ephyrae_count=0)

        response = self.fetch()
        self.assertEqual(response.status_code, 200)
        payload = response.json()

        self.assertEqual(payload["box_id"], self.box.pk)
        self.assertEqual(payload["reference_date"], "2026-10-14")
        self.assertEqual(payload["range_start_week"], "2026-09-07")
        self.assertEqual(payload["range_end_week"], "2026-10-05")
        self.assertEqual(
            payload["current_week"],
            {
                "week_start": "2026-10-12",
                "iso_week": "2026-W42",
                "status": "current",
                "has_measurement": False,
                "has_bonus_record": False,
                "can_fill": True,
                "cannot_fill_reason": None,
            },
        )
        self.assertEqual(
            payload["missing_weeks"],
            [
                {
                    "week_start": "2026-10-05",
                    "iso_week": "2026-W41",
                    "has_bonus_record": False,
                    "can_fill": True,
                    "cannot_fill_reason": None,
                },
                {
                    "week_start": "2026-09-28",
                    "iso_week": "2026-W40",
                    "has_bonus_record": False,
                    "can_fill": True,
                    "cannot_fill_reason": None,
                },
                {
                    "week_start": "2026-09-14",
                    "iso_week": "2026-W38",
                    "has_bonus_record": False,
                    "can_fill": True,
                    "cannot_fill_reason": None,
                },
            ],
        )

        # Adding an ordinary 0/0 reading in the current week marks it recorded.
        self.record(self.box, date(2026, 10, 14), polyp_count=0, ephyrae_count=0)
        recorded = self.fetch().json()
        self.assertEqual(
            recorded["current_week"],
            {
                "week_start": "2026-10-12",
                "iso_week": "2026-W42",
                "status": "current",
                "has_measurement": True,
                "has_bonus_record": False,
                "can_fill": False,
                "cannot_fill_reason": "already_recorded",
            },
        )

    def test_inactive_interval_excluded_and_prior_active_gaps_not_fillable_when_inactive(
        self,
    ):
        # Active from W37 (2026-09-07); W37 recorded, W38 missed.
        # Deactivated on Monday W39 (2026-09-21) and still inactive on W42.
        # W39..W41 are inactive and excluded; W38 stays reported as missing,
        # but cannot be filled because the box is currently inactive.
        self.record(self.box, date(2026, 9, 9))
        with patch.object(timezone, "now", return_value=paris(2026, 9, 21, 9)):
            deactivate_box(box=self.box, user=self.admin, reason="Stopped for test")

        payload = self.fetch().json()
        self.assertEqual(
            payload["missing_weeks"],
            [
                {
                    "week_start": "2026-09-14",
                    "iso_week": "2026-W38",
                    "has_bonus_record": False,
                    "can_fill": False,
                    "cannot_fill_reason": "inactive",
                }
            ],
        )
        self.assertEqual(payload["current_week"]["can_fill"], False)
        self.assertEqual(payload["current_week"]["cannot_fill_reason"], "inactive")

    def test_partly_inactive_week_follows_overview_planned_day_rule(self):
        # Planned weekday is Wednesday (3).
        # Box A deactivated Tuesday W40 -> inactive on planned Wednesday -> W40 excluded.
        # Box B deactivated Thursday W40 -> active on planned Wednesday -> W40 included.
        # Box C deactivated Wednesday W40 -> end-of-day is inactive -> W40 excluded.
        box_tue = self.configure(
            self.make_box("AWD-QA-1.010"), weekday=3, entered_on=date(2026, 9, 28)
        )
        box_wed = self.configure(
            self.make_box("AWD-QA-1.011"), weekday=3, entered_on=date(2026, 9, 28)
        )
        box_thu = self.configure(
            self.make_box("AWD-QA-1.012"), weekday=3, entered_on=date(2026, 9, 28)
        )
        for box, stop_at in (
            (box_tue, paris(2026, 9, 29, 10)),
            (box_wed, paris(2026, 9, 30, 10)),
            (box_thu, paris(2026, 10, 1, 10)),
        ):
            with patch.object(timezone, "now", return_value=stop_at):
                deactivate_box(box=box, user=self.admin, reason="Mid-week stop")

        self.assertEqual(self.fetch(box_tue.pk).json()["missing_weeks"], [])
        self.assertEqual(self.fetch(box_wed.pk).json()["missing_weeks"], [])
        self.assertEqual(
            [row["iso_week"] for row in self.fetch(box_thu.pk).json()["missing_weeks"]],
            ["2026-W40"],
        )

    def test_reactivated_box_excludes_inactive_interval_and_prior_active_period(self):
        # Active W36..W37 (gap in W37), deactivated Monday W38 (2026-09-14),
        # inactive W38..W39, reactivated Tuesday W40 (2026-09-29) before
        # planned Wednesday (3), no measurements in W40 or W41.
        # Following weekly_planning.py:61, reactivation starts a new obligation:
        # W36..W39 are excluded, W40 and W41 are missing and fillable.
        self.configure(self.box, weekday=3, entered_on=date(2026, 8, 31))
        self.record(self.box, date(2026, 9, 2))
        with patch.object(timezone, "now", return_value=paris(2026, 9, 14, 9)):
            self.box = deactivate_box(box=self.box, user=self.admin, reason="Pause")
        with patch.object(timezone, "now", return_value=paris(2026, 9, 29, 9)):
            self.box = reactivate_box(
                box=self.box, user=self.admin, thermal_zone=self.zone
            )

        payload = self.fetch().json()
        self.assertEqual(
            [row["iso_week"] for row in payload["missing_weeks"]],
            ["2026-W41", "2026-W40"],
        )
        self.assertTrue(all(row["can_fill"] for row in payload["missing_weeks"]))

        # When reactivated Thursday W40 (after planned Wednesday), W40 is excluded
        # and only W41 is missing.
        late = self.configure(
            self.make_box("AWD-QA-1.015"), weekday=3, entered_on=date(2026, 8, 31)
        )
        with patch.object(timezone, "now", return_value=paris(2026, 9, 14, 9)):
            late = deactivate_box(box=late, user=self.admin, reason="Pause")
        with patch.object(timezone, "now", return_value=paris(2026, 10, 1, 9)):
            late = reactivate_box(box=late, user=self.admin, thermal_zone=self.zone)
        self.assertEqual(
            [row["iso_week"] for row in self.fetch(late.pk).json()["missing_weeks"]],
            ["2026-W41"],
        )

    def test_pending_review_box_and_qualified_box_follow_lifecycle_transitions(self):
        pending = self.configure(
            self.make_box("AWD-QA-1.018", status=Box.Status.PENDING_REVIEW),
            weekday=3,
            entered_on=date(2026, 9, 7),
        )
        self.assertEqual(self.fetch(pending.pk).json()["missing_weeks"], [])

        # Qualify to active on Tuesday W40 (before planned Wednesday W40).
        with patch.object(timezone, "now", return_value=paris(2026, 9, 29, 10)):
            qualify_pending_box(
                box=pending, target_status=Box.Status.ACTIVE, user=self.admin
            )
        self.assertEqual(
            [row["iso_week"] for row in self.fetch(pending.pk).json()["missing_weeks"]],
            ["2026-W41", "2026-W40"],
        )

    def test_planned_weekday_history_and_unscheduled_box_follow_dm026(self):
        # Unscheduled box (planned_weekday=None, no history) has no missed weeks.
        unscheduled = self.configure(
            self.make_box("AWD-QA-1.020"), weekday=None, entered_on=date(2026, 9, 7)
        )
        self.assertEqual(self.fetch(unscheduled.pk).json()["missing_weeks"], [])

        # Start with weekday=5 (Friday) from W37.
        # On Wednesday W39 (2026-09-23), change Friday -> Monday (1):
        #   W37, W38: Friday in force -> missed.
        #   W39: Monday had 5, Friday had 1 -> NO obligation day in W39 -> NOT missed!
        #   W40: Monday in force -> missed.
        # On Tuesday W41 (2026-10-06), clear Monday -> None:
        #   W41: Monday (2026-10-05) had 1 in force -> missed!
        self.configure(self.box, weekday=5, entered_on=date(2026, 9, 7))
        with patch.object(timezone, "now", return_value=paris(2026, 9, 23, 10)):
            set_box_planned_weekday(
                box=self.box,
                organization=self.org,
                planned_weekday=1,
                user=self.admin,
            )
        with patch.object(timezone, "now", return_value=paris(2026, 10, 6, 10)):
            set_box_planned_weekday(
                box=self.box,
                organization=self.org,
                planned_weekday=None,
                user=self.admin,
            )

        payload = self.fetch().json()
        self.assertEqual(
            [row["iso_week"] for row in payload["missing_weeks"]],
            ["2026-W41", "2026-W40", "2026-W38", "2026-W37"],
        )

    def test_box_without_entered_on_starts_from_first_recorded_event_and_masks_foreign_periods(
        self,
    ):
        legacy = self.configure(
            self.make_box("AWD-QA-1.030"), weekday=3, entered_on=None
        )
        # No recorded events at all -> range_start_week is None, no missing weeks.
        empty = self.fetch(legacy.pk).json()
        self.assertIsNone(empty["range_start_week"])
        self.assertEqual(empty["missing_weeks"], [])

        # A foreign BoxLocation earlier than local events must be masked/ignored.
        foreign_zone = ThermalZone.objects.create(
            organization=self.other_org, name="Partner cabinet"
        )
        BoxLocation.objects.create(
            box=legacy,
            thermal_zone=foreign_zone,
            starts_at=paris(2026, 7, 1, 10),
        )
        foreign_only = self.fetch(legacy.pk).json()
        self.assertIsNone(foreign_only["range_start_week"])
        self.assertEqual(foreign_only["missing_weeks"], [])

        # First local recorded event is a measurement in W38 (2026-09-16).
        self.record(legacy, date(2026, 9, 16), polyp_count=5)
        from_measurement = self.fetch(legacy.pk).json()
        self.assertEqual(from_measurement["range_start_week"], "2026-09-14")
        self.assertEqual(
            [row["iso_week"] for row in from_measurement["missing_weeks"]],
            ["2026-W41", "2026-W40", "2026-W39"],
        )
        # Admin can fill all of them (no entered_on lower date bound).
        self.assertTrue(
            all(row["can_fill"] for row in from_measurement["missing_weeks"])
        )

        # An earlier local BoxLocation (2026-09-07, W37) pulls the start back to W37.
        BoxLocation.objects.create(
            box=legacy,
            thermal_zone=self.zone,
            starts_at=paris(2026, 9, 7, 9),
        )
        from_location = self.fetch(legacy.pk).json()
        self.assertEqual(from_location["range_start_week"], "2026-09-07")
        self.assertEqual(
            [row["iso_week"] for row in from_location["missing_weeks"]],
            ["2026-W41", "2026-W40", "2026-W39", "2026-W37"],
        )

        # An earlier BoxMovement (even with masked foreign zone, #116 keeps timestamp)
        # pulls the start back to W36 (2026-08-31).
        BoxMovement.objects.create(
            box=legacy,
            from_thermal_zone=None,
            to_thermal_zone=foreign_zone,
            moved_at=paris(2026, 9, 1, 9),
            kind=BoxMovement.Kind.UNCLASSIFIED,
        )
        from_movement = self.fetch(legacy.pk).json()
        self.assertEqual(from_movement["range_start_week"], "2026-08-31")
        self.assertEqual(
            [row["iso_week"] for row in from_movement["missing_weeks"]],
            ["2026-W41", "2026-W40", "2026-W39", "2026-W37", "2026-W36"],
        )

        # An earlier SubcultureEvent pulls the start back to W35 (2026-08-24).
        SubcultureEvent.objects.create(
            parent_box=legacy,
            event_date=date(2026, 8, 25),
        )
        from_subculture = self.fetch(legacy.pk).json()
        self.assertEqual(from_subculture["range_start_week"], "2026-08-24")
        self.assertEqual(
            [row["iso_week"] for row in from_subculture["missing_weeks"]],
            ["2026-W41", "2026-W40", "2026-W39", "2026-W37", "2026-W36", "2026-W35"],
        )

    def test_technician_versus_admin_and_viewer_can_fill_rules(self):
        # Missing weeks: W41 (previous week), W40 (2 weeks ago), W39 (3 weeks ago).
        self.configure(self.box, weekday=3, entered_on=date(2026, 9, 21))

        # Admin can fill every past week and the current week.
        self.client.force_login(self.admin)
        admin_data = self.fetch().json()
        self.assertEqual(
            [
                (row["iso_week"], row["can_fill"], row["cannot_fill_reason"])
                for row in admin_data["missing_weeks"]
            ],
            [
                ("2026-W41", True, None),
                ("2026-W40", True, None),
                ("2026-W39", True, None),
            ],
        )
        self.assertTrue(admin_data["current_week"]["can_fill"])
        self.assertIsNone(admin_data["current_week"]["cannot_fill_reason"])

        # Technician can fill only current and previous ISO week (W42, W41).
        self.client.force_login(self.technician)
        tech_data = self.fetch().json()
        self.assertEqual(
            [
                (row["iso_week"], row["can_fill"], row["cannot_fill_reason"])
                for row in tech_data["missing_weeks"]
            ],
            [
                ("2026-W41", True, None),
                ("2026-W40", False, "too_old_for_technician"),
                ("2026-W39", False, "too_old_for_technician"),
            ],
        )
        self.assertTrue(tech_data["current_week"]["can_fill"])
        self.assertIsNone(tech_data["current_week"]["cannot_fill_reason"])

        # Viewer can read the endpoint, but cannot fill any week.
        self.client.force_login(self.viewer)
        viewer_data = self.fetch().json()
        self.assertEqual(
            [
                (row["iso_week"], row["can_fill"], row["cannot_fill_reason"])
                for row in viewer_data["missing_weeks"]
            ],
            [
                ("2026-W41", False, "role_read_only"),
                ("2026-W40", False, "role_read_only"),
                ("2026-W39", False, "role_read_only"),
            ],
        )
        self.assertFalse(viewer_data["current_week"]["can_fill"])
        self.assertEqual(
            viewer_data["current_week"]["cannot_fill_reason"], "role_read_only"
        )

        # Superuser without an active membership in the institution can read
        # (get_authorized_organizations includes superusers), but cannot write
        # measurements (get_active_measurement_role returns None -> role_read_only).
        superuser = get_user_model().objects.create_superuser(
            username="missing-weeks-su",
            email="missing-weeks-su@example.org",
            password="secret",
        )
        self.client.force_login(superuser)
        su_data = self.fetch().json()
        self.assertEqual(su_data["current_week"]["can_fill"], False)
        self.assertEqual(
            su_data["current_week"]["cannot_fill_reason"], "role_read_only"
        )

    def test_before_creation_reason_and_creation_week_boundaries(self):
        # Box entered on Thursday W41 (2026-10-08), planned Wednesday (3):
        # Wednesday W41 (2026-10-07) precedes entered_on -> W41 is not an obligation.
        self.configure(self.box, weekday=3, entered_on=date(2026, 10, 8))
        self.assertEqual(self.fetch().json()["missing_weeks"], [])

        # Planned Friday (5): Friday W41 (2026-10-09) >= entered_on -> W41 is missing
        # and fillable on Thu/Fri/Sat/Sun of W41.
        self.configure(self.box, weekday=5, entered_on=date(2026, 10, 8))
        payload = self.fetch().json()
        self.assertEqual(
            payload["missing_weeks"],
            [
                {
                    "week_start": "2026-10-05",
                    "iso_week": "2026-W41",
                    "has_bonus_record": False,
                    "can_fill": True,
                    "cannot_fill_reason": None,
                }
            ],
        )

        # Direct rule check: a week ending before box.entered_on reports before_creation.
        self.assertEqual(
            evaluate_week_fillability(
                box=self.box,
                week_start=date(2026, 9, 28),
                role=Role.ADMIN,
                today=self.today,
            ),
            (False, "before_creation"),
        )
        # Raw DB edge case: entered_on after today blocks current_week with before_creation.
        self.configure(self.box, weekday=3, entered_on=date(2026, 10, 16))
        future_entry = self.fetch().json()
        self.assertEqual(future_entry["missing_weeks"], [])
        self.assertEqual(future_entry["current_week"]["can_fill"], False)
        self.assertEqual(
            future_entry["current_week"]["cannot_fill_reason"], "before_creation"
        )

    def test_bonus_only_weeks_and_duplicate_evidence_do_not_complete_a_week(self):
        # Creation bonus record in W40 (2026-09-28) does not complete W40.
        self.configure(self.box, weekday=3, entered_on=date(2026, 9, 28))
        with patch.object(timezone, "now", return_value=paris(2026, 9, 28, 10)):
            bonus = create_box_creation_measurement(
                box=self.box,
                user=self.admin,
                measured_on=date(2026, 9, 28),
                polyp_count=15,
            )
        # Retained duplicate evidence in W40 also does not complete W40.
        BiologicalMeasurement.objects.create(
            box=self.box,
            measured_on=date(2026, 9, 30),
            polyp_count=15,
            duplicate_of=bonus,
        )
        # Future-dated record does not complete W41 or current week.
        BiologicalMeasurement.objects.create(
            box=self.box,
            measured_on=date(2026, 10, 15),
            polyp_count=20,
        )

        payload = self.fetch().json()
        self.assertEqual(
            payload["missing_weeks"],
            [
                {
                    "week_start": "2026-10-05",
                    "iso_week": "2026-W41",
                    "has_bonus_record": False,
                    "can_fill": True,
                    "cannot_fill_reason": None,
                },
                {
                    "week_start": "2026-09-28",
                    "iso_week": "2026-W40",
                    "has_bonus_record": True,
                    "can_fill": True,
                    "cannot_fill_reason": None,
                },
            ],
        )
        self.assertFalse(payload["current_week"]["has_measurement"])

        # Transplant child bonus record also leaves its creation week missing
        # until an ordinary measurement is recorded.
        parent = self.configure(
            self.make_box("AWD-QA-1.040"), weekday=3, entered_on=date(2026, 9, 28)
        )
        self.record(parent, date(2026, 9, 28), polyp_count=20)
        with patch.object(timezone, "now", return_value=paris(2026, 9, 28, 11)):
            parent.refresh_from_db()
            _, (child,) = create_subculture(
                parent_box=parent,
                user=self.technician,
                organization=self.org,
                expected_current_state_revision=resolve_current_polyp_state(parent)[
                    "revision"
                ],
                children=[{"thermal_zone": self.zone, "allocated_polyps": 5}],
            )
        Box.objects.filter(pk=child.pk).update(entered_on=date(2026, 9, 28))
        child_payload = self.fetch(child.pk).json()
        self.assertEqual(
            [
                (r["iso_week"], r["has_bonus_record"])
                for r in child_payload["missing_weeks"]
            ],
            [("2026-W41", False), ("2026-W40", True)],
        )

    def test_fixed_query_count_independent_of_history_length(self):
        # Short history (3 weeks, 1 measurement).
        self.configure(self.box, weekday=3, entered_on=date(2026, 9, 21))
        self.record(self.box, date(2026, 9, 23))

        # Warm preferences and session middleware before measuring HTTP queries.
        self.assertEqual(self.fetch().status_code, 200)
        with CaptureQueriesContext(connection) as short_queries:
            short_resp = self.fetch()
        self.assertEqual(short_resp.status_code, 200)
        self.assertEqual(len(short_resp.json()["missing_weeks"]), 2)
        baseline = len(short_queries)

        # Service-level budget with entered_on set: exactly 4 SQL queries
        # (role, canonical measurements, weekday changes, lifecycle audits).
        with self.assertNumQueries(4):
            box_missing_measurement_weeks(
                box=self.box, user=self.admin, today=self.today, tz=PARIS
            )

        # Long history (60 weeks, 20 measurements, multiple weekday changes and
        # lifecycle transitions) must use the exact same number of SQL queries.
        long_box = self.configure(
            self.make_box("AWD-QA-1.050"), weekday=3, entered_on=date(2025, 8, 18)
        )
        for offset in range(0, 60, 3):
            self.record(long_box, date(2025, 8, 20) + timedelta(weeks=offset))
        for new_day, at in (
            (5, paris(2025, 11, 5, 10)),
            (2, paris(2026, 2, 10, 10)),
            (3, paris(2026, 5, 12, 10)),
        ):
            with patch.object(timezone, "now", return_value=at):
                set_box_planned_weekday(
                    box=long_box,
                    organization=self.org,
                    planned_weekday=new_day,
                    user=self.admin,
                )
        with patch.object(timezone, "now", return_value=paris(2026, 1, 12, 10)):
            long_box = deactivate_box(box=long_box, user=self.admin, reason="Pause")
        with patch.object(timezone, "now", return_value=paris(2026, 2, 2, 10)):
            long_box = reactivate_box(
                box=long_box, user=self.admin, thermal_zone=self.zone
            )

        with self.assertNumQueries(4):
            box_missing_measurement_weeks(
                box=long_box, user=self.admin, today=self.today, tz=PARIS
            )
        with self.assertNumQueries(baseline):
            long_resp = self.fetch(long_box.pk)
        self.assertEqual(long_resp.status_code, 200)
        self.assertGreater(len(long_resp.json()["missing_weeks"]), 20)

        # Legacy box without entered_on also keeps a fixed query count (7 service
        # queries: the 4 above plus 3 MIN() aggregates for location/movement/subculture)
        # regardless of how many rows exist.
        legacy_small = self.configure(
            self.make_box("AWD-QA-1.051"), weekday=3, entered_on=None
        )
        self.record(legacy_small, date(2026, 9, 23))
        with self.assertNumQueries(7):
            box_missing_measurement_weeks(
                box=legacy_small, user=self.admin, today=self.today, tz=PARIS
            )
        with CaptureQueriesContext(connection) as legacy_short_queries:
            self.assertEqual(self.fetch(legacy_small.pk).status_code, 200)
        legacy_budget = len(legacy_short_queries)

        legacy_large = self.configure(
            self.make_box("AWD-QA-1.052"), weekday=3, entered_on=None
        )
        for offset in range(10):
            day = date(2026, 1, 7) + timedelta(weeks=offset * 2)
            self.record(legacy_large, day)
            BoxLocation.objects.create(
                box=legacy_large,
                thermal_zone=self.zone,
                starts_at=paris(day.year, day.month, day.day, 8),
                ends_at=paris(day.year, day.month, day.day, 18),
            )
            BoxMovement.objects.create(
                box=legacy_large,
                from_thermal_zone=None,
                to_thermal_zone=self.zone,
                moved_at=paris(day.year, day.month, day.day, 9),
                kind=BoxMovement.Kind.UNCLASSIFIED,
            )
        with self.assertNumQueries(7):
            box_missing_measurement_weeks(
                box=legacy_large, user=self.admin, today=self.today, tz=PARIS
            )
        with self.assertNumQueries(legacy_budget):
            self.assertEqual(self.fetch(legacy_large.pk).status_code, 200)

    def test_institution_scoping_authentication_and_foreign_audit_isolation(self):
        foreign_species = Species.objects.create(
            scientific_name="Aurelia foreign", genus_species_code="AFG"
        )
        foreign_strain = Strain.objects.create(
            species=foreign_species, organization=self.other_org, code="AFG-QA-1"
        )
        foreign_box = Box.objects.create(
            organization=self.other_org,
            strain=foreign_strain,
            global_code="AFG-QA-1.001",
            box_number="001",
            planned_weekday=3,
            entered_on=date(2026, 9, 7),
        )

        # Unauthenticated request is refused.
        self.client.logout()
        self.assertEqual(self.fetch().status_code, 403)

        # Missing X-Organization-Id header is refused.
        self.client.force_login(self.admin)
        self.assertEqual(self.fetch(include_org_header=False).status_code, 403)

        # Unauthorized institution header is refused.
        self.assertEqual(self.fetch(org=self.other_org).status_code, 403)

        # Other institution's box is indistinguishable from a missing box (404),
        # even when the user also belongs to the other institution.
        OrganizationMembership.objects.create(
            user=self.admin, organization=self.other_org, role=Role.ADMIN
        )
        foreign_resp = self.fetch(foreign_box.pk, org=self.org)
        missing_resp = self.fetch(max(self.box.pk, foreign_box.pk) + 999, org=self.org)
        self.assertEqual(foreign_resp.status_code, 404)
        self.assertEqual(missing_resp.status_code, 404)
        self.assertEqual(foreign_resp.json(), missing_resp.json())

        # Selecting the foreign box's own institution grants read access.
        own_org_resp = self.fetch(foreign_box.pk, org=self.other_org)
        self.assertEqual(own_org_resp.status_code, 200)
        self.assertEqual(own_org_resp.json()["box_id"], foreign_box.pk)

        # Lifecycle audits in another institution referencing the same box_id
        # must never affect this institution's box.
        with patch.object(timezone, "now", return_value=paris(2026, 10, 12, 10)):
            AuditLog.objects.create(
                organization=self.other_org,
                object_type="box",
                action=AuditLog.Action.UPDATE,
                metadata={"box_id": self.box.pk, "transition": "inactive->active"},
            )
        scoped_payload = self.fetch().json()
        self.assertEqual(
            [row["iso_week"] for row in scoped_payload["missing_weeks"]],
            ["2026-W41", "2026-W40", "2026-W39", "2026-W38", "2026-W37"],
        )

    def test_merged_box_alias_resolves_within_same_institution(self):
        alias = self.make_box("AWD-QA-1.060")
        Box.objects.filter(pk=alias.pk).update(
            status=Box.Status.INACTIVE, thermal_zone=None, merged_into=self.box
        )
        response = self.fetch(alias.pk)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["box_id"], self.box.pk)

    def test_iso_year_boundary_uses_server_timezone(self):
        # 2025-12-28 23:00 UTC is Monday 2025-12-29 00:00 Europe/Paris (2026-W01).
        self.configure(self.box, weekday=1, entered_on=date(2025, 12, 15))
        monday_utc = datetime(2025, 12, 28, 23, 0, tzinfo=utc_timezone.utc)
        with timezone.override("Pacific/Honolulu"):
            payload = self.fetch(instant=monday_utc).json()
        self.assertEqual(payload["reference_date"], "2025-12-29")
        self.assertEqual(payload["current_week"]["iso_week"], "2026-W01")
        self.assertEqual(
            [row["iso_week"] for row in payload["missing_weeks"]],
            ["2025-W52", "2025-W51"],
        )
