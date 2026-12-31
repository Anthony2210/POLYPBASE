from datetime import date, datetime, timezone as dt_timezone
from decimal import Decimal
from unittest.mock import patch

from django.test import TestCase
from django.urls import reverse

from apps.measurements.models import DailyTemperature

from .biological_timeline import biological_timeline
from .family_charts import FAMILY_CHART_BATCH_SIZE, build_family_charts
from .models import Box, BoxLineage, BoxLocation, BoxMovement, SubcultureEvent
from .test_lineage_graph import LineageFixture

NOW = datetime(2026, 3, 20, 12, tzinfo=dt_timezone.utc)


class FamilyChartsApiTests(LineageFixture, TestCase):
    """Chart inputs of GET /api/boxes/<id>/lineage/charts/."""

    def get_charts(self, root, box_ids, organization=None):
        self.client.force_login(self.user)
        with patch("django.utils.timezone.now", return_value=NOW):
            return self.client.get(
                reverse("api_box_lineage_charts", args=[root.id]),
                {"box_ids": ",".join(str(box_id) for box_id in box_ids)},
                HTTP_X_ORGANIZATION_ID=str((organization or self.organization).id),
            )

    def stay(self, box, zone, start, end=None):
        return BoxLocation.objects.create(
            box=box,
            thermal_zone=zone,
            starts_at=datetime(
                start.year, start.month, start.day, tzinfo=dt_timezone.utc
            ),
            ends_at=(
                datetime(end.year, end.month, end.day, tzinfo=dt_timezone.utc)
                if end
                else None
            ),
        )

    def daily(self, zone, day, average):
        return DailyTemperature.objects.create(
            thermal_zone=zone,
            date=day,
            average_temperature_c=Decimal(average),
            min_temperature_c=Decimal(average),
            max_temperature_c=Decimal(average),
            measurement_count=1,
            computed_from_probes=True,
        )

    def by_id(self, payload):
        return {box["id"]: box for box in payload["results"]}

    def test_records_keep_zero_and_gaps(self):
        mother = self.box(1)
        daughter = self.box(2)
        self.record(mother, date(2026, 1, 5), 0, 0)
        # Two missing weeks stay missing: no row is invented between records.
        self.record(mother, date(2026, 1, 26), 12, 3, polyp_count_estimated=True)
        self.link(mother, daughter, allocated=7)

        response = self.get_charts(daughter, [mother.id, daughter.id])

        self.assertEqual(response.status_code, 200, response.content)
        boxes = self.by_id(response.json())
        self.assertEqual(
            [
                (point["date"], point["polyp_count"], point["ephyrae_count"])
                for point in boxes[mother.id]["measurements"]
            ],
            [("2026-01-05", 0, 0), ("2026-01-26", 12, 3)],
        )
        self.assertIs(
            boxes[mother.id]["measurements"][1]["polyp_count_estimated"], True
        )
        self.assertEqual(
            boxes[mother.id]["earliest_biological_measurement_on"], "2026-01-05"
        )
        self.assertEqual(boxes[daughter.id]["measurements"], [])
        self.assertIsNone(boxes[daughter.id]["earliest_biological_measurement_on"])

    def test_parent_snapshots_match_box_timeline_with_same_day_events(self):
        mother = self.box(1, status=Box.Status.INACTIVE)
        daughter = self.box(2, status=Box.Status.TRANSFERRED)
        sister = self.box(3)
        youngest = self.box(4)
        on = date(2026, 3, 2)
        first = self.link(mother, daughter, on=on, allocated=5).subculture_event
        BoxLineage.objects.create(
            parent_box=mother, child_box=sister, subculture_event=first
        )
        last = SubcultureEvent.objects.create(
            parent_box=mother,
            event_date=on,
            occurred_at=datetime(2026, 3, 2, 11, tzinfo=dt_timezone.utc),
            parent_state_sequence=2,
            parent_polyp_count_before=5,
            allocated_polyp_count=5,
            parent_polyp_count_after=0,
            parent_state_snapshot={},
        )
        BoxLineage.objects.create(
            parent_box=mother, child_box=youngest, subculture_event=last
        )
        legacy = self.link(mother, self.box(5)).subculture_event
        partial = SubcultureEvent.objects.create(
            parent_box=mother,
            event_date=on,
            occurred_at=datetime(2026, 3, 2, 12, tzinfo=dt_timezone.utc),
            parent_state_sequence=3,
            parent_polyp_count_before=0,
            parent_state_snapshot={},
        )
        self.record(mother, on, 0)

        response = self.get_charts(daughter, [mother.id, daughter.id])

        self.assertEqual(response.status_code, 200, response.content)
        boxes = self.by_id(response.json())
        snapshots = boxes[mother.id]["subcultures"]
        self.assertEqual(boxes[daughter.id]["subcultures"], [])
        self.assertEqual(boxes[mother.id]["measurements"][0]["state_sequence"], 1)
        self.assertEqual(
            {
                row["id"]: (row["polyp_count_before"], row["polyp_count_after"])
                for row in snapshots
            },
            {
                first.id: (10, 5),
                last.id: (5, 0),
                partial.id: (0, None),
                legacy.id: (None, None),
            },
        )
        self.assertEqual(len(snapshots), 4)
        timeline = {
            entry["id"]: entry
            for entry in biological_timeline(mother, context={})
            if entry["kind"] == "subculture"
        }
        for row in snapshots:
            self.assertEqual(row, {key: timeline[row["id"]][key] for key in row})
        [mother_only] = self.get_charts(daughter, [mother.id]).json()["results"]
        self.assertEqual(mother_only["subcultures"], snapshots)

    def test_average_uses_measured_days_of_the_stays_and_keeps_zero(self):
        mother = self.box(1, zone=self.zone)
        daughter = self.box(2, zone=self.warm_zone)
        unknown = self.box(3)
        self.link(mother, daughter, allocated=3)
        self.link(mother, unknown, allocated=3)
        self.record(mother, date(2026, 3, 2), 10)
        self.stay(mother, self.zone, date(2026, 3, 1))
        self.daily(self.zone, date(2026, 3, 2), "0.00")
        self.daily(self.zone, date(2026, 3, 3), "3.00")
        # A day before the stay belongs to another occupant of the zone.
        self.daily(self.zone, date(2026, 2, 20), "30.00")
        self.record(daughter, date(2026, 3, 9), 3)
        self.stay(daughter, self.warm_zone, date(2026, 3, 9))
        self.daily(self.warm_zone, date(2026, 3, 9), "19.00")

        payload = self.get_charts(mother, [mother.id, daughter.id, unknown.id]).json()

        boxes = self.by_id(payload)
        self.assertEqual(boxes[mother.id]["average_temperature_c"], 1.5)
        self.assertEqual(boxes[daughter.id]["average_temperature_c"], 19.0)
        # No measured day is unknown, never zero, even with a setpoint.
        self.assertIsNone(boxes[unknown.id]["average_temperature_c"])
        self.assertEqual(
            [period["zone_id"] for period in boxes[mother.id]["temperature_periods"]],
            [self.zone.id],
        )
        self.assertIn(str(self.zone.id), payload["temperatures_by_zone"])

    def test_foreign_zones_are_masked_in_temperatures_and_movements(self):
        mother = self.box(1, zone=self.zone)
        daughter = self.box(2)
        self.link(mother, daughter, allocated=3)
        self.record(mother, date(2026, 3, 2), 10)
        self.stay(mother, self.foreign_zone, date(2026, 2, 1), date(2026, 3, 1))
        self.stay(mother, self.zone, date(2026, 3, 1))
        self.daily(self.foreign_zone, date(2026, 2, 10), "12.00")
        BoxMovement.objects.create(
            box=mother,
            from_thermal_zone=self.foreign_zone,
            to_thermal_zone=self.zone,
            moved_at=datetime(2026, 3, 1, 9, tzinfo=dt_timezone.utc),
        )

        response = self.get_charts(daughter, [mother.id])

        self.assertEqual(response.status_code, 200, response.content)
        self.assertNotIn("Secret foreign room", response.content.decode())
        payload = response.json()
        self.assertNotIn(str(self.foreign_zone.id), payload["temperatures_by_zone"])
        [box] = payload["results"]
        self.assertEqual(
            {location["thermal_zone"]["id"] for location in box["locations"]},
            {self.zone.id},
        )
        [movement] = box["movements"]
        self.assertIsNone(movement["from_thermal_zone"])
        self.assertEqual(movement["to_thermal_zone"]["id"], self.zone.id)
        self.assertIsNone(box["average_temperature_c"])

    def test_only_boxes_of_the_visible_family_are_read(self):
        mother = self.box(1)
        daughter = self.box(2)
        stranger = self.box(3)
        foreign_daughter = self.box(4, organization=self.other_organization)
        self.link(mother, daughter)
        self.link(mother, foreign_daughter)
        foreign_mother_event = self.link(foreign_daughter, self.box(5), allocated=8)

        response = self.get_charts(mother, [mother.id, daughter.id])
        self.assertEqual(response.status_code, 200)
        visible_event_ids = {
            event["id"]
            for box in response.json()["results"]
            for event in box["subcultures"]
        }
        self.assertNotIn(foreign_mother_event.subculture_event_id, visible_event_ids)
        for box_ids in ([stranger.id], [daughter.id, foreign_daughter.id]):
            response = self.get_charts(mother, box_ids)
            self.assertEqual(response.status_code, 400)
        # The other institution's root is not reachable from the active one.
        self.assertEqual(
            self.get_charts(foreign_daughter, [foreign_daughter.id]).status_code, 404
        )

    def test_box_ids_are_validated(self):
        root = self.box(1)
        for raw in ("", "a", f"{root.id},{root.id}", "-1"):
            self.client.force_login(self.user)
            response = self.client.get(
                reverse("api_box_lineage_charts", args=[root.id]),
                {"box_ids": raw},
                HTTP_X_ORGANIZATION_ID=str(self.organization.id),
            )
            self.assertEqual(response.status_code, 400, raw)
        too_many = list(range(1, FAMILY_CHART_BATCH_SIZE + 2))
        self.assertEqual(self.get_charts(root, too_many).status_code, 400)

    def test_inactive_box_is_charted(self):
        mother = self.box(1, status=Box.Status.INACTIVE)
        daughter = self.box(2)
        self.link(mother, daughter)
        self.record(mother, date(2026, 1, 5), 4)

        [box] = self.get_charts(daughter, [mother.id]).json()["results"]

        self.assertEqual(box["id"], mother.id)
        self.assertEqual(len(box["measurements"]), 1)

    def test_location_setpoint_stands_apart_from_the_measured_mean(self):
        # A setpoint at 0 °C is real; it never enters the measured mean.
        measured = self.box(1, zone=self.zone)
        self.stay(measured, self.zone, date(2026, 3, 1))
        self.daily(self.zone, date(2026, 3, 2), "4.00")
        self.record(measured, date(2026, 3, 2), 10)
        setpoint_only = self.box(2, zone=self.warm_zone)
        self.stay(setpoint_only, self.warm_zone, date(2026, 3, 1))
        unlocated = self.box(3)
        self.link(measured, setpoint_only, allocated=2)
        self.link(measured, unlocated, allocated=2)

        boxes = self.by_id(
            self.get_charts(
                measured, [measured.id, setpoint_only.id, unlocated.id]
            ).json()
        )

        self.assertEqual(boxes[measured.id]["average_temperature_c"], 4.0)
        self.assertEqual(boxes[measured.id]["location_setpoint_c"], "0.0")
        self.assertIsNone(boxes[setpoint_only.id]["average_temperature_c"])
        self.assertEqual(boxes[setpoint_only.id]["location_setpoint_c"], "19.0")
        self.assertIsNone(boxes[unlocated.id]["location_setpoint_c"])

    def test_inactive_box_reads_its_last_location_never_a_hidden_one(self):
        local_last = self.box(1, status=Box.Status.INACTIVE)
        self.stay(local_last, self.zone, date(2026, 1, 1), date(2026, 2, 1))
        self.stay(local_last, self.warm_zone, date(2026, 2, 1), date(2026, 3, 1))
        foreign_last = self.box(2, status=Box.Status.INACTIVE)
        self.stay(foreign_last, self.warm_zone, date(2026, 1, 1), date(2026, 2, 1))
        self.stay(foreign_last, self.foreign_zone, date(2026, 2, 1), date(2026, 3, 1))
        root = self.box(3)
        self.link(local_last, root, allocated=2)
        self.link(local_last, foreign_last, allocated=2)

        response = self.get_charts(root, [local_last.id, foreign_last.id])

        boxes = self.by_id(response.json())
        self.assertEqual(boxes[local_last.id]["location_setpoint_c"], "19.0")
        # The hidden last location is not replaced by an earlier one.
        self.assertIsNone(boxes[foreign_last.id]["location_setpoint_c"])
        self.assertNotIn("12.0", response.content.decode())
        self.assertNotIn("Secret foreign room", response.content.decode())

    def test_query_count_does_not_grow_with_the_batch(self):
        def family(start, size):
            root = self.box(start, zone=self.zone)
            self.stay(root, self.zone, date(2026, 1, 1))
            boxes = [root]
            for number in range(start + 1, start + size):
                child = self.box(number, zone=self.warm_zone)
                self.stay(child, self.warm_zone, date(2026, 1, 1))
                self.record(child, date(2026, 1, 5), 3)
                self.record(child, date(2026, 1, 12), 0)
                BoxMovement.objects.create(
                    box=child,
                    from_thermal_zone=self.zone,
                    to_thermal_zone=self.warm_zone,
                    moved_at=datetime(2026, 1, 1, 9, tzinfo=dt_timezone.utc),
                )
                self.link(boxes[-1], child, allocated=3)
                boxes.append(child)
            self.record(root, date(2026, 1, 5), 9)
            return root, boxes

        self.daily(self.zone, date(2026, 1, 5), "4.00")
        self.daily(self.warm_zone, date(2026, 1, 5), "18.00")
        for root, boxes in (family(1, 2), family(100, FAMILY_CHART_BATCH_SIZE)):
            with (
                self.subTest(batch_size=len(boxes)),
                patch("django.utils.timezone.now", return_value=NOW),
                self.assertNumQueries(15),
            ):
                payload = build_family_charts(
                    root_box=root,
                    organization_ids=[self.organization.id],
                    box_ids=[box.id for box in boxes],
                    reference_date=date(2026, 3, 20),
                )
            self.assertEqual(len(payload["results"]), len(boxes))
            self.assertEqual(
                sum(len(box["subcultures"]) for box in payload["results"]),
                len(boxes) - 1,
            )
