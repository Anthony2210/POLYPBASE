"""Weekly obligations use the planned weekday in force on each past day (DM-026)."""

from datetime import date, datetime
from unittest.mock import patch
from zoneinfo import ZoneInfo

from django.db import connection
from django.test.utils import CaptureQueriesContext
from django.urls import reverse
from django.utils import timezone

from apps.measurements.models import BiologicalMeasurement

from .models import Box, BoxPlannedWeekdayChange
from .polyp_state import resolve_current_polyp_state
from .services import (
    create_subculture,
    set_box_planned_weekday,
    set_boxes_planned_weekday,
)
from .test_overview_weekly_planning import OverviewPlanningTestBase

PARIS = ZoneInfo("Europe/Paris")


def paris(year, month, day, hour=12, minute=0):
    return datetime(year, month, day, hour, minute, tzinfo=PARIS)


class PlannedWeekdayHistoryTests(OverviewPlanningTestBase):
    """Week 2026-W01 runs Monday 2025-12-29 to Sunday 2026-01-04."""

    def setUp(self):
        super().setUp()
        # Settle the previous week so each test reads the current week alone.
        self.record(self.box, date(2025, 12, 24))

    def record(self, box, day):
        BiologicalMeasurement.objects.create(box=box, measured_on=day, polyp_count=0)

    def change(self, box, weekday, at):
        with patch.object(timezone, "now", return_value=at):
            return set_box_planned_weekday(
                box=box, organization=self.org, planned_weekday=weekday, user=self.admin
            )

    def test_monday_to_friday_on_wednesday_keeps_mondays_anomaly(self):
        self.change(self.box, 5, paris(2025, 12, 31, 10))
        planning, rows = self.overview(paris(2025, 12, 31, 11))
        self.assert_status(rows, self.box, "missed", "2026-W01")
        self.assertEqual(planning["counters"]["anomalies"], 1)
        self.record(self.box, date(2026, 1, 1))
        _, rows = self.overview(paris(2026, 1, 1, 18))
        self.assert_status(rows, self.box, "recorded")

    def test_friday_to_monday_on_wednesday_creates_no_anomaly_this_week(self):
        self.configure(self.box, weekday=5)
        self.change(self.box, 1, paris(2025, 12, 31, 10))
        for instant in (paris(2025, 12, 31, 11), paris(2026, 1, 4, 23, 59)):
            with self.subTest(instant=instant):
                planning, rows = self.overview(instant)
                self.assert_status(rows, self.box, "upcoming")
                self.assertEqual(planning["counters"]["anomalies"], 0)
        # Monday counts from the next week; the changed week is never missed.
        _, rows = self.overview(paris(2026, 1, 5))
        self.assert_status(rows, self.box, "due_today")
        _, rows = self.overview(paris(2026, 1, 6))
        self.assert_status(rows, self.box, "missed", "2026-W02")

    def test_clearing_monday_on_wednesday_keeps_mondays_anomaly(self):
        self.change(self.box, None, paris(2025, 12, 31, 10))
        planning, rows = self.overview(paris(2025, 12, 31, 11))
        self.assert_status(rows, self.box, "missed", "2026-W01")
        self.assertEqual(planning["counters"]["anomalies"], 1)
        # Next week the box has no day in force at all.
        _, rows = self.overview(paris(2026, 1, 7))
        self.assert_status(rows, self.box, "no_day", "2026-W01")
        self.record(self.box, date(2026, 1, 2))
        _, rows = self.overview(paris(2026, 1, 7))
        self.assert_status(rows, self.box, "no_day")

    def test_change_on_the_planned_day_applies_to_that_day(self):
        # The deadline is the end of the planned day; it had not passed yet.
        self.change(self.box, 5, paris(2025, 12, 29, 23, 30))
        _, rows = self.overview(paris(2025, 12, 30))
        self.assert_status(rows, self.box, "upcoming")
        _, rows = self.overview(paris(2026, 1, 3))
        self.assert_status(rows, self.box, "missed", "2026-W01")

    def test_change_in_the_previous_week_keeps_both_obligations_of_that_week(self):
        BiologicalMeasurement.objects.filter(box=self.box).delete()
        self.record(self.box, date(2025, 12, 30))
        # Monday 2025-12-22 was due under Monday; Thursday 12-25 under Thursday.
        self.change(self.box, 4, paris(2025, 12, 24))
        planning, rows = self.overview(paris(2025, 12, 31))
        self.assert_status(rows, self.box, "recorded", "2025-W52")
        self.assertEqual(planning["counters"]["anomalies"], 1)

    def test_change_before_the_window_uses_the_current_day(self):
        BiologicalMeasurement.objects.filter(box=self.box).delete()
        self.change(self.box, 4, paris(2025, 12, 17))
        _, rows = self.overview(paris(2025, 12, 24))
        self.assert_status(rows, self.box, "upcoming", "2025-W51")
        _, rows = self.overview(paris(2025, 12, 26))
        self.assert_status(rows, self.box, "missed", "2025-W52", "2025-W51")

    def test_dst_change_dates_on_the_local_day(self):
        # Europe/Paris springs forward on Sunday 2026-03-29; 21:30 UTC is still
        # Sunday 23:30 local, 22:30 UTC is already Monday 00:30 local.
        utc = ZoneInfo("UTC")
        for changed_at, previous_missed in (
            (datetime(2026, 3, 29, 21, 30, tzinfo=utc), ()),
            (datetime(2026, 3, 29, 22, 30, tzinfo=utc), ("2026-W13",)),
        ):
            with self.subTest(changed_at=changed_at):
                BoxPlannedWeekdayChange.objects.all().delete()
                BiologicalMeasurement.objects.filter(box=self.box).delete()
                self.configure(self.box, weekday=7)
                self.record(self.box, date(2026, 3, 18))
                self.change(self.box, 1, changed_at)
                _, rows = self.overview(paris(2026, 3, 31))
                self.assert_status(
                    rows, self.box, "missed", "2026-W14", *previous_missed
                )

    def test_an_earlier_obligation_still_needs_the_box_to_exist(self):
        self.change(self.box, 5, paris(2025, 12, 31, 10))
        for created, expected in (
            (date(2025, 12, 29), ("missed", "2026-W01")),
            (date(2025, 12, 30), ("upcoming",)),
        ):
            with self.subTest(created=created):
                Box.objects.filter(pk=self.box.pk).update(created_on=created)
                _, rows = self.overview(paris(2026, 1, 1))
                self.assert_status(rows, self.box, *expected)


class PlannedWeekdayHistoryWriteTests(OverviewPlanningTestBase):
    def history(self, box):
        return list(
            BoxPlannedWeekdayChange.objects.filter(box=box)
            .order_by("pk")
            .values_list("previous_weekday", "planned_weekday", "effective_at")
        )

    def test_single_change_records_history_and_unchanged_value_records_nothing(self):
        at = paris(2025, 12, 31, 10)
        with patch.object(timezone, "now", return_value=at):
            for value in (3, 3, None):
                set_box_planned_weekday(
                    box=self.box,
                    organization=self.org,
                    planned_weekday=value,
                    user=self.admin,
                )
        self.assertEqual(self.history(self.box), [(1, 3, at), (3, None, at)])

    def test_api_patch_and_bulk_record_history_atomically(self):
        other = self.planned_box(2, None)
        self.client.force_login(self.admin)
        response = self.client.patch(
            reverse("api_box_planned_weekday", args=[self.box.pk]),
            data={"planned_weekday": 2},
            content_type="application/json",
            HTTP_X_ORGANIZATION_ID=str(self.org.pk),
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual([row[:2] for row in self.history(self.box)], [(1, 2)])
        set_boxes_planned_weekday(
            box_ids=[self.box.pk, other.pk],
            organization=self.org,
            planned_weekday=6,
            user=self.admin,
        )
        self.assertEqual([row[:2] for row in self.history(self.box)], [(1, 2), (2, 6)])
        self.assertEqual([row[:2] for row in self.history(other)], [(None, 6)])
        # One instant for the whole batch.
        self.assertEqual(self.history(self.box)[-1][2], self.history(other)[-1][2])
        foreign = self.make_box("AWD-QA-1.900")
        Box.objects.filter(pk=foreign.pk).update(organization=self.other_org)
        count = BoxPlannedWeekdayChange.objects.count()
        with self.assertRaises(Box.DoesNotExist):
            set_boxes_planned_weekday(
                box_ids=[self.box.pk, foreign.pk],
                organization=self.org,
                planned_weekday=4,
                user=self.admin,
            )
        self.assertEqual(BoxPlannedWeekdayChange.objects.count(), count)

    def test_transplant_child_starts_its_inherited_day_with_the_event(self):
        at = paris(2025, 12, 31, 10)
        self.record(self.box, date(2025, 12, 31))
        with patch.object(timezone, "now", return_value=at):
            self.box.refresh_from_db()
            _, children = create_subculture(
                parent_box=self.box,
                user=self.technician,
                organization=self.org,
                expected_current_state_revision=resolve_current_polyp_state(self.box)[
                    "revision"
                ],
                children=[
                    {"thermal_zone": self.zone, "allocated_polyps": 1},
                    {
                        "thermal_zone": self.zone,
                        "allocated_polyps": 1,
                        "copy_planned_weekday": False,
                    },
                ],
            )
        inherited, opted_out = children
        self.assertEqual(self.history(inherited), [(None, 1, at)])
        self.assertEqual(self.history(opted_out), [])
        self.assertEqual(self.history(self.box), [])

    def record(self, box, day):
        BiologicalMeasurement.objects.create(box=box, measured_on=day, polyp_count=10)

    def overview_queries(self, instant):
        self.overview(instant)  # Warm preferences and caches.
        with CaptureQueriesContext(connection) as queries:
            self.overview(instant)
        return len(queries)

    def test_overview_query_count_is_flat(self):
        today = paris(2025, 12, 31, 12)
        baseline = self.overview_queries(today)
        for number in range(2, 6):
            self.planned_box(number, 1)
        self.assertEqual(self.overview_queries(today), baseline)
        # Recent changes load in one batch, whatever the number of boxes.
        self.change_all(2, paris(2025, 12, 30))
        with_changes = self.overview_queries(today)
        self.assertEqual(with_changes, baseline + 1)
        for number in range(6, 10):
            self.planned_box(number, 1)
        self.change_all(3, paris(2025, 12, 30, 13))
        self.assertEqual(self.overview_queries(today), with_changes)

    def test_change_with_a_recorded_previous_week_adds_at_most_two_queries(self):
        # Wednesday: Friday boxes with last week recorded have no candidate.
        wednesday = paris(2025, 12, 31, 12)
        boxes = [self.box] + [self.planned_box(n, 5) for n in range(2, 5)]
        for box in boxes:
            self.configure(box, weekday=5)
            self.record(box, date(2025, 12, 24))
        baseline = self.overview_queries(wednesday)
        # Monday -> Friday on Wednesday: the recent changes load in one query,
        # and Monday's obligation adds the lifecycle query, once for all boxes.
        self.configure(self.box, weekday=1)
        self.change(self.box, 5, paris(2025, 12, 31, 10))
        _, rows = self.overview(wednesday)
        self.assert_status(rows, self.box, "missed", "2026-W01")
        self.assertEqual(self.overview_queries(wednesday), baseline + 2)
        for box in boxes[1:]:
            self.configure(box, weekday=1)
            self.change(box, 5, paris(2025, 12, 31, 10))
        self.assertEqual(self.overview_queries(wednesday), baseline + 2)

    def change(self, box, weekday, at):
        with patch.object(timezone, "now", return_value=at):
            return set_box_planned_weekday(
                box=box, organization=self.org, planned_weekday=weekday, user=self.admin
            )

    def change_all(self, weekday, at):
        with patch.object(timezone, "now", return_value=at):
            set_boxes_planned_weekday(
                box_ids=list(Box.objects.values_list("pk", flat=True)),
                organization=self.org,
                planned_weekday=weekday,
                user=self.admin,
            )
