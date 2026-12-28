from datetime import UTC, datetime, time, timedelta
from unittest.mock import patch

from django.test import TestCase
from django.urls import reverse
from rest_framework.test import APIClient

from apps.audit.models import AuditLog
from apps.measurements.models import DailyTemperature
from apps.measurements.services import (
    MeasurementWriteInvalid,
    create_biological_measurement,
)

from .box_history import box_chart_lifecycle_events, box_history
from .data_health import run_data_health
from .data_health_history import (
    check_audit_dangling_location_reference,
    check_audit_dangling_movement_reference,
)
from .data_health_plausibility import _lifecycle_transitions
from .effective_history import EventKind
from .effective_history_sources import load_box_source_history
from .missing_measurement_weeks import box_missing_measurement_weeks
from .models import MOVEMENT_WEEK_TIME_ZONE as PARIS, Box, BoxMovement
from .movement_corrections import correct_box_movement
from .services import qualify_pending_box
from .temperature_history import daily_temperature_periods, temperature_stays
from .temperature_setpoints import box_setpoint_weeks
from .test_inactive_status_repairs import RepairFixture, instant
from .weekly_planning import TRANSITIONS, _recent_transitions, overview_weekly_status


class InactiveStatusReaderIntegrationTests(RepairFixture, TestCase):
    """Apply repairs through the service and read the same box through its public APIs."""

    def setUp(self):
        super().setUp()
        self.client = APIClient()
        self.client.force_authenticate(self.actor)
        Box.objects.filter(pk=self.box.pk).update(
            created_on=instant(1).date(), planned_weekday=4
        )
        DailyTemperature.objects.bulk_create(
            DailyTemperature(
                thermal_zone=zone, date=instant(day).date(), average_temperature_c=0
            )
            for zone in (self.zone, self.other)
            for day in (7, 8, 10, 11, 12, 15)
        )

    def apply(self, selection):
        with patch("django.utils.timezone.now", return_value=instant(16)):
            return super().apply(selection)

    def read(self, route, *, overview=False, **params):
        with patch("django.utils.timezone.now", return_value=instant(16)):
            response = self.client.get(
                reverse(route, args=[] if overview else [self.box.pk]),
                params,
                HTTP_X_ORGANIZATION_ID=str(self.org.pk),
            )
        self.assertEqual(response.status_code, 200, response.content)
        return response.json()

    def assert_readers(
        self,
        *,
        zone,
        lifecycle,
        movements=(),
        temperatures=(),
        missing=False,
        missed=False,
        repaired=False,
        last_tracked=None,
    ):
        self.box.refresh_from_db()
        detail = self.read("api_box_detail")
        self.assertEqual(detail["status"], "active" if zone else "inactive")
        self.assertEqual(
            detail["thermal_zone"]["id"] if detail["thermal_zone"] else None, zone
        )

        events = self.read("api_box_history")["events"]
        status_events = [
            event for event in events if event["id"].startswith("lifecycle:")
        ]
        self.assertCountEqual([event["kind"] for event in status_events], lifecycle)
        stops = [event for event in status_events if event["kind"] == "deactivation"]
        chart = box_chart_lifecycle_events(boxes=[self.box]).get(self.box.pk, [])
        self.assertEqual(chart, stops)
        lineage = self.read("api_box_lineage")
        lineage_node = next(
            node for node in lineage["nodes"] if node["id"] == self.box.pk
        )
        expected_lineage_events = [
            {"kind": event["kind"], "occurred_at": event["occurred_at"]}
            for event in chart
        ] + [
            {"kind": event["kind"], "occurred_at": event["occurred_at"]}
            for event in events
            if event["provenance"] == "box_movement"
            and event["kind"] == "reactivation"
        ]
        self.assertEqual(lineage_node["lifecycle_events"], expected_lineage_events)
        if last_tracked is not None:
            self.assertEqual(stops[0]["evidence"]["last_tracked_on"], last_tracked)
        self.assertCountEqual(
            [
                (int(event["id"].split(":")[1]), event["kind"])
                for event in events
                if event["id"].startswith("movement:")
            ],
            movements,
        )

        rows = self.read("api_overview_active_boxes", overview=True)["results"]
        self.assertEqual([row["id"] for row in rows], [self.box.pk] if zone else [])
        if zone:
            row = rows[0]
            self.assertEqual(row["thermal_zone"]["id"], zone)
            self.assertEqual(row["lifecycle_events"], stops)
            self.assertCountEqual(
                [(move["id"], move["kind"]) for move in row["movements"]], movements
            )
            self.assertEqual("2026-W37" in row["missed_weeks"], missed)

        weeks = self.read("api_box_missing_measurement_weeks")["missing_weeks"]
        self.assertEqual(
            any(week["iso_week"] == "2026-W37" and week["can_fill"] for week in weeks),
            missing,
        )
        readings = self.read(
            "api_box_temperatures", start="2026-09-07", end="2026-09-15"
        )["results"]
        self.assertCountEqual(
            [
                (
                    int(point["date"][-2:]),
                    point["zone_id"],
                    point["average_temperature_c"],
                )
                for point in readings
            ],
            [(day, location, 0) for day, location in temperatures],
        )
        report = run_data_health(organization_id=self.org.pk)
        self.assertEqual(report["summary"]["failing"], 0, report["checks"])
        journal = self.read("api_box_modifications")["results"]
        self.assertEqual(
            [row["action_code"] for row in journal],
            ["box_inactive_status_repaired"] if repaired else [],
        )

    def test_terminal_cancel(self):
        stop = self.deactivate()
        before = [(day, self.zone.pk) for day in (7, 8)]
        self.assert_readers(zone=None, lifecycle=["deactivation"], temperatures=before)
        self.apply(self.selection(stop, "cancel_deactivation"))
        self.assert_readers(
            zone=self.zone.pk,
            lifecycle=[],
            temperatures=[(day, self.zone.pk) for day in (7, 8, 10, 11, 12, 15)],
            missing=True,
            missed=True,
            repaired=True,
        )

    def test_same_location_pair_ten_minutes_apart_with_later_departure(self):
        Box.objects.filter(pk=self.box.pk).update(planned_weekday=1)
        stop = self.deactivate()
        resume = self.reactivate(self.zone)
        with patch("django.utils.timezone.now", return_value=instant(15)):
            departure = self.depart(self.other)
        temperatures = [(day, self.zone.pk) for day in (7, 8, 10, 11, 12, 15)] + [
            (15, self.other.pk)
        ]
        self.assert_readers(
            zone=self.other.pk,
            lifecycle=["deactivation", "reactivation"],
            movements=[(resume.pk, "reactivation"), (departure.pk, "ordinary")],
            temperatures=temperatures,
        )
        self.apply(self.selection(stop, "cancel_pair"))
        self.assert_readers(
            zone=self.other.pk,
            lifecycle=[],
            movements=[(departure.pk, "ordinary")],
            temperatures=temperatures,
            missing=True,
            missed=True,
            repaired=True,
        )
        departure.refresh_from_db()
        self.assertEqual(departure.origin_location_id, self.period.pk)
        self.assertEqual(departure.moved_at, instant(15))

    def test_different_location_pair_keeps_the_move_on_its_recorded_day(self):
        Box.objects.filter(pk=self.box.pk).update(planned_weekday=1)
        stop = self.deactivate()
        resume = self.reactivate(self.other)
        temperatures = [(7, self.zone.pk), (8, self.zone.pk)] + [
            (day, self.other.pk) for day in (8, 10, 11, 12, 15)
        ]
        self.assert_readers(
            zone=self.other.pk,
            lifecycle=["deactivation", "reactivation"],
            movements=[(resume.pk, "reactivation")],
            temperatures=temperatures,
        )
        self.apply(self.selection(stop, "cancel_pair"))
        self.assert_readers(
            zone=self.other.pk,
            lifecycle=[],
            movements=[(resume.pk, "ordinary")],
            temperatures=temperatures,
            missing=True,
            missed=True,
            repaired=True,
        )
        resume.refresh_from_db()
        self.assertEqual(resume.moved_at, instant(8, 10))

    def test_inactive_qualification(self):
        self.period.delete()
        self.box.status = Box.Status.PENDING_REVIEW
        self.box.thermal_zone = None
        self.box.save(update_fields=["status", "thermal_zone"])
        with patch("django.utils.timezone.now", return_value=instant(8)):
            qualify_pending_box(
                box=self.box,
                target_status=Box.Status.INACTIVE,
                user=self.actor,
                reason_missing_from_history=True,
            )
        original = AuditLog.objects.latest("pk")
        self.assert_readers(zone=None, lifecycle=["qualification"])
        self.apply(self.selection(original, "qualify_active", zone_id=self.other.pk))
        self.assert_readers(
            zone=self.other.pk,
            lifecycle=["qualification"],
            temperatures=[(day, self.other.pk) for day in (8, 10, 11, 12, 15)],
            missing=True,
            missed=True,
            repaired=True,
        )

    def test_extended_stop_includes_the_last_tracked_day(self):
        stop = self.deactivate()
        self.assert_readers(
            zone=None,
            lifecycle=["deactivation"],
            temperatures=[(day, self.zone.pk) for day in (7, 8)],
        )
        end = instant(11).date()
        self.apply(self.selection(stop, "extend_to_date", end_on=end))
        self.assert_readers(
            zone=None,
            lifecycle=["deactivation"],
            temperatures=[(day, self.zone.pk) for day in (7, 8, 10, 11)],
            missing=True,
            repaired=True,
            last_tracked=end.isoformat(),
        )


class InactiveStatusHistoryTests(RepairFixture, TestCase):
    def events(self):
        return {
            event["id"]: event
            for event in box_history(box=self.box, user=self.actor)["events"]
        }

    def source_events(self):
        history = load_box_source_history(
            organization_id=self.org.pk, box_id=self.box.pk
        )
        return {event.identity.key: event for event in history.events}

    def transition_days(self, *, since=None):
        with self.assertNumQueries(1):
            transitions = _recent_transitions(
                organization_id=self.org.pk,
                box_ids=[self.box.pk],
                since=since,
                today=instant(13).date(),
                tz=PARIS,
            )
        return transitions.get(self.box.pk, [])

    def test_terminal_cancel_removes_marker_from_all_projections(self):
        stop = self.deactivate()
        key = f"lifecycle:{stop.pk}"
        self.assertIn(key, self.events())
        self.apply(self.selection(stop, "cancel_deactivation"))
        self.box.refresh_from_db()
        self.assertNotIn(key, self.events())
        self.assertNotIn(key, self.source_events())
        with self.assertNumQueries(8):
            chart = box_chart_lifecycle_events(boxes=[self.box])
        self.assertEqual(chart[self.box.pk], [])
        self.assertEqual(self.transition_days(), [])
        self.assertEqual(AuditLog.objects.get(pk=stop.pk).metadata, stop.metadata)

    def test_same_zone_cancel_restores_planning_and_ignores_only_named_dangling_audits(
        self,
    ):
        stop = self.deactivate()
        movement = self.reactivate(self.zone)
        resume = AuditLog.objects.latest("pk")
        original = AuditLog.objects.get(
            metadata__movement_id=movement.pk, metadata__movement_kind="reactivation"
        )
        original.metadata["closed_location_ids"] = [movement.destination_location_id]
        AuditLog.objects.filter(pk=original.pk).update(metadata=original.metadata)
        receipt = self.apply(self.selection(stop, "cancel_pair"))
        self.box.refresh_from_db()
        self.box.created_on = instant(1).date()
        self.box.planned_weekday = 1
        self.box.planned_weekday_changed_recently = False
        self.box.recorded_current_week = False
        self.box.recorded_previous_week = True
        with self.assertNumQueries(1):
            status, _ = overview_weekly_status(
                boxes=[self.box],
                organization_ids=[self.org.pk],
                today=instant(13).date(),
                tz=PARIS,
            )
        self.assertEqual(status[self.box.pk]["missed_weeks"], ["2026-W37"])
        details, source = self.events(), self.source_events()
        for key in (
            f"lifecycle:{stop.pk}",
            f"lifecycle:{resume.pk}",
            f"movement:{movement.pk}",
        ):
            self.assertNotIn(key, details)
            self.assertNotIn(key, source)
        report = run_data_health(organization_id=self.org.pk)
        self.assertEqual(report["summary"]["failing"], 0, report["checks"])
        named_ids = [change["id"] for change in receipt.metadata["audit_changes"]]
        self.assertEqual(AuditLog.objects.filter(pk__in=named_ids).count(), 3)

        # An unrelated audit referencing the same deleted objects is still a finding.
        orphan = AuditLog.objects.create(
            organization=self.org,
            object_type="box",
            object_id=self.box.global_code,
            action=AuditLog.Action.UPDATE,
            metadata={
                "box_id": self.box.pk,
                "movement_id": movement.pk,
                "closed_location_ids": [movement.destination_location_id],
            },
        )
        with self.assertNumQueries(1):
            missing_movements = check_audit_dangling_movement_reference(
                organization_id=self.org.pk, example_limit=10
            )
        with self.assertNumQueries(2):
            missing_periods = check_audit_dangling_location_reference(
                organization_id=self.org.pk, example_limit=10
            )
        self.assertEqual(missing_movements.examples, (orphan.pk,))
        self.assertEqual(missing_periods.examples, (orphan.pk,))

    def test_journal_keeps_originals_and_box_modifications_include_only_the_repair(
        self,
    ):
        stop = self.deactivate()
        self.reactivate(self.zone)
        self.apply(self.selection(stop, "cancel_pair"))
        client = APIClient()
        client.force_authenticate(self.actor)
        scope = {"HTTP_X_ORGANIZATION_ID": str(self.org.pk)}

        def codes(route, *args, **params):
            response = client.get(reverse(route, args=args), params, **scope)
            self.assertEqual(response.status_code, 200, response.content)
            return [row["action_code"] for row in response.json()["results"]]

        self.assertCountEqual(
            codes("api_profile_journal", period="all"),
            [
                "box_deactivated",
                "box_reactivated",
                "box_location_recorded",
                "box_inactive_status_repaired",
            ],
        )
        self.assertEqual(
            codes("api_profile_journal", period="all", shortcut="corrections_only"), []
        )
        self.assertEqual(
            codes("api_box_modifications", self.box.pk),
            ["box_inactive_status_repaired"],
        )

    def test_other_zone_cancel_retains_ordinary_movement_proof_through_correction(self):
        stop = self.deactivate()
        movement = self.reactivate(self.other)
        self.apply(self.selection(stop, "cancel_pair"))
        self.box.refresh_from_db()
        key = f"movement:{movement.pk}"
        self.assertTrue(self.events()[key]["evidence"]["recorded_via_polypbase"])
        correct_box_movement(
            box_id=self.box.pk,
            movement_id=movement.pk,
            organization_ids=[self.org.pk],
            user=self.actor,
            data={"expected_revision": 1, "notes": "Corrected note"},
        )
        detail = self.events()[key]
        self.assertEqual(detail["kind"], "ordinary")
        self.assertEqual(detail["evidence"]["revision"], 2)
        self.assertTrue(detail["evidence"]["recorded_via_polypbase"])
        source = self.source_events()[key]
        self.assertEqual(source.kind, EventKind.MOVEMENT)
        self.assertTrue(source.details["recorded_via_polypbase"])

    def test_joined_departure_replays_its_original_audit_and_later_correction(self):
        stop = self.deactivate()
        self.reactivate(self.zone)
        departed = self.depart(self.other)
        original = AuditLog.objects.get(metadata__movement_id=departed.pk)
        receipt = self.apply(self.selection(stop, "cancel_pair"))
        self.box.refresh_from_db()
        key = f"movement:{departed.pk}"
        self.assertTrue(self.events()[key]["evidence"]["recorded_via_polypbase"])
        correct_box_movement(
            box_id=self.box.pk,
            movement_id=departed.pk,
            organization_ids=[self.org.pk],
            user=self.actor,
            data={"expected_revision": 1, "notes": "A later correction"},
        )
        self.assertTrue(self.events()[key]["evidence"]["recorded_via_polypbase"])
        source = self.source_events()[key]
        self.assertTrue(source.details["recorded_via_polypbase"])
        self.assertEqual(
            AuditLog.objects.get(pk=original.pk).metadata, original.metadata
        )
        self.assertIn(
            receipt.pk, {source_ref.source_id for source_ref in source.sources}
        )

    def test_unrepaired_movement_cannot_supply_a_nonzero_baseline(self):
        self.deactivate()
        movement = self.reactivate(self.other)
        original = AuditLog.objects.get(
            metadata__movement_id=movement.pk, metadata__movement_kind="reactivation"
        )
        original.metadata.update(revision=1, is_status_repair_overlay=True)
        AuditLog.objects.filter(pk=original.pk).update(metadata=original.metadata)
        BoxMovement.objects.filter(pk=movement.pk).update(revision=1)
        detail = self.events()[f"movement:{movement.pk}"]
        self.assertFalse(detail["evidence"]["recorded_via_polypbase"])

    def test_unrepaired_weekly_transition_uses_the_audit_recorded_day(self):
        stop = self.deactivate()
        AuditLog.objects.filter(pk=stop.pk).update(created_at=instant(9))
        self.assertEqual(
            self.transition_days(),
            [(instant(9).date(), TRANSITIONS["active->inactive"])],
        )

    def test_extended_stop_uses_effective_local_day_even_if_original_predates_window(
        self,
    ):
        stop = self.deactivate()
        revised_day = instant(11).date()
        self.apply(self.selection(stop, "extend_to_date", end_on=revised_day))
        self.box.refresh_from_db()
        key = f"lifecycle:{stop.pk}"
        first_untracked = revised_day + timedelta(days=1)
        at = datetime.combine(first_untracked, time.min, tzinfo=PARIS)
        detail = self.events()[key]
        self.assertEqual(datetime.fromisoformat(detail["occurred_at"]), at)
        self.assertEqual(detail["evidence"]["recorded_at"], stop.created_at.isoformat())
        self.assertEqual(detail["evidence"]["last_tracked_on"], revised_day.isoformat())
        self.assertEqual(
            box_chart_lifecycle_events(boxes=[self.box])[self.box.pk], [detail]
        )
        self.assertEqual(self.source_events()[key].temporal.instant, at)
        transition = [(first_untracked, TRANSITIONS["active->inactive"])]
        self.assertEqual(self.transition_days(since=instant(10).date()), transition)
        with self.assertNumQueries(1):
            health = _lifecycle_transitions(
                [{"box_id": self.box.pk, "organization_id": self.org.pk}]
            )
        self.assertEqual(health[self.box.pk], transition)

    def test_repaired_qualification_assigns_the_new_period_without_a_movement(self):
        Box.objects.filter(pk=self.box.pk).update(status=Box.Status.PENDING_REVIEW)
        with patch("django.utils.timezone.now", return_value=instant(8)):
            qualify_pending_box(
                box=self.box,
                target_status=Box.Status.INACTIVE,
                user=self.actor,
                reason_missing_from_history=True,
            )
        original = AuditLog.objects.latest("pk")
        self.apply(self.selection(original, "qualify_active", zone_id=self.other.pk))
        self.box.refresh_from_db()
        key = f"lifecycle:{original.pk}"
        source = self.source_events()[key]
        at = datetime.combine(instant(8).date(), time.min, tzinfo=UTC)
        self.assertTrue(source.established)
        self.assertEqual(source.kind, EventKind.LOCATION_ASSIGNMENT)
        self.assertEqual(source.temporal.instant, at)
        self.assertEqual(source.destination_zone_id, self.other.pk)
        self.assertEqual(datetime.fromisoformat(self.events()[key]["occurred_at"]), at)
        self.assertFalse(self.box.movements.exists())
        days = list(
            daily_temperature_periods(
                self.box,
                temperature_stays(self.box),
                instant(7).date(),
                instant(9).date(),
            )
        )
        selected = next(row for row in days if row["zone_id"] == self.other.pk)
        self.assertEqual(selected["start"], instant(8).date().isoformat())

    def test_premature_deactivation_reopens_only_the_repaired_record_dates(self):
        stop = self.deactivate()
        Box.objects.filter(pk=self.box.pk).update(planned_weekday=4)
        self.zone.target_temperature_c = 0
        self.zone.save(update_fields=["target_temperature_c"])
        today = instant(13).date() + timedelta(days=1)
        repaired_day = instant(10).date()
        end_day = instant(11).date()

        def record(day):
            return create_biological_measurement(
                box_id=self.box.pk,
                organization_ids=[self.org.pk],
                user=self.actor,
                data={"measured_on": day, "polyp_count": 0, "ephyrae_count": 0},
            )

        def missing():
            return box_missing_measurement_weeks(
                box=self.box, user=self.actor, today=today
            )["missing_weeks"]

        self.box.refresh_from_db()
        with self.assertRaises(MeasurementWriteInvalid):
            record(repaired_day)
        week = "2026-W37"
        self.assertNotIn(week, [row["iso_week"] for row in missing()])
        self.assertLess(
            max(point["interval_end"] for point in box_setpoint_weeks(self.box)),
            repaired_day.isoformat(),
        )
        self.apply(self.selection(stop, "extend_to_date", end_on=end_day))
        self.box.refresh_from_db()
        self.assertTrue(
            next(row for row in missing() if row["iso_week"] == week)["can_fill"]
        )
        self.assertEqual(
            max(point["interval_end"] for point in box_setpoint_weeks(self.box)),
            end_day.isoformat(),
        )
        with self.assertRaises(MeasurementWriteInvalid):
            record(end_day + timedelta(days=1))
        written = record(end_day)
        self.assertEqual(written.polyp_count, 0)
        self.assertNotIn(week, [row["iso_week"] for row in missing()])
