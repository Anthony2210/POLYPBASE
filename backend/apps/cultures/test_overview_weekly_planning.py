from datetime import date, datetime, timedelta, timezone as utc_timezone
from unittest.mock import patch

from django.test import override_settings
from django.urls import reverse
from django.utils import timezone

from apps.accounts.models import OrganizationMembership
from apps.audit.models import AuditLog
from apps.measurements.models import BiologicalMeasurement

from .models import Box
from .polyp_state import resolve_current_polyp_state
from .services import (
    create_subculture,
    deactivate_box,
    qualify_pending_box,
    reactivate_box,
)
from .test_box_planned_weekday import PlannedWeekdayTestBase, Role


@override_settings(SECURE_SSL_REDIRECT=False, TIME_ZONE="Europe/Paris")
class OverviewPlanningTestBase(PlannedWeekdayTestBase):
    def setUp(self):
        super().setUp()
        self.client.force_login(self.viewer)
        self.configure(self.box, weekday=1)

    def configure(self, box, *, weekday, created=date(2025, 12, 1)):
        Box.objects.filter(pk=box.pk).update(
            created_on=created, planned_weekday=weekday
        )
        box.refresh_from_db()
        return box

    def planned_box(self, number, weekday, *, created=date(2025, 12, 1), **fields):
        return self.configure(
            self.make_box(f"AWD-QA-1.{number:03d}", **fields),
            weekday=weekday,
            created=created,
        )

    def overview(self, instant, **params):
        with patch.object(timezone, "now", return_value=instant):
            response = self.client.get(
                reverse("api_overview_active_boxes"),
                params,
                HTTP_X_ORGANIZATION_ID=str(self.org.pk),
            )
        self.assertEqual(response.status_code, 200)
        payload = response.json()
        return payload["planning"], {box["id"]: box for box in payload["results"]}

    def assert_status(self, rows, box, status, *missed):
        self.assertEqual(rows[box.pk]["weekly_status"], status)
        self.assertEqual(rows[box.pk]["missed_weeks"], list(missed))


class OverviewWeeklyPlanningTests(OverviewPlanningTestBase):
    def test_weekday_patch_can_return_current_planning_without_chart_history(self):
        instant = datetime(2025, 12, 30, 12, tzinfo=utc_timezone.utc)
        path = (
            reverse("api_box_planned_weekday", args=[self.box.pk]) + "?return=planning"
        )
        headers = {"HTTP_X_ORGANIZATION_ID": str(self.org.pk)}
        with patch.object(timezone, "now", return_value=instant):
            forbidden = self.client.patch(
                path, {"planned_weekday": 2}, content_type="application/json", **headers
            )
            self.client.force_login(self.admin)
            response = self.client.patch(
                path, {"planned_weekday": 2}, content_type="application/json", **headers
            )
        self.assertEqual(forbidden.status_code, 403)
        self.assertEqual(response.status_code, 200)
        planning, rows = self.overview(instant, planning_only=1)
        self.assertEqual(
            response.json(), {"planning": planning, "results": list(rows.values())}
        )
        self.assertEqual(rows[self.box.pk]["planned_weekday"], 2)
        self.assertEqual(planning["counters"]["to_record"], 1)

    def test_planning_only_preserves_server_status_without_chart_reads(self):
        instant = datetime(2025, 12, 30, 12, tzinfo=utc_timezone.utc)
        planning, full_rows = self.overview(instant, history="full")
        with patch(
            "apps.cultures.api_views.OverviewActiveBoxesAPIView._box_payload",
            side_effect=AssertionError("Unexpected chart payload"),
        ):
            compact_planning, compact_rows = self.overview(instant, planning_only=1)
        self.assertEqual(compact_planning, planning)
        self.assertEqual(
            compact_rows,
            {
                box_id: {
                    key: row[key]
                    for key in (
                        "id",
                        "planned_weekday",
                        "weekly_status",
                        "recorded_current_week",
                        "missed_weeks",
                    )
                }
                for box_id, row in full_rows.items()
            },
        )

    def test_sunday_rolls_to_monday_in_server_timezone_and_iso_year(self):
        sunday_box = self.planned_box(2, 7)
        sunday = datetime(2025, 12, 28, 22, 59, tzinfo=utc_timezone.utc)
        monday = datetime(2025, 12, 28, 23, 0, tzinfo=utc_timezone.utc)
        with timezone.override("Pacific/Honolulu"):
            planning, rows = self.overview(sunday)
            self.assertEqual(planning["current_week"], "2025-W52")
            self.assertEqual(planning["reference_date"], "2025-12-28")
            self.assert_status(rows, sunday_box, "due_today", "2025-W51")
            planning, rows = self.overview(monday)
        self.assertEqual(
            planning,
            {
                "reference_date": "2025-12-29",
                "current_week": "2026-W01",
                "previous_week": "2025-W52",
                "counters": {"to_record": 1, "done": 0, "anomalies": 2},
            },
        )
        self.assert_status(rows, self.box, "due_today", "2025-W52")
        self.assert_status(rows, sunday_box, "upcoming", "2025-W52")

    def test_same_week_records_clear_misses_regardless_of_day_or_value(self):
        no_day = self.planned_box(2, None)
        wednesday_box = self.planned_box(3, 3)
        tuesday = datetime(2025, 12, 30, 12, tzinfo=utc_timezone.utc)
        planning, rows = self.overview(tuesday)
        self.assert_status(rows, self.box, "missed", "2026-W01", "2025-W52")
        self.assertEqual(planning["counters"]["anomalies"], 3)
        self.assert_status(rows, no_day, "no_day")
        self.assertIs(rows[no_day.pk]["recorded_current_week"], False)
        for box in (self.box, no_day, wednesday_box):
            BiologicalMeasurement.objects.create(
                box=box, measured_on=tuesday.date(), polyp_count=0
            )
        # A late entry for the preceding ISO week clears only that week's miss.
        BiologicalMeasurement.objects.create(
            box=self.box, measured_on=date(2025, 12, 27), polyp_count=0
        )
        planning, rows = self.overview(tuesday)
        self.assert_status(rows, self.box, "recorded")
        self.assert_status(rows, no_day, "no_day")
        self.assertIs(rows[no_day.pk]["recorded_current_week"], True)
        self.assert_status(rows, wednesday_box, "recorded", "2025-W52")
        self.assertEqual(rows[self.box.pk]["measurements"][-1]["polyp_count"], 0)
        self.assertEqual(
            planning["counters"], {"to_record": 0, "done": 3, "anomalies": 1}
        )

    def test_creation_record_and_duplicate_evidence_do_not_complete_a_week(self):
        monday = datetime(2025, 12, 29, 12, tzinfo=utc_timezone.utc)
        self.configure(self.box, weekday=1, created=monday.date())
        initial = BiologicalMeasurement.objects.create(
            box=self.box,
            measured_on=monday.date(),
            polyp_count=0,
            origin=BiologicalMeasurement.Origin.BOX_CREATION,
            observer_status=BiologicalMeasurement.ObserverStatus.KNOWN,
            original_observer=self.admin,
        )
        BiologicalMeasurement.objects.create(
            box=self.box,
            measured_on=monday.date(),
            polyp_count=1,
            duplicate_of=initial,
        )
        planning, rows = self.overview(monday)
        self.assert_status(rows, self.box, "due_today")
        self.assertEqual(
            planning["counters"], {"to_record": 1, "done": 0, "anomalies": 0}
        )

    def test_transplant_initial_count_does_not_complete_the_childs_week(self):
        monday = datetime(2025, 12, 29, 12, tzinfo=utc_timezone.utc)
        BiologicalMeasurement.objects.create(
            box=self.box, measured_on=monday.date(), polyp_count=10
        )
        with patch.object(timezone, "now", return_value=monday):
            self.box.refresh_from_db()
            _, (child,) = create_subculture(
                parent_box=self.box,
                user=self.technician,
                organization=self.org,
                expected_current_state_revision=resolve_current_polyp_state(self.box)[
                    "revision"
                ],
                children=[{"thermal_zone": self.zone, "allocated_polyps": 2}],
            )
        planning, rows = self.overview(monday)
        self.assertEqual(rows[child.pk]["current_polyp_state"]["polyp_count"], 2)
        # The transplant bonus is the child's first chart point, exactly once.
        self.assertEqual(
            [
                (point["date"], point["polyp_count"])
                for point in rows[child.pk]["measurements"]
            ],
            [("2025-12-29", 2)],
        )
        # ... but it never completes the week.
        self.assert_status(rows, child, "due_today")
        self.assertEqual(planning["counters"]["done"], 1)
        self.assertEqual(planning["counters"]["to_record"], 1)

        BiologicalMeasurement.objects.create(
            box=child, measured_on=monday.date(), polyp_count=0
        )
        planning, rows = self.overview(monday)
        self.assert_status(rows, child, "recorded")
        self.assertEqual(planning["counters"]["done"], 2)
        self.assertEqual(planning["counters"]["to_record"], 0)

    def test_misses_require_an_existing_active_box_on_the_planned_day(self):
        new = self.planned_box(2, 1, created=date(2025, 12, 31))
        new_previous = self.planned_box(3, 1, created=date(2025, 12, 24))
        inactive = self.planned_box(4, 1, status=Box.Status.INACTIVE)
        pending = self.planned_box(5, 1, status=Box.Status.PENDING_REVIEW)
        reactivated = self.planned_box(6, 1)
        qualified = self.planned_box(7, 1, status=Box.Status.PENDING_REVIEW)
        with patch.object(
            timezone,
            "now",
            return_value=datetime(2025, 12, 18, 12, tzinfo=utc_timezone.utc),
        ):
            reactivated = deactivate_box(
                box=reactivated, user=self.admin, reason="Demo stop"
            )
        with patch.object(
            timezone,
            "now",
            return_value=datetime(2025, 12, 24, 12, tzinfo=utc_timezone.utc),
        ):
            reactivate_box(box=reactivated, user=self.admin, thermal_zone=self.zone)
            qualify_pending_box(
                box=qualified, target_status=Box.Status.ACTIVE, user=self.admin
            )
        _, rows = self.overview(datetime(2026, 1, 1, 12, tzinfo=utc_timezone.utc))
        self.assert_status(rows, new, "upcoming")
        for box in (new_previous, reactivated, qualified):
            self.assert_status(rows, box, "missed", "2026-W01")
        self.assertNotIn(inactive.pk, rows)
        self.assertNotIn(pending.pk, rows)

    def test_reactivation_does_not_restore_misses_from_the_previous_active_period(self):
        tuesday = datetime(2025, 12, 30, 12, tzinfo=utc_timezone.utc)
        planning, rows = self.overview(tuesday)
        self.assert_status(rows, self.box, "missed", "2026-W01", "2025-W52")
        self.assertEqual(planning["counters"]["anomalies"], 2)

        with patch.object(timezone, "now", return_value=tuesday):
            deactivate_box(box=self.box, user=self.admin, reason="Demo stop")
        planning, rows = self.overview(tuesday)
        self.assertNotIn(self.box.pk, rows)
        self.assertEqual(planning["counters"]["anomalies"], 0)

        wednesday = datetime(2025, 12, 31, 12, tzinfo=utc_timezone.utc)
        self.box.refresh_from_db()
        with patch.object(timezone, "now", return_value=wednesday):
            reactivate_box(box=self.box, user=self.admin, thermal_zone=self.zone)
        planning, rows = self.overview(wednesday)
        self.assert_status(rows, self.box, "upcoming")
        self.assertEqual(planning["counters"]["anomalies"], 0)

    def test_repeated_reactivation_keeps_only_misses_from_the_current_active_period(
        self,
    ):
        box = self.configure(self.box, weekday=4, created=date(2025, 12, 22))
        previous_thursday = datetime(2025, 12, 25, 12, tzinfo=utc_timezone.utc)
        planning, rows = self.overview(previous_thursday + timedelta(days=1))
        self.assert_status(rows, box, "missed", "2025-W52")
        self.assertEqual(planning["counters"]["anomalies"], 1)

        # Fri–Sat, Sun–Mon, then Tue–Wed: three cycles spanning the ISO week boundary.
        for stop_offset, restart_offset in ((1, 2), (3, 4), (5, 6)):
            stopped_at = previous_thursday + timedelta(days=stop_offset)
            restarted_at = previous_thursday + timedelta(days=restart_offset)
            with self.subTest(restarted_at=restarted_at.date()):
                with patch.object(timezone, "now", return_value=stopped_at):
                    box = deactivate_box(box=box, user=self.admin, reason="Demo stop")
                with patch.object(timezone, "now", return_value=restarted_at):
                    box = reactivate_box(
                        box=box, user=self.admin, thermal_zone=self.zone
                    )
                planning, rows = self.overview(restarted_at)
                self.assert_status(rows, box, "upcoming")
                self.assertEqual(planning["counters"]["anomalies"], 0)

        thursday = previous_thursday + timedelta(weeks=1)
        planning, rows = self.overview(thursday)
        self.assert_status(rows, box, "due_today")
        self.assertEqual(
            planning["counters"], {"to_record": 1, "done": 0, "anomalies": 0}
        )

        planning, rows = self.overview(thursday + timedelta(days=1))
        self.assertEqual(planning["previous_week"], "2025-W52")
        self.assert_status(rows, box, "missed", "2026-W01")
        self.assertEqual(
            planning["counters"], {"to_record": 0, "done": 0, "anomalies": 1}
        )

    def test_other_institution_records_and_audits_do_not_affect_status(self):
        OrganizationMembership.objects.create(
            user=self.viewer, organization=self.other_org, role=Role.VIEWER
        )
        foreign = Box.objects.create(
            organization=self.other_org,
            strain=self.strain,
            global_code="AWD-QA-1.099",
            box_number="099",
        )
        today = datetime(2025, 12, 30, 12, tzinfo=utc_timezone.utc)
        with patch.object(timezone, "now", return_value=today):
            AuditLog.objects.create(
                organization=self.other_org,
                object_type="box",
                action=AuditLog.Action.UPDATE,
                metadata={"box_id": self.box.pk, "transition": "inactive->active"},
            )
            BiologicalMeasurement.objects.create(
                box=foreign, measured_on=today.date(), polyp_count=0
            )
        planning, rows = self.overview(today)
        self.assertEqual(set(rows), {self.box.pk})
        self.assert_status(rows, self.box, "missed", "2026-W01", "2025-W52")
        self.assertEqual(
            planning["counters"], {"to_record": 0, "done": 0, "anomalies": 2}
        )

    def test_query_budget_with_misses_is_constant_across_box_count_and_chart_window(
        self,
    ):
        # Pin the institution rule: ids differ between SQLite and PostgreSQL.
        # The historical transition projection adds one read per institution;
        # the deactivation marker lookup adds one read, whatever the box count.
        rule = patch(
            "apps.cultures.historical_location_transitions.RULE_ORGANIZATION_ID",
            self.org.pk,
        )
        rule.start()
        self.addCleanup(rule.stop)
        today = datetime(2025, 12, 30, 12, tzinfo=utc_timezone.utc)
        # The short window has no chart records, so period reads are skipped.
        # The wider window includes records and reads their temperature periods.
        BiologicalMeasurement.objects.create(
            box=self.box, measured_on=date(2025, 1, 1), polyp_count=0
        )
        self.overview(today)  # Initialize preferences before measuring.
        with self.assertNumQueries(19):
            _, rows = self.overview(today, months=1)
        self.assertEqual(len(rows), 1)
        for number in range(2, 9):
            box = self.planned_box(number, 1)
            BiologicalMeasurement.objects.create(
                box=box, measured_on=date(2025, 1, 1), polyp_count=0
            )
        with self.assertNumQueries(21):
            _, rows = self.overview(today, months=12)
        self.assertEqual(len(rows), 8)
        with self.assertNumQueries(20):
            self.overview(today, history="full")

    def test_dst_spring_forward_keeps_the_weekly_status_on_local_days(self):
        # Europe/Paris springs forward on Sunday 2026-03-29 at 02:00 CET; that
        # Sunday is the last day of ISO week 2026-W13 (Monday 2026-03-23).
        self.configure(self.box, weekday=None)  # no_day: never an anomaly
        sunday_box = self.planned_box(2, 7, created=date(2026, 3, 27))
        saturday = datetime(
            2026, 3, 28, 22, 59, tzinfo=utc_timezone.utc
        )  # Sat 23:59 CET
        planning, rows = self.overview(saturday)
        self.assertEqual(planning["current_week"], "2026-W13")
        self.assert_status(rows, sunday_box, "upcoming")

        # Sunday 00:00 CET, then 03:00 CEST right after the jump: same local day.
        for instant in (
            datetime(2026, 3, 28, 23, 0, tzinfo=utc_timezone.utc),
            datetime(2026, 3, 29, 0, 30, tzinfo=utc_timezone.utc),  # 01:30 CET
            datetime(2026, 3, 29, 1, 0, tzinfo=utc_timezone.utc),  # 03:00 CEST
        ):
            with self.subTest(instant=instant):
                planning, rows = self.overview(instant)
                self.assertEqual(planning["current_week"], "2026-W13")
                self.assert_status(rows, sunday_box, "due_today")

        # Deactivated during the DST Sunday (03:30 CEST), reactivated Monday
        # 00:30 CEST (= 2026-03-29 22:30 UTC): the audits must land on their own
        # local days, so the planned Sunday does not count as active.
        with patch.object(
            timezone,
            "now",
            return_value=datetime(2026, 3, 29, 1, 30, tzinfo=utc_timezone.utc),
        ):
            deactivate_box(box=sunday_box, user=self.admin, reason="DST Sunday stop")
        with patch.object(
            timezone,
            "now",
            return_value=datetime(2026, 3, 29, 22, 30, tzinfo=utc_timezone.utc),
        ):
            sunday_box.refresh_from_db()
            reactivate_box(box=sunday_box, user=self.admin, thermal_zone=self.zone)
        monday = datetime(2026, 3, 30, 10, 0, tzinfo=utc_timezone.utc)  # Mon 12:00 CEST
        planning, rows = self.overview(monday)
        self.assertEqual(planning["current_week"], "2026-W14")
        self.assert_status(rows, sunday_box, "upcoming")
        self.assertEqual(planning["counters"]["anomalies"], 0)

        # Without the deactivation the same Sunday is a miss from Monday on.
        other = self.planned_box(3, 7, created=date(2026, 3, 27))
        planning, rows = self.overview(monday)
        self.assert_status(rows, other, "upcoming", "2026-W13")
        self.assertEqual(planning["counters"]["anomalies"], 1)

    def test_dst_fall_back_attributes_ambiguous_hours_to_the_right_local_day(self):
        # Europe/Paris falls back on Sunday 2026-10-25 at 03:00 CEST: 02:30
        # local time occurs twice (02:30 CEST then 02:30 CET). That Sunday is
        # the last day of ISO week 2026-W43 (Monday 2026-10-19).
        self.configure(self.box, weekday=None)  # no_day: never an anomaly
        sunday_box = self.planned_box(2, 7, created=date(2026, 10, 23))
        # 2026-10-25 01:30 UTC is the second (CET) occurrence of 02:30 local.
        with patch.object(
            timezone,
            "now",
            return_value=datetime(2026, 10, 25, 1, 30, tzinfo=utc_timezone.utc),
        ):
            deactivate_box(box=sunday_box, user=self.admin, reason="DST Sunday stop")
        # 2026-10-25 23:30 UTC is already Monday 00:30 CET.
        with patch.object(
            timezone,
            "now",
            return_value=datetime(2026, 10, 25, 23, 30, tzinfo=utc_timezone.utc),
        ):
            sunday_box.refresh_from_db()
            reactivate_box(box=sunday_box, user=self.admin, thermal_zone=self.zone)
        monday = datetime(2026, 10, 26, 11, 0, tzinfo=utc_timezone.utc)  # Mon 12:00 CET
        planning, rows = self.overview(monday)
        self.assertEqual(planning["current_week"], "2026-W44")
        self.assert_status(rows, sunday_box, "upcoming")
        self.assertEqual(planning["counters"]["anomalies"], 0)

        other = self.planned_box(3, 7, created=date(2026, 10, 23))
        planning, rows = self.overview(monday)
        self.assert_status(rows, other, "upcoming", "2026-W43")

    def test_tuesday_planned_on_tuesday_is_an_anomaly_from_wednesday(self):
        # The obligation is the planned day itself: the box exists on Tuesday
        # and the deadline has not passed yet, so Tuesday is not a miss.
        self.configure(self.box, weekday=None)  # no_day: never an anomaly
        tuesday_box = self.planned_box(2, 2, created=date(2025, 12, 30))
        tuesday = datetime(2025, 12, 30, 12, tzinfo=utc_timezone.utc)
        planning, rows = self.overview(tuesday)
        self.assert_status(rows, tuesday_box, "due_today")
        self.assertEqual(planning["counters"]["anomalies"], 0)
        # From Wednesday the Tuesday deadline has passed with no record.
        wednesday = datetime(2025, 12, 31, 12, tzinfo=utc_timezone.utc)
        planning, rows = self.overview(wednesday)
        self.assert_status(rows, tuesday_box, "missed", "2026-W01")
        self.assertEqual(planning["counters"]["anomalies"], 1)

    def test_tuesday_planned_on_monday_is_an_anomaly_from_wednesday(self):
        # The planned weekday is set before the obligation day, so the Tuesday
        # deadline is the same whether the box was created on Monday or Tuesday.
        self.configure(self.box, weekday=None)
        tuesday_box = self.planned_box(2, 2, created=date(2025, 12, 29))
        monday = datetime(2025, 12, 29, 12, tzinfo=utc_timezone.utc)
        planning, rows = self.overview(monday)
        self.assert_status(rows, tuesday_box, "upcoming")
        self.assertEqual(planning["counters"]["anomalies"], 0)
        wednesday = datetime(2025, 12, 31, 12, tzinfo=utc_timezone.utc)
        planning, rows = self.overview(wednesday)
        self.assert_status(rows, tuesday_box, "missed", "2026-W01")
        self.assertEqual(planning["counters"]["anomalies"], 1)

    def test_ordinary_record_on_monday_clears_the_weeks_anomaly(self):
        # Any ordinary record in the week completes it, even off the planned day.
        self.configure(self.box, weekday=None)
        tuesday_box = self.planned_box(2, 2, created=date(2025, 12, 29))
        BiologicalMeasurement.objects.create(
            box=tuesday_box, measured_on=date(2025, 12, 29), polyp_count=0
        )
        wednesday = datetime(2025, 12, 31, 12, tzinfo=utc_timezone.utc)
        planning, rows = self.overview(wednesday)
        self.assert_status(rows, tuesday_box, "recorded")
        self.assertEqual(planning["counters"]["anomalies"], 0)

    def test_bonus_creation_record_does_not_clear_the_weeks_anomaly(self):
        # The Box-creation initial count never occupies the weekly slot, so the
        # Tuesday obligation is still missed once the deadline has passed.
        self.configure(self.box, weekday=None)
        tuesday_box = self.planned_box(2, 2, created=date(2025, 12, 30))
        BiologicalMeasurement.objects.create(
            box=tuesday_box,
            measured_on=date(2025, 12, 30),
            polyp_count=0,
            origin=BiologicalMeasurement.Origin.BOX_CREATION,
            observer_status=BiologicalMeasurement.ObserverStatus.KNOWN,
            original_observer=self.admin,
        )
        wednesday = datetime(2025, 12, 31, 12, tzinfo=utc_timezone.utc)
        planning, rows = self.overview(wednesday)
        self.assert_status(rows, tuesday_box, "missed", "2026-W01")
        self.assertEqual(planning["counters"]["anomalies"], 1)

    def test_tuesday_deadline_ends_at_local_midnight(self):
        # Europe/Paris is UTC+1 in winter: 22:59 UTC is Tuesday 23:59 local,
        # 23:01 UTC is already Wednesday 00:01 local.
        self.configure(self.box, weekday=None)
        tuesday_box = self.planned_box(2, 2, created=date(2025, 12, 29))
        late_tuesday = datetime(2025, 12, 30, 22, 59, tzinfo=utc_timezone.utc)
        planning, rows = self.overview(late_tuesday)
        self.assert_status(rows, tuesday_box, "due_today")
        self.assertEqual(planning["counters"]["anomalies"], 0)
        early_wednesday = datetime(2025, 12, 30, 23, 1, tzinfo=utc_timezone.utc)
        planning, rows = self.overview(early_wednesday)
        self.assert_status(rows, tuesday_box, "missed", "2026-W01")
        self.assertEqual(planning["counters"]["anomalies"], 1)
