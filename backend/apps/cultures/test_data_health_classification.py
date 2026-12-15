"""Severity, legacy classification, plausibility and breakdown of ``check_data_health``.

Legacy movements (kind=unclassified) are warnings that never change the exit
code; classified rows stay failures. The box creation bonus record keeps a
NULL strobila count. Long gaps between weekly records of an active box are a
warning. ``--breakdown`` adds counts only, inside the read-only snapshot.
"""

import json
from datetime import date, timedelta

from django.db import connection
from django.test.utils import CaptureQueriesContext

from apps.audit.models import AuditLog
from apps.cultures.data_health_history import check_legacy_weekly_movement_candidates
from apps.cultures.models import (
    Box,
    BoxLocation,
    BoxMovement,
    BoxPlannedWeekdayChange,
)
from apps.measurements.models import BiologicalMeasurement

from .test_data_health import T0, WRITE_STATEMENT, DataHealthTestCase


class LegacyMovementSeverityTests(DataHealthTestCase):
    def _consistent_move(self, kind):
        """A move to zone B whose periods and pointer agree, with no audit."""
        moved_at = T0 + timedelta(days=1)
        self.location.ends_at = moved_at
        self.location.save(update_fields=["ends_at"])
        destination = BoxLocation.objects.create(
            box=self.box, thermal_zone=self.zone_b, starts_at=moved_at
        )
        Box.objects.filter(pk=self.box.pk).update(thermal_zone=self.zone_b)
        return BoxMovement.objects.create(
            box=self.box,
            from_thermal_zone=self.zone,
            to_thermal_zone=self.zone_b,
            moved_at=moved_at,
            kind=kind,
            origin_location=self.location,
            destination_location=destination,
        )

    def test_legacy_only_movement_is_a_warning_and_exits_zero(self):
        movement = self._consistent_move(BoxMovement.Kind.UNCLASSIFIED)
        code, report = self.run_json()
        self.assertEqual(code, 0)
        self.assertEqual(report["summary"]["status"], "OK")
        self.assertEqual(report["summary"]["failing"], 0)
        self.assertEqual(report["summary"]["warnings"], 3)
        missing_id = self.check(report, "box_without_global_id")
        self.assertEqual(missing_id["severity"], "warning")
        self.assertEqual(missing_id["examples"], [self.box.pk])
        for name in ("unclassified_movements", "legacy_movement_without_audit"):
            result = self.check(report, name)
            self.assertEqual(result["severity"], "warning")
            self.assertEqual(result["examples"], [movement.pk])
            self.assertFalse(result["ok"])
        self.assert_clean(report, "movement_without_audit")
        code, out = self.run_command()
        self.assertEqual(code, 0)
        self.assertIn("WARN unclassified_movements: count=1", out)
        self.assertIn("WARN legacy_movement_without_audit: count=1", out)
        self.assertNotIn("FAIL ", out)
        self.assertIn("check_data_health: OK (", out)
        self.assertIn("WARN box_without_global_id: count=1", out)
        self.assertIn("3 warning(s)", out)

    def test_classified_movement_without_audit_still_fails(self):
        movement = self._consistent_move(BoxMovement.Kind.ORDINARY)
        code, report = self.run_json()
        self.assertEqual(code, 1)
        result = self.check(report, "movement_without_audit")
        self.assertEqual(result["severity"], "error")
        self.assertEqual(result["examples"], [movement.pk])
        self.assert_clean(report, "legacy_movement_without_audit")
        self.assert_clean(report, "unclassified_movements")

    def _week_movement(self, day, kind):
        return BoxMovement.objects.create(
            box=self.box,
            to_thermal_zone=self.zone_b,
            moved_at=T0 + timedelta(days=day),
            kind=kind,
        )

    def test_week_with_only_unclassified_rows_is_a_legacy_warning(self):
        first = self._week_movement(1, BoxMovement.Kind.UNCLASSIFIED)
        second = self._week_movement(2, BoxMovement.Kind.UNCLASSIFIED)
        code, report = self.run_json()
        self.assert_clean(report, "weekly_movement_candidates")
        legacy = self.check(report, "legacy_weekly_movement_candidates")
        self.assertEqual(legacy["severity"], "warning")
        self.assertEqual(legacy["count"], 1)
        self.assertEqual(
            set(legacy["examples"][0]["movement_ids"]), {first.pk, second.pk}
        )

    def test_week_holding_a_classified_row_still_fails(self):
        self._week_movement(1, BoxMovement.Kind.ORDINARY)
        self._week_movement(2, BoxMovement.Kind.UNCLASSIFIED)
        code, report = self.run_json()
        self.assertEqual(code, 1)
        result = self.check(report, "weekly_movement_candidates")
        self.assertEqual(result["severity"], "error")
        self.assertEqual(result["count"], 1)
        self.assert_clean(report, "legacy_weekly_movement_candidates")

    def test_weekly_candidate_examples_use_a_bounded_number_of_queries(self):
        for offset in range(4):
            box = self._make_box(f"AAA-BBB-1.{offset + 10:03d}")
            for day in (1, 2):
                BoxMovement.objects.create(
                    box=box,
                    to_thermal_zone=self.zone_b,
                    moved_at=T0 + timedelta(days=day),
                    kind=BoxMovement.Kind.UNCLASSIFIED,
                )
        with CaptureQueriesContext(connection) as queries:
            result = check_legacy_weekly_movement_candidates(
                organization_id=None, example_limit=10
            )
        self.assertEqual(result.count, 4)
        self.assertEqual(len(queries), 2)


class BonusRecordStrobilaTests(DataHealthTestCase):
    def _null_strobila(self, origin, measured_on):
        BiologicalMeasurement.objects.bulk_create(
            [
                BiologicalMeasurement(
                    box=self.box,
                    measured_on=measured_on,
                    polyp_count=1,
                    strobila_count=None,
                    origin=origin,
                    observer_status=BiologicalMeasurement.ObserverStatus.KNOWN,
                    week_start=BiologicalMeasurement.week_start_for(measured_on),
                )
            ]
        )

    def test_box_creation_bonus_with_null_strobila_is_not_flagged(self):
        self._null_strobila(
            BiologicalMeasurement.Origin.BOX_CREATION, date(2026, 11, 23)
        )
        code, report = self.run_json()
        self.assert_clean(report, "measurement_null_vs_zero")

    def test_direct_entry_with_null_strobila_is_still_flagged(self):
        self._null_strobila(
            BiologicalMeasurement.Origin.DIRECT_ENTRY, date(2026, 12, 2)
        )
        code, report = self.run_json()
        self.assertEqual(code, 1)
        self.assertEqual(self.check(report, "measurement_null_vs_zero")["count"], 1)


class WeeklyRecordGapTests(DataHealthTestCase):
    MONDAY = date(2025, 1, 6)

    def _box_with_gap(self, code, missing_weeks, status=Box.Status.ACTIVE):
        # A consistent location, so only the gap can be reported.
        if status == Box.Status.ACTIVE:
            box = self._make_box(code)
            BoxLocation.objects.create(box=box, thermal_zone=self.zone, starts_at=T0)
        else:
            box = self._make_box(code, status=status, thermal_zone=None)
        self._make_measurement(box, self.MONDAY)
        self._make_measurement(box, self.MONDAY + timedelta(weeks=missing_weeks + 1))
        return box

    def _transition(self, box, transition, on):
        audit = AuditLog.objects.create(
            organization=box.organization,
            action=AuditLog.Action.UPDATE,
            object_type="box",
            object_id=box.global_code,
            metadata={"box_id": box.pk, "transition": transition},
        )
        AuditLog.objects.filter(pk=audit.pk).update(
            created_at=T0.replace(year=on.year, month=on.month, day=on.day)
        )

    def test_gap_of_an_active_box_is_a_warning_from_the_threshold(self):
        box = self._box_with_gap("AAA-BBB-1.020", 9)
        code, report = self.run_json()
        self.assertEqual(code, 0)
        result = self.check(report, "weekly_record_gap")
        self.assertEqual(result["severity"], "warning")
        self.assertEqual(result["min_missing_weeks"], 8)
        self.assertEqual(
            result["examples"],
            [
                {
                    "box_id": box.pk,
                    "after_week": "2025-01-06",
                    "before_week": "2025-03-17",
                    "missing_weeks": 9,
                }
            ],
        )
        code, report = self.run_json("--record-gap-weeks", "10")
        self.assert_clean(report, "weekly_record_gap")
        code, report = self.run_json("--record-gap-weeks", "9")
        self.assertEqual(self.check(report, "weekly_record_gap")["count"], 1)

    def test_gap_while_the_box_was_not_active_is_not_flagged(self):
        deactivated_in_gap = self._box_with_gap("AAA-BBB-1.021", 9)
        self._transition(deactivated_in_gap, "active->inactive", date(2025, 2, 3))
        self._transition(deactivated_in_gap, "inactive->active", date(2025, 3, 10))
        # Reactivated after the gap: inactive for the whole gap.
        reactivated_after = self._box_with_gap("AAA-BBB-1.022", 9)
        self._transition(reactivated_after, "inactive->active", date(2025, 3, 20))
        # Currently inactive with no lifecycle audit: never active in the gap.
        self._box_with_gap("AAA-BBB-1.023", 9, status=Box.Status.INACTIVE)
        code, report = self.run_json()
        self.assert_clean(report, "weekly_record_gap")

    def test_bonus_record_is_not_a_weekly_record(self):
        box = self._make_box("AAA-BBB-1.024")
        BiologicalMeasurement.objects.bulk_create(
            [
                BiologicalMeasurement(
                    box=box,
                    measured_on=self.MONDAY,
                    polyp_count=3,
                    strobila_count=None,
                    origin=BiologicalMeasurement.Origin.BOX_CREATION,
                    observer_status=BiologicalMeasurement.ObserverStatus.KNOWN,
                    week_start=self.MONDAY,
                )
            ]
        )
        self._make_measurement(box, self.MONDAY + timedelta(weeks=12))
        code, report = self.run_json()
        self.assert_clean(report, "weekly_record_gap")


class BreakdownTests(DataHealthTestCase):
    def _anomalies(self):
        # Zero-length period at the start of a movement of the same box.
        self.location.ends_at = self.location.starts_at
        self.location.save(update_fields=["ends_at"])
        inactive = self._make_box("AAA-BBB-1.030", status=Box.Status.INACTIVE)
        BoxLocation.objects.create(box=inactive, thermal_zone=self.zone, starts_at=T0)
        for day in (1, 2):
            BoxMovement.objects.create(
                box=self.box,
                to_thermal_zone=self.zone_b,
                moved_at=T0 + timedelta(days=day),
                kind=BoxMovement.Kind.UNCLASSIFIED,
                notes="free text never printed",
            )
        gap_box = self._make_box("AAA-BBB-1.031")
        self._make_measurement(gap_box, date(2025, 1, 6))
        self._make_measurement(gap_box, date(2025, 1, 6) + timedelta(weeks=6))

    def test_breakdown_reports_category_counts_only(self):
        self._anomalies()
        code, report = self.run_json("--breakdown")
        self.assertEqual(code, 1)
        breakdown = report["breakdown"]
        self.assertEqual(
            breakdown["non_positive_location_period"],
            {
                "by_length": {"zero": 1},
                "by_movement_link": {"linked": 1},
                "by_movement_at_start": {"movement_at_start": 1},
                "by_start_month": {"2026-11": 1},
            },
        )
        self.assertEqual(
            breakdown["inactive_with_location"],
            {
                "by_kind": {"pointer_and_open_period": 1},
                "open_period_by_start_month": {"2026-11": 1},
            },
        )
        self.assertEqual(
            breakdown["weekly_movement_candidates"],
            {"by_week": {"2026-11-23": 1}, "by_kind_mix": {"unclassified_only": 1}},
        )
        self.assertEqual(
            breakdown["unclassified_movements"],
            {"by_moved_at_month": {"2026-11": 2}},
        )
        self.assertEqual(
            breakdown["movement_without_audit"],
            {"by_kind": {"unclassified": 2}, "classified_by_moved_at_month": {}},
        )
        self.assertEqual(
            breakdown["weekly_record_gap"],
            {"by_missing_weeks": {"4-7": 1, "8-12": 0, "13-26": 0, ">26": 0}},
        )
        # Counts only: no free text, names or zone labels.
        code, out = self.run_command("--json", "--breakdown")
        for private in ("free text", "Health lab", "Zone A", "AAA-BBB"):
            self.assertNotIn(private, out)

    def test_breakdown_text_output_and_scope(self):
        self._anomalies()
        code, out = self.run_command("--breakdown")
        self.assertIn("BREAKDOWN non_positive_location_period.by_length: zero=1", out)
        self.assertIn(
            "BREAKDOWN measurement_null_vs_zero.null_strobila_by_origin: -", out
        )
        # One institution holds every row: identical with and without scope.
        code, unscoped = self.run_json("--breakdown")
        code, scoped = self.run_json(
            "--breakdown", "--organization-id", str(self.org.pk)
        )
        self.assertEqual(scoped["breakdown"], unscoped["breakdown"])
        self.assertEqual(scoped["checks"], unscoped["checks"])
        code, other = self.run_json(
            "--breakdown", "--organization-id", str(self.other_org.pk)
        )
        self.assertEqual(
            other["breakdown"]["non_positive_location_period"]["by_length"], {}
        )

    def test_breakdown_writes_nothing(self):
        self._anomalies()
        models = (Box, BoxLocation, BoxMovement, BiologicalMeasurement, AuditLog)
        counts_before = {model: model.objects.count() for model in models}
        writes = []

        def recorder(execute, sql, params, many, context):
            if WRITE_STATEMENT.match(sql):
                writes.append(sql)
            return execute(sql, params, many, context)

        with connection.execute_wrapper(recorder):
            code, out = self.run_command("--json", "--breakdown")
        self.assertEqual(writes, [])
        self.assertEqual(
            {model: model.objects.count() for model in models}, counts_before
        )
        self.assertIn("breakdown", json.loads(out))


class PlannedWeekdayHistoryMismatchTests(DataHealthTestCase):
    """The current weekday must match the latest dated history value (DM-026)."""

    def change(self, weekday, **fields):
        return BoxPlannedWeekdayChange.objects.create(
            box=self.box, planned_weekday=weekday, **fields
        )

    def test_mismatch_is_a_warning_with_box_ids_only(self):
        name = "planned_weekday_history_mismatch"
        _, report = self.run_json()
        self.assert_clean(report, name)  # No day and no history.
        Box.objects.filter(pk=self.box.pk).update(planned_weekday=2)
        code, report = self.run_json()
        self.assertEqual(code, 0)
        result = self.check(report, name)
        self.assertEqual((result["severity"], result["count"]), ("warning", 1))
        self.assertEqual(result["examples"], [self.box.pk])
        self.change(2)  # Backfilled value: consistent.
        self.assert_clean(self.run_json()[1], name)
        later = self.change(5, previous_weekday=2, effective_at=T0)
        self.assertEqual(self.check(self.run_json()[1], name)["count"], 1)
        Box.objects.filter(pk=self.box.pk).update(planned_weekday=5)
        self.assert_clean(self.run_json()[1], name)
        # Cleared by code that wrote no history.
        Box.objects.filter(pk=self.box.pk).update(planned_weekday=None)
        self.assertEqual(self.check(self.run_json()[1], name)["count"], 1)
        later.planned_weekday = None
        later.save(update_fields=["planned_weekday"])
        self.assert_clean(self.run_json()[1], name)
