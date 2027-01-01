from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, time, timedelta
from threading import Barrier
from unittest import skipUnless
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.core.exceptions import ValidationError
from django.db import close_old_connections, connection, connections
from django.test import TestCase, TransactionTestCase, override_settings
from django.urls import reverse

from apps.accounts.models import OrganizationMembership
from apps.audit.models import AuditLog
from apps.measurements.models import DailyTemperature
from apps.organizations.models import Organization
from apps.taxonomy.models import Species, Strain

from config.disposable_postgres import DisposablePostgresFlushMixin

from .admin_movement_removals import (
    apply_admin_movement_removal,
    plan_admin_movement_removal,
)
from .box_history import box_chart_lifecycle_events
from .data_health import run_data_health
from .inactive_status_repairs import (
    apply_inactive_status_repair,
    plan_inactive_status_repair,
)
from .models import (
    MOVEMENT_WEEK_TIME_ZONE as PARIS,
    Box,
    BoxGlobalIdentity,
    BoxLocation,
    BoxMovement,
    HistoricalBoxMovement,
    ThermalZone,
    new_box_global_identity,
)
from .movement_corrections import BoxMovementConflict, correct_box_movement
from .movement_insertions import insert_box_movement
from .services import deactivate_box, move_box_to_thermal_zone, reactivate_box


def noon(day):
    return datetime.combine(day, time(12), tzinfo=PARIS)


def noon_of(stop):
    """The stored instant of a deactivation audit."""
    return datetime.fromisoformat(stop.metadata["changed_at"])


ENTERED = date(2026, 3, 2)
W1, W2, W3, W4 = (
    date(2026, 3, 10),
    date(2026, 3, 17),
    date(2026, 3, 24),
    date(2026, 3, 31),
)


class RemovalFixture:
    def setUp(self):
        super().setUp()
        users = get_user_model().objects
        self.org = Organization.objects.create(name="Removal route QA")
        self.other = Organization.objects.create(name="Removal route elsewhere")
        self.admin = users.create_user(
            username="rm-admin", email="rm-admin@example.org"
        )
        self.second_admin = users.create_user(
            username="rm-admin-2", email="rm-admin-2@example.org"
        )
        self.technician = users.create_user(
            username="rm-tech", email="rm-tech@example.org"
        )
        self.viewer = users.create_user(
            username="rm-viewer", email="rm-viewer@example.org"
        )
        self.foreign_admin = users.create_user(
            username="rm-foreign", email="rm-foreign@example.org"
        )
        roles = OrganizationMembership.Role
        for user, org, role in (
            (self.admin, self.org, roles.ADMIN),
            (self.second_admin, self.org, roles.ADMIN),
            (self.technician, self.org, roles.LAB_TECHNICIAN),
            (self.viewer, self.org, roles.VIEWER),
            (self.foreign_admin, self.other, roles.ADMIN),
        ):
            OrganizationMembership.objects.create(
                user=user, organization=org, role=role
            )
        species = Species.objects.create(
            scientific_name="Aurelia removal", genus_species_code="ARM"
        )
        self.strain = Strain.objects.create(
            organization=self.org, species=species, code="ARM-QA-1", number=1
        )
        self.a, self.b, self.c = [
            ThermalZone.objects.create(organization=self.org, name=name)
            for name in ("Zone A", "Zone B", "Zone C")
        ]
        self.foreign_zone = ThermalZone.objects.create(
            organization=self.other, name="Private elsewhere"
        )
        self.box = self.make_box("ARM-QA-1.001", self.org)
        self.origin = self.box.locations.get()

    def make_box(self, code, org, zone=None):
        zone = zone or self.a
        box = Box.objects.create(
            organization=org,
            global_code=code,
            box_number=code.rsplit(".", 1)[1],
            strain=self.strain,
            thermal_zone=zone,
            entered_on=ENTERED,
            global_identity=new_box_global_identity(
                BoxGlobalIdentity.AllocationReason.AUTOMATIC_CREATION
            ),
        )
        BoxLocation.objects.create(box=box, thermal_zone=zone, starts_at=noon(ENTERED))
        return box

    def move(self, zone, day, box=None):
        return move_box_to_thermal_zone(
            box=box or self.box,
            thermal_zone=zone,
            moved_at=noon(day),
            user=self.admin,
            notes=f"Synthetic move on {day.isoformat()}",
        )

    def insert_past(self, day, zone):
        insert_box_movement(
            box_id=self.box.pk,
            organization_ids=[self.org.pk],
            user=self.admin,
            data={
                "date": day.isoformat(),
                "to_thermal_zone_id": zone.pk,
                "expected_revision": Box.objects.get(
                    pk=self.box.pk
                ).movement_history_revision,
            },
        )

    def deactivate(self, day):
        with patch("django.utils.timezone.now", return_value=noon(day)):
            deactivate_box(box=self.box, user=self.admin, reason="Synthetic stop")

    def reactivate(self, zone, day):
        with patch("django.utils.timezone.now", return_value=noon(day)):
            reactivate_box(box=self.box, thermal_zone=zone, user=self.admin)
        return self.box.movements.get(kind=BoxMovement.Kind.REACTIVATION)

    def snapshot(self):
        return {
            "box": list(Box.objects.filter(pk=self.box.pk).values()),
            "periods": list(self.box.locations.order_by("pk").values()),
            "movements": list(self.box.movements.order_by("pk").values()),
            "audits": AuditLog.objects.count(),
        }


@override_settings(SECURE_SSL_REDIRECT=False)
class AdminMovementRemovalRouteTests(RemovalFixture, TestCase):
    def setUp(self):
        super().setUp()
        self.client.force_login(self.admin)

    def headers(self, org=None):
        return {"HTTP_X_ORGANIZATION_ID": str((org or self.org).pk)}

    def preview(self, movement, *, box=None, org=None):
        return self.client.get(
            reverse(
                "api_box_movement_removal_preview",
                args=[(box or self.box).pk, getattr(movement, "pk", movement)],
            ),
            **self.headers(org),
        )

    def apply(self, movement, fingerprint, *, reason="", box=None, org=None):
        return self.client.post(
            reverse(
                "api_box_movement_removal_apply",
                args=[(box or self.box).pk, getattr(movement, "pk", movement)],
            ),
            {"expected_fingerprint": fingerprint, "reason": reason},
            content_type="application/json",
            **self.headers(org),
        )

    def remove(self, movement, reason=""):
        preview = self.preview(movement)
        self.assertEqual(preview.status_code, 200, preview.content)
        before = self.snapshot()
        self.assertEqual(self.preview(movement).json(), preview.json())
        self.assertEqual(self.snapshot(), before)
        result = self.apply(movement, preview.json()["fingerprint"], reason=reason)
        self.assertEqual(result.status_code, 200, result.content)
        self.assertFalse(result.json()["replayed"])
        self.box.refresh_from_db()
        return preview.json(), result.json()

    def refused(self, movement, code, status=409):
        before = self.snapshot()
        response = self.preview(movement)
        self.assertEqual(response.status_code, status, response.content)
        self.assertEqual(response.json()["code"], code)
        self.assertEqual(self.snapshot(), before)
        return response.json()

    def history(self):
        response = self.client.get(
            reverse("api_box_history", args=[self.box.pk]), **self.headers()
        )
        self.assertEqual(response.status_code, 200)
        return response.json()["events"]

    def movement_events(self):
        return [
            event for event in self.history() if event["provenance"] == "box_movement"
        ]

    def assert_healthy(self):
        report = run_data_health(organization_id=self.org.pk)
        self.assertEqual(report["summary"]["status"], "OK", report)

    PROBE_DAYS = [date(2026, 3, 12) + timedelta(days=7 * week) for week in range(5)]

    def chart_temperatures(self):
        """Box chart temperatures on Thursdays, well inside the Tuesday boundaries."""
        for zone, value in ((self.a, "10.00"), (self.b, "20.00"), (self.c, "0.00")):
            for day in self.PROBE_DAYS:
                DailyTemperature.objects.get_or_create(
                    thermal_zone=zone,
                    date=day,
                    defaults={
                        "average_temperature_c": value,
                        "min_temperature_c": value,
                        "max_temperature_c": value,
                    },
                )
        response = self.client.get(
            reverse("api_box_temperatures", args=[self.box.pk]),
            {"start": "2026-03-12", "end": "2026-04-09"},
            **self.headers(),
        )
        self.assertEqual(response.status_code, 200, response.content)
        rows = {row["date"]: row["zone_id"] for row in response.json()["results"]}
        return {day.isoformat(): rows.get(day.isoformat()) for day in self.PROBE_DAYS}

    def assert_readers(self, stop=None):
        """Details, the chart and data health agree with the stored history."""
        self.box.refresh_from_db()
        events = self.history()
        movements = list(self.box.movements.order_by("moved_at"))
        recorded = sorted(
            (e for e in events if e["provenance"] == "box_movement"),
            key=lambda e: e["occurred_at"],
        )
        self.assertEqual(
            [e["recorded_movement_id"] for e in recorded], [m.pk for m in movements]
        )
        for event, movement in zip(recorded, movements):
            self.assertTrue(event["evidence"]["recorded_via_polypbase"], event)
            origin = event["from_thermal_zone"]
            self.assertEqual(
                origin["id"] if origin else None, movement.from_thermal_zone_id
            )
            self.assertEqual(
                event["to_thermal_zone"]["id"], movement.to_thermal_zone_id
            )
        ends = {
            e["evidence"]["location_id"]: e
            for e in events
            if e["provenance"] == "box_location"
            and e["evidence"]["boundary"] == "end"
            and e["evidence"]["stored_boundary"]
        }
        for period in self.box.locations.exclude(ends_at=None):
            evidence = ends[period.pk]["evidence"]
            self.assertTrue(evidence["period_pairing_reliable"], evidence)
        if stop is not None:
            self.assertEqual(
                [
                    period_id
                    for period_id, event in ends.items()
                    if event["evidence"]["paired_lifecycle_event_id"]
                    == f"lifecycle:{stop.pk}"
                ],
                [self.box.locations.get(ends_at=noon_of(stop)).pk],
            )
        # The chart's lifecycle markers come from the same projection as Details.
        chart = box_chart_lifecycle_events(boxes=[self.box]).get(self.box.pk, [])
        self.assertEqual(
            [(e["id"], e["occurred_at"]) for e in chart if e["kind"] == "deactivation"],
            [
                (e["id"], e["occurred_at"])
                for e in events
                if e["kind"] == "deactivation"
            ],
        )
        expected = {}
        for day in self.PROBE_DAYS:
            at = noon(day)
            covering = [
                p
                for p in self.box.locations.all()
                if p.starts_at <= at and (p.ends_at is None or at < p.ends_at)
            ]
            expected[day.isoformat()] = (
                covering[0].thermal_zone_id if covering else None
            )
        self.assertEqual(self.chart_temperatures(), expected)
        self.assert_healthy()

    def periods(self):
        return [
            (p.thermal_zone_id, p.starts_at, p.ends_at)
            for p in self.box.locations.order_by("starts_at")
        ]

    # Middle, last and pair removals.

    def test_middle_movement_keeps_origin_and_relinks_the_next_departure(self):
        wrong = self.move(self.b, W1)
        following = self.move(self.c, W2)
        self.box.refresh_from_db()
        revision = self.box.movement_history_revision
        preview, result = self.remove(wrong, reason="Entered on the wrong box")

        self.assertEqual(
            [row["id"] for row in preview["removed_movements"]], [wrong.pk]
        )
        self.assertFalse(preview["removed_together"])
        self.assertEqual(preview["next_movement"]["id"], following.pk)
        self.assertEqual(preview["next_movement"]["effect"], "origin_changed")
        self.assertEqual(
            preview["next_movement"]["from_location"],
            {
                "before": {"id": self.b.pk, "name": "Zone B"},
                "after": {"id": self.a.pk, "name": "Zone A"},
            },
        )
        self.assertFalse(preview["current_location"]["changed"])
        self.assertEqual(
            [row["effect"] for row in preview["periods"]], ["changed", "removed"]
        )
        self.assertEqual(result["movement_ids"], [wrong.pk])
        self.assertFalse(result["current_location_changed"])

        following.refresh_from_db()
        self.assertFalse(BoxMovement.objects.filter(pk=wrong.pk).exists())
        self.assertEqual(following.from_thermal_zone_id, self.a.pk)
        self.assertEqual(following.origin_location_id, self.origin.pk)
        self.assertEqual(following.revision, 1)
        self.assertEqual(following.moved_at, noon(W2))
        self.assertEqual(following.user_id, self.admin.pk)
        self.assertEqual(
            self.periods(),
            [
                (self.a.pk, self.origin.starts_at, noon(W2)),
                (self.c.pk, noon(W2), None),
            ],
        )
        self.assertEqual(self.box.thermal_zone_id, self.c.pk)
        self.assertGreater(self.box.movement_history_revision, revision)
        audit = AuditLog.objects.get(metadata__event="box_movement_removed")
        self.assertEqual(audit.user_id, self.admin.pk)
        self.assertEqual(audit.metadata["reason"], "Entered on the wrong box")
        self.assertEqual(audit.journal_projection.action_code, "box_movement_removed")
        self.assertEqual(
            audit.metadata["next_departure_change"]["after"]["revision"], 1
        )
        events = self.movement_events()
        self.assertEqual(
            [event["recorded_movement_id"] for event in events], [following.pk]
        )
        self.assertEqual(events[0]["from_thermal_zone"]["id"], self.a.pk)
        self.assertTrue(events[0]["evidence"]["recorded_via_polypbase"])
        self.assert_healthy()

    def test_last_movement_returns_the_current_location_to_the_previous_one(self):
        wrong = self.move(self.b, W1)
        preview, result = self.remove(wrong)
        self.assertEqual(
            preview["current_location"],
            {
                "before": {"id": self.b.pk, "name": "Zone B"},
                "after": {"id": self.a.pk, "name": "Zone A"},
                "changed": True,
            },
        )
        self.assertIsNone(preview["next_movement"])
        self.assertTrue(result["current_location_changed"])
        self.assertEqual(self.box.thermal_zone_id, self.a.pk)
        self.assertEqual(self.periods(), [(self.a.pk, self.origin.starts_at, None)])
        self.assertEqual(
            AuditLog.objects.get(metadata__event="box_movement_removed").metadata[
                "reason"
            ],
            "",
        )
        self.assertEqual(self.movement_events(), [])
        self.assert_healthy()

    def test_removing_the_last_movement_then_the_one_before_it(self):
        wrong = self.move(self.b, W1)
        last = self.move(self.c, W3)
        self.remove(last)
        self.assertEqual(self.box.thermal_zone_id, self.b.pk)
        self.remove(wrong)
        self.assertEqual(self.box.thermal_zone_id, self.a.pk)
        self.assertEqual(self.periods(), [(self.a.pk, self.origin.starts_at, None)])
        self.assertEqual(self.movement_events(), [])
        self.assert_healthy()

    def test_last_movement_to_an_inactive_previous_location_is_refused(self):
        wrong = self.move(self.b, W1)
        ThermalZone.objects.filter(pk=self.a.pk).update(is_active=False)
        body = self.refused(wrong, "movement_destination_inactive")
        self.assertEqual(body["location"], {"id": self.a.pk, "name": "Zone A"})

    def test_a_return_to_the_same_location_is_removed_with_its_pair(self):
        wrong = self.move(self.b, W1)
        back = self.move(self.a, W2)
        following = self.move(self.c, W3)
        preview, result = self.remove(wrong)
        self.assertTrue(preview["removed_together"])
        self.assertEqual(
            [(row["id"], row["role"]) for row in preview["removed_movements"]],
            [(wrong.pk, "selected"), (back.pk, "return_to_same_location")],
        )
        self.assertEqual(preview["next_movement"]["id"], following.pk)
        self.assertEqual(preview["next_movement"]["effect"], "relinked")
        self.assertEqual(result["movement_ids"], [wrong.pk, back.pk])
        receipts = AuditLog.objects.filter(
            metadata__event="box_movement_removed"
        ).order_by("pk")
        self.assertEqual(
            [row.metadata["movement_id"] for row in receipts], [wrong.pk, back.pk]
        )
        self.assertEqual(
            [row.metadata["next_departure_change"] is not None for row in receipts[1:]],
            [True],
        )
        self.assertNotIn("next_departure_change", receipts[0].metadata)
        following.refresh_from_db()
        self.assertEqual(following.origin_location_id, self.origin.pk)
        self.assertEqual(following.from_thermal_zone_id, self.a.pk)
        self.assertEqual(
            self.periods(),
            [
                (self.a.pk, self.origin.starts_at, noon(W3)),
                (self.c.pk, noon(W3), None),
            ],
        )
        events = self.movement_events()
        self.assertEqual(
            [event["recorded_movement_id"] for event in events], [following.pk]
        )
        self.assertTrue(events[0]["evidence"]["recorded_via_polypbase"])
        self.assert_healthy()

    def test_selecting_the_return_also_removes_the_movement_before_it(self):
        self.move(self.b, W1)
        back = self.move(self.a, W2)
        # Removing B -> A keeps B until the next boundary: nothing returns to B.
        preview, _ = self.remove(back)
        self.assertFalse(preview["removed_together"])
        self.assertEqual(self.box.thermal_zone_id, self.b.pk)

    def test_the_last_pair_is_removed_without_changing_the_current_location(self):
        wrong = self.move(self.b, W1)
        self.move(self.a, W2)
        preview, result = self.remove(wrong)
        self.assertTrue(preview["removed_together"])
        self.assertFalse(preview["current_location"]["changed"])
        self.assertEqual(len(result["movement_ids"]), 2)
        self.assertEqual(self.periods(), [(self.a.pk, self.origin.starts_at, None)])
        self.assertEqual(self.box.thermal_zone_id, self.a.pk)
        self.assert_healthy()

    # Lifecycle boundaries.

    def test_a_move_before_the_final_deactivation_hands_over_its_end(self):
        wrong = self.move(self.b, W1)
        self.deactivate(W2)
        stop = AuditLog.objects.get(metadata__transition="active->inactive")
        preview, _ = self.remove(wrong)
        self.assertEqual(
            preview["deactivation_kept"],
            {
                "audit_id": stop.pk,
                "transition": "active->inactive",
                "date": "2026-03-17",
            },
        )
        self.assertEqual(self.box.status, Box.Status.INACTIVE)
        self.assertIsNone(self.box.thermal_zone_id)
        self.assertEqual(self.periods(), [(self.a.pk, self.origin.starts_at, noon(W2))])
        events = self.history()
        stops = [event for event in events if event["kind"] == "deactivation"]
        self.assertEqual(len(stops), 1)
        self.assertEqual(stops[0]["evidence"]["audit_id"], stop.pk)
        # The kept period's end is paired with the deactivation, as before.
        self.assert_readers(stop)
        # The handed-over end is still proof for a later past insertion.
        self.box.refresh_from_db()
        insert_box_movement(
            box_id=self.box.pk,
            organization_ids=[self.org.pk],
            user=self.admin,
            data={
                "date": date(2026, 3, 12).isoformat(),
                "to_thermal_zone_id": self.c.pk,
                "expected_revision": self.box.movement_history_revision,
            },
        )
        self.assert_readers(stop)

    def test_a_removed_pair_before_the_final_deactivation_hands_over_its_end(self):
        wrong = self.move(self.b, W1)
        self.move(self.a, W2)
        self.deactivate(W3)
        stop = AuditLog.objects.get(metadata__transition="active->inactive")
        self.assert_readers(stop)
        preview, result = self.remove(wrong)
        self.assertTrue(preview["removed_together"])
        self.assertEqual(preview["deactivation_kept"]["audit_id"], stop.pk)
        self.assertEqual(len(result["movement_ids"]), 2)
        self.assertEqual(self.periods(), [(self.a.pk, self.origin.starts_at, noon(W3))])
        self.assert_readers(stop)

    # Removals in series on the same box.

    def test_a_removal_after_a_removed_pair(self):
        wrong = self.move(self.b, W1)
        self.move(self.a, W2)
        middle = self.move(self.c, W3)
        last = self.move(self.b, W4)
        self.remove(wrong)
        self.assert_readers()
        self.remove(middle)
        last.refresh_from_db()
        self.assertEqual(last.from_thermal_zone_id, self.a.pk)
        self.assertEqual(last.revision, 1)
        self.assertEqual(
            self.periods(),
            [(self.a.pk, self.origin.starts_at, noon(W4)), (self.b.pk, noon(W4), None)],
        )
        self.assertEqual(
            AuditLog.objects.filter(metadata__event="box_movement_removed").count(), 3
        )
        self.assert_readers()

    def test_removals_after_a_past_insertion(self):
        following = self.move(self.c, W3)
        self.insert_past(W1, self.b)
        inserted = self.box.movements.get(moved_at=noon(W1))
        self.assert_readers()
        self.remove(following)
        self.assertEqual(self.box.thermal_zone_id, self.b.pk)
        self.assert_readers()
        self.remove(inserted)
        self.assertEqual(self.box.thermal_zone_id, self.a.pk)
        self.assertEqual(self.periods(), [(self.a.pk, self.origin.starts_at, None)])
        self.assert_readers()

    def test_removals_after_an_inactive_status_repair(self):
        first = self.move(self.b, W1)
        second = self.move(self.c, W2)
        self.deactivate(W3)
        stop = AuditLog.objects.get(metadata__transition="active->inactive")
        scope = {
            "organization_id": self.org.pk,
            "box_id": self.box.pk,
            "actor_id": self.admin.pk,
            "stop_audit_id": stop.pk,
            "operation": "cancel_deactivation",
        }
        plan = plan_inactive_status_repair(**scope)
        apply_inactive_status_repair(**scope, expected_fingerprint=plan["fingerprint"])
        self.assert_readers()
        self.remove(second)
        self.assertEqual(self.box.thermal_zone_id, self.b.pk)
        self.assert_readers()
        self.remove(first)
        self.assertEqual(self.box.thermal_zone_id, self.a.pk)
        self.assertEqual(self.periods(), [(self.a.pk, self.origin.starts_at, None)])
        self.assert_readers()

    def test_a_move_before_a_deactivation_later_reactivated_is_refused(self):
        wrong = self.move(self.b, W1)
        self.deactivate(W2)
        self.reactivate(self.c, W3)
        stop = AuditLog.objects.get(metadata__transition="active->inactive")
        body = self.refused(wrong, "movement_lifecycle_barrier")
        self.assertEqual(
            body["blocking_event"],
            {
                "audit_id": stop.pk,
                "transition": "active->inactive",
                "date": "2026-03-17",
            },
        )

    def test_a_move_after_a_reactivation_returns_to_the_reactivation_location(self):
        self.deactivate(W1)
        reactivation = self.reactivate(self.b, W2)
        wrong = self.move(self.c, W3)
        self.remove(wrong)
        self.assertEqual(self.box.thermal_zone_id, self.b.pk)
        self.assertEqual(self.periods()[-1], (self.b.pk, reactivation.moved_at, None))
        self.assert_healthy()

    def test_lifecycle_and_initial_movements_are_never_removed(self):
        self.deactivate(W1)
        reactivation = self.reactivate(self.b, W2)
        body = self.refused(reactivation, "movement_removal_kind")
        self.assertEqual(
            body["blocking_movement"],
            {"id": reactivation.pk, "kind": "reactivation", "date": "2026-03-17"},
        )
        for kind in ("initial_location", "qualification"):
            BoxMovement._base_manager.filter(pk=reactivation.pk).update(kind=kind)
            self.assertEqual(
                self.refused(reactivation, "movement_removal_kind")[
                    "blocking_movement"
                ]["kind"],
                kind,
            )

    def test_a_donation_return_is_never_removed(self):
        from .services import return_transferred_box_to_active

        Box.objects.filter(pk=self.box.pk).update(
            status=Box.Status.TRANSFERRED, thermal_zone=None
        )
        self.origin.ends_at = noon(W1)
        self.origin.save(update_fields=["ends_at"])
        self.box.refresh_from_db()
        return_transferred_box_to_active(
            box=self.box, thermal_zone=self.b, user=self.admin, returned_at=noon(W2)
        )
        returned = self.box.movements.get()
        self.assertEqual(
            self.refused(returned, "movement_removal_kind")["blocking_movement"]["id"],
            returned.pk,
        )

    def test_a_return_of_unproven_origin_is_removed_with_its_pair(self):
        wrong = self.move(self.b, W1)
        back = self.move(self.a, W2)
        BoxMovement._base_manager.filter(pk=back.pk).update(
            kind="unclassified", iso_week_start=None
        )
        self.remove(wrong)
        self.assertFalse(BoxMovement.objects.filter(pk=back.pk).exists())
        self.assert_healthy()

    def test_the_pair_is_refused_when_its_return_cannot_be_removed(self):
        wrong = self.move(self.b, W1)
        back = self.move(self.a, W2)
        BoxMovement._base_manager.filter(pk=back.pk).update(
            kind="qualification", iso_week_start=None
        )
        body = self.refused(wrong, "movement_removal_pair_kind")
        self.assertEqual(body["blocking_movement"]["id"], back.pk)

    # Earlier corrections, insertions and repairs.

    def test_an_inserted_movement_can_be_removed_and_its_next_departure_replays(self):
        following = self.move(self.c, W3)
        self.insert_past(W1, self.b)
        inserted = self.box.movements.get(moved_at=noon(W1))
        self.remove(inserted)
        following.refresh_from_db()
        self.assertEqual(following.from_thermal_zone_id, self.a.pk)
        self.assertEqual(following.revision, 2)
        events = self.movement_events()
        self.assertEqual(
            [event["recorded_movement_id"] for event in events], [following.pk]
        )
        self.assertTrue(events[0]["evidence"]["recorded_via_polypbase"])
        self.assert_healthy()

    def test_a_movement_after_an_insertion_can_be_removed(self):
        following = self.move(self.c, W3)
        self.insert_past(W1, self.b)
        self.remove(following)
        self.assertEqual(self.box.thermal_zone_id, self.b.pk)
        self.assertEqual(
            [event["to_thermal_zone"]["id"] for event in self.movement_events()],
            [self.b.pk],
        )
        self.assert_healthy()

    def test_a_date_corrected_movement_can_be_removed(self):
        wrong = self.move(self.b, W1)
        following = self.move(self.c, W3)
        correct_box_movement(
            box_id=self.box.pk,
            movement_id=wrong.pk,
            organization_ids=[self.org.pk],
            user=self.admin,
            data={"date": W2.isoformat(), "expected_revision": 0},
        )
        self.remove(wrong)
        following.refresh_from_db()
        self.assertEqual(following.from_thermal_zone_id, self.a.pk)
        self.assertEqual(
            self.periods()[0], (self.a.pk, self.origin.starts_at, noon(W3))
        )
        self.assert_healthy()

    def test_a_corrected_next_departure_replays_after_its_relink(self):
        wrong = self.move(self.b, W1)
        following = self.move(self.c, W3)
        correct_box_movement(
            box_id=self.box.pk,
            movement_id=following.pk,
            organization_ids=[self.org.pk],
            user=self.admin,
            data={"notes": "Corrected note", "expected_revision": 0},
        )
        self.remove(wrong)
        events = self.movement_events()
        self.assertTrue(events[0]["evidence"]["recorded_via_polypbase"])
        self.assert_healthy()

    def test_a_movement_in_a_repaired_period_can_be_removed(self):
        wrong = self.move(self.b, W1)
        self.deactivate(W2)
        stop = AuditLog.objects.get(metadata__transition="active->inactive")
        scope = {
            "organization_id": self.org.pk,
            "box_id": self.box.pk,
            "actor_id": self.admin.pk,
            "stop_audit_id": stop.pk,
            "operation": "cancel_deactivation",
        }
        plan = plan_inactive_status_repair(**scope)
        apply_inactive_status_repair(**scope, expected_fingerprint=plan["fingerprint"])
        self.box.refresh_from_db()
        self.assertEqual(self.box.status, Box.Status.ACTIVE)
        self.remove(wrong)
        self.assertEqual(self.box.thermal_zone_id, self.a.pk)
        self.assertEqual(self.periods(), [(self.a.pk, self.origin.starts_at, None)])
        self.assertEqual(
            [
                event["kind"]
                for event in self.history()
                if event["kind"] == "deactivation"
            ],
            [],
        )
        self.assert_healthy()

    def test_reconstructed_evidence_on_a_merged_period_is_refused(self):
        wrong = self.move(self.b, W1)
        historical = HistoricalBoxMovement.objects.create(
            box=self.box,
            iso_year=2026,
            iso_week=11,
            from_thermal_zone=self.a,
            to_thermal_zone=self.b,
            origin_location=self.origin,
            destination_location=wrong.destination_location,
            candidate_key="c" * 64,
            plan_fingerprint="d" * 64,
            accepted_by=self.admin,
        )
        body = self.refused(wrong, "movement_historical_evidence")
        self.assertEqual(
            body["blocking_historical_movement"],
            {
                "id": historical.pk,
                "iso_year": 2026,
                "iso_week": 11,
                "week_start": "2026-03-09",
            },
        )

    # Movements of unproven origin.

    def unlinked(self, kind=BoxMovement.Kind.UNCLASSIFIED):
        self.origin.ends_at = noon(W1)
        self.origin.save(update_fields=["ends_at"])
        BoxLocation.objects.create(
            box=self.box, thermal_zone=self.b, starts_at=noon(W1)
        )
        Box.objects.filter(pk=self.box.pk).update(thermal_zone=self.b)
        return BoxMovement.objects.create(
            box=self.box,
            from_thermal_zone=self.a,
            to_thermal_zone=self.b,
            moved_at=noon(W1),
            kind=kind,
        )

    def test_unproven_origin_with_exact_period_proof_is_removed(self):
        movement = self.unlinked()
        self.remove(movement)
        self.assertEqual(self.box.thermal_zone_id, self.a.pk)
        self.assertEqual(self.periods(), [(self.a.pk, self.origin.starts_at, None)])

    def test_unproven_origin_without_period_proof_is_refused(self):
        movement = self.unlinked()
        # A second period starting at the same instant makes the boundary ambiguous.
        BoxLocation.objects.create(
            box=self.box, thermal_zone=self.b, starts_at=noon(W1), ends_at=noon(W2)
        )
        body = self.refused(movement, "movement_period_unproven")
        self.assertEqual(
            body["blocking_movement"],
            {"id": movement.pk, "kind": "unclassified", "date": "2026-03-10"},
        )

    def test_an_ordinary_movement_with_a_mismatched_link_is_refused(self):
        wrong = self.move(self.b, W1)
        BoxLocation.objects.filter(pk=wrong.destination_location_id).update(
            starts_at=noon(W1).replace(hour=13)
        )
        self.refused(wrong, "movement_period_unproven")

    # Roles, isolation, stale plans and replay.

    def test_only_admins_of_the_active_institution_may_preview_or_apply(self):
        wrong = self.move(self.b, W1)
        fingerprint = self.preview(wrong).json()["fingerprint"]
        for user in (self.technician, self.viewer):
            self.client.force_login(user)
            before = self.snapshot()
            for response in (self.preview(wrong), self.apply(wrong, fingerprint)):
                self.assertEqual(response.status_code, 403, response.content)
                self.assertEqual(response.json()["code"], "movement_removal_forbidden")
            self.assertEqual(self.snapshot(), before)
        self.client.force_login(self.foreign_admin)
        self.assertEqual(self.preview(wrong, org=self.other).status_code, 404)
        self.assertEqual(
            self.apply(wrong, fingerprint, org=self.other).status_code, 404
        )
        self.assertEqual(self.preview(wrong).status_code, 403)
        self.client.force_login(self.admin)
        # The institution context is explicit, as on the other repair routes.
        no_context = self.client.get(
            reverse("api_box_movement_removal_preview", args=[self.box.pk, wrong.pk])
        )
        self.assertEqual(no_context.status_code, 403)

    def test_a_box_of_another_institution_or_another_box_movement_is_not_found(self):
        foreign_box = Box.objects.create(
            organization=self.other,
            global_code="ARM-QA-9.001",
            box_number="001",
            strain=self.strain,
            thermal_zone=self.foreign_zone,
        )
        other_box = self.make_box("ARM-QA-1.002", self.org)
        other_move = self.move(self.b, W1, box=other_box)
        self.assertEqual(self.preview(other_move, box=foreign_box).status_code, 404)
        self.assertEqual(self.preview(other_move).status_code, 404)
        self.assertEqual(self.apply(other_move, "0" * 64).status_code, 404)
        self.assertTrue(BoxMovement.objects.filter(pk=other_move.pk).exists())

    def test_a_shared_box_code_in_another_institution_is_never_touched(self):
        # Box codes are unique per institution only (#236): the twin has the same
        # strain code, box code and movement history in another institution.
        twin_strain = Strain.objects.create(
            organization=self.other,
            species=self.strain.species,
            code=self.strain.code,
            number=1,
        )
        twin_a, twin_b, twin_c = [
            ThermalZone.objects.create(organization=self.other, name=name)
            for name in ("Twin A", "Twin B", "Twin C")
        ]
        twin = Box.objects.create(
            organization=self.other,
            global_code=self.box.global_code,
            box_number=self.box.box_number,
            strain=twin_strain,
            thermal_zone=twin_a,
            entered_on=ENTERED,
            global_identity=new_box_global_identity(
                BoxGlobalIdentity.AllocationReason.AUTOMATIC_CREATION
            ),
        )
        BoxLocation.objects.create(
            box=twin, thermal_zone=twin_a, starts_at=noon(ENTERED)
        )
        twin_moves = [
            move_box_to_thermal_zone(
                box=twin,
                thermal_zone=zone,
                moved_at=noon(day),
                user=self.foreign_admin,
                notes=f"Synthetic move on {day.isoformat()}",
            )
            for zone, day in ((twin_b, W1), (twin_c, W2))
        ]
        twin_audit_ids = set(
            AuditLog.objects.filter(organization=self.other).values_list(
                "pk", flat=True
            )
        )

        def twin_state():
            self.client.force_login(self.foreign_admin)
            response = self.client.get(
                reverse("api_box_history", args=[twin.pk]), **self.headers(self.other)
            )
            self.client.force_login(self.admin)
            self.assertEqual(response.status_code, 200)
            return {
                "box": list(Box.objects.filter(pk=twin.pk).values()),
                "periods": list(twin.locations.order_by("pk").values()),
                "movements": list(twin.movements.order_by("pk").values()),
                "audits": list(
                    AuditLog.objects.filter(organization=self.other)
                    .order_by("pk")
                    .values()
                ),
                "history": response.json()["events"],
            }

        before = twin_state()
        self.assertEqual(
            self.preview(twin_moves[0], box=twin).status_code, 404, "foreign box"
        )
        wrong = self.move(self.b, W1)
        following = self.move(self.c, W2)
        preview, result = self.remove(wrong, reason="Entered on the wrong box")

        self.assertEqual(
            [row["id"] for row in preview["removed_movements"]], [wrong.pk]
        )
        self.assertEqual(preview["next_movement"]["id"], following.pk)
        self.assertEqual(result["movement_ids"], [wrong.pk])
        removal = AuditLog.objects.get(metadata__event="box_movement_removed")
        self.assertEqual(removal.organization_id, self.org.pk)
        self.assertEqual(removal.metadata["box_id"], self.box.pk)
        self.assertFalse(
            twin_audit_ids & set(removal.metadata.get("kept_reference_audit_ids", []))
        )
        self.assertEqual(twin_state(), before)
        self.assertEqual(
            [event["recorded_movement_id"] for event in self.movement_events()],
            [following.pk],
        )
        self.assert_healthy()
        report = run_data_health(organization_id=self.other.pk)
        self.assertEqual(report["summary"]["status"], "OK", report)

    def test_a_foreign_location_in_the_history_is_refused_without_naming_it(self):
        wrong = self.move(self.b, W1)
        BoxLocation.objects.filter(pk=self.origin.pk).update(
            thermal_zone=self.foreign_zone
        )
        BoxMovement.objects.filter(pk=wrong.pk).update(
            from_thermal_zone=self.foreign_zone
        )
        response = self.preview(wrong)
        self.assertEqual(response.status_code, 409)
        self.assertEqual(response.json()["code"], "movement_removal_location_hidden")
        self.assertNotIn(b"Private elsewhere", response.content)
        self.assertNotIn(
            str(self.foreign_zone.pk).encode(), response.content.split(b'"code"')[0]
        )

    def test_a_transferred_box_is_refused(self):
        wrong = self.move(self.b, W1)
        fingerprint = self.preview(wrong).json()["fingerprint"]
        Box.objects.filter(pk=self.box.pk).update(
            status=Box.Status.TRANSFERRED, thermal_zone=None
        )
        for response in (self.preview(wrong), self.apply(wrong, fingerprint)):
            self.assertEqual(response.status_code, 409)
            self.assertEqual(response.json()["code"], "box_transferred")
        self.assertTrue(BoxMovement.objects.filter(pk=wrong.pk).exists())

    def test_a_changed_history_makes_the_plan_stale(self):
        wrong = self.move(self.b, W1)
        fingerprint = self.preview(wrong).json()["fingerprint"]
        self.move(self.c, W2)
        before = self.snapshot()
        response = self.apply(wrong, fingerprint)
        self.assertEqual(response.status_code, 409)
        self.assertEqual(response.json()["code"], "movement_removal_stale")
        self.assertEqual(self.snapshot(), before)

    def test_a_malformed_request_is_invalid_and_writes_nothing(self):
        wrong = self.move(self.b, W1)
        fingerprint = self.preview(wrong).json()["fingerprint"]
        before = self.snapshot()
        for fingerprint_value, reason in (
            ("short", ""),
            (None, ""),
            (fingerprint, "x" * 241),
            (fingerprint, 12),
        ):
            response = self.apply(wrong, fingerprint_value, reason=reason)
            self.assertEqual(response.status_code, 400, response.content)
            self.assertEqual(response.json()["code"], "movement_removal_invalid")
        self.assertEqual(self.snapshot(), before)

    def test_a_replay_by_the_same_admin_never_removes_twice(self):
        wrong = self.move(self.b, W1)
        following = self.move(self.c, W2)
        fingerprint = self.preview(wrong).json()["fingerprint"]
        first = self.apply(wrong, fingerprint)
        self.assertEqual(first.status_code, 200)
        after = self.snapshot()
        again = self.apply(wrong, fingerprint)
        self.assertEqual(again.status_code, 200)
        self.assertTrue(again.json()["replayed"])
        self.assertEqual(again.json()["audit_ids"], first.json()["audit_ids"])
        self.assertEqual(self.snapshot(), after)
        following.refresh_from_db()
        self.assertEqual(following.revision, 1)
        self.client.force_login(self.second_admin)
        other = self.apply(wrong, fingerprint)
        self.assertEqual(other.status_code, 409)
        self.assertEqual(other.json()["code"], "movement_removal_stale")
        self.assertEqual(self.snapshot(), after)

    def test_preview_and_apply_are_no_store(self):
        wrong = self.move(self.b, W1)
        response = self.preview(wrong)
        self.assertEqual(response["Cache-Control"], "no-store")


@override_settings(SECURE_SSL_REDIRECT=False)
class AdminMovementRemovalReaderTests(RemovalFixture, TestCase):
    """Every reader follows the corrected locations; the journal keeps the removal."""

    def setUp(self):
        super().setUp()
        self.client.force_login(self.admin)
        self.wrong = self.move(self.b, W1)
        self.following = self.move(self.c, W3)
        for zone, value in ((self.a, "10.00"), (self.b, "20.00"), (self.c, "0.00")):
            for day in (date(2026, 3, 12), date(2026, 3, 26)):
                DailyTemperature.objects.create(
                    thermal_zone=zone,
                    date=day,
                    average_temperature_c=value,
                    min_temperature_c=value,
                    max_temperature_c=value,
                )

    def get(self, name, *args, **params):
        response = self.client.get(
            reverse(name, args=args),
            params,
            HTTP_X_ORGANIZATION_ID=str(self.org.pk),
        )
        self.assertEqual(response.status_code, 200, response.content)
        return response.json()

    def readers(self):
        temperatures = {
            row["date"]: (row["zone_id"], row["average_temperature_c"])
            for row in self.get(
                "api_box_temperatures",
                self.box.pk,
                start="2026-03-12",
                end="2026-03-26",
            )["results"]
        }
        details = sorted(
            (event["recorded_movement_id"], event["from_thermal_zone"]["id"])
            for event in self.get("api_box_history", self.box.pk)["events"]
            if event["provenance"] == "box_movement"
        )

        def zone_boxes(zone):
            payload = self.get("api_thermal_zone_history", zone.pk)
            return sorted(
                str(value)
                for value in payload.get("results", payload.get("events", []))
            )

        return {
            "temperatures": temperatures,
            "details": details,
            "zone_b": zone_boxes(self.b),
            "health": run_data_health(organization_id=self.org.pk)["summary"]["status"],
        }

    def test_readers_before_and_after_a_middle_removal(self):
        before = self.readers()
        self.assertEqual(before["temperatures"]["2026-03-12"], (self.b.pk, 20.0))
        self.assertEqual(
            before["details"],
            [(self.wrong.pk, self.a.pk), (self.following.pk, self.b.pk)],
        )
        self.assertNotEqual(before["zone_b"], [])
        self.assertEqual(before["health"], "OK")
        preview = self.client.get(
            reverse(
                "api_box_movement_removal_preview", args=[self.box.pk, self.wrong.pk]
            ),
            HTTP_X_ORGANIZATION_ID=str(self.org.pk),
        ).json()
        self.client.post(
            reverse(
                "api_box_movement_removal_apply", args=[self.box.pk, self.wrong.pk]
            ),
            {"expected_fingerprint": preview["fingerprint"], "reason": "Wrong box"},
            content_type="application/json",
            HTTP_X_ORGANIZATION_ID=str(self.org.pk),
        )
        after = self.readers()
        # The temperature curve follows the corrected location; 0.00 stays a reading.
        self.assertEqual(after["temperatures"]["2026-03-12"], (self.a.pk, 10.0))
        self.assertEqual(after["temperatures"]["2026-03-26"], (self.c.pk, 0.0))
        self.assertEqual(after["details"], [(self.following.pk, self.a.pk)])
        self.assertEqual(after["zone_b"], [])
        self.assertEqual(after["health"], "OK")

        journal = self.get("api_box_modifications", self.box.pk)
        codes = [row["action_code"] for row in journal["results"]]
        self.assertIn("box_movement_removed", codes)
        removal = next(
            row
            for row in journal["results"]
            if row["action_code"] == "box_movement_removed"
        )
        self.assertEqual(removal["movement_removed"]["reason"], "Wrong box")
        self.assertEqual(removal["movement_removed"]["origin"], "Zone A")
        self.assertEqual(removal["movement_removed"]["destination"], "Zone B")

    def test_planning_follows_the_current_location_after_a_last_removal(self):
        self.box.refresh_from_db()
        last = self.following
        preview = self.client.get(
            reverse("api_box_movement_removal_preview", args=[self.box.pk, last.pk]),
            HTTP_X_ORGANIZATION_ID=str(self.org.pk),
        ).json()
        self.client.post(
            reverse("api_box_movement_removal_apply", args=[self.box.pk, last.pk]),
            {"expected_fingerprint": preview["fingerprint"]},
            content_type="application/json",
            HTTP_X_ORGANIZATION_ID=str(self.org.pk),
        )
        rows = {
            row["id"]: row for row in self.get("api_overview_active_boxes")["results"]
        }
        self.assertEqual(rows[self.box.pk]["thermal_zone"]["id"], self.b.pk)


@skipUnless(
    connection.vendor == "postgresql",
    "Requires PostgreSQL row locks",
)
class AdminMovementRemovalPostgresTests(
    RemovalFixture, DisposablePostgresFlushMixin, TransactionTestCase
):
    """A removal serializes with every movement writer under the box lock."""

    def setUp(self):
        super().setUp()
        self.wrong = self.move(self.b, W1)
        self.following = self.move(self.c, W3)

    def race(self, *calls):
        barrier = Barrier(len(calls), timeout=10)

        def attempt(call):
            close_old_connections()
            try:
                barrier.wait()
                return call()
            except BoxMovementConflict as error:
                return error.error_code
            except ValidationError:
                return "move_refused"
            finally:
                connections.close_all()

        with ThreadPoolExecutor(max_workers=len(calls)) as executor:
            return list(executor.map(attempt, calls, timeout=30))

    def removal(self, movement, actor=None):
        actor = actor or self.admin
        fingerprint = plan_admin_movement_removal(
            organization_id=self.org.pk,
            box_id=self.box.pk,
            movement_id=movement.pk,
            actor=actor,
        )["fingerprint"]

        def call():
            apply_admin_movement_removal(
                organization_id=self.org.pk,
                box_id=self.box.pk,
                movement_id=movement.pk,
                actor=actor,
                expected_fingerprint=fingerprint,
            )
            return "removed"

        return call

    def assert_consistent(self):
        self.box.refresh_from_db()
        periods = list(self.box.locations.order_by("starts_at", "pk"))
        for before, after in zip(periods, periods[1:]):
            self.assertEqual(before.ends_at, after.starts_at)
        open_periods = [period for period in periods if period.ends_at is None]
        self.assertEqual(len(open_periods), 1)
        self.assertEqual(self.box.thermal_zone_id, open_periods[0].thermal_zone_id)
        for movement in self.box.movements.all():
            self.assertEqual(movement.origin_location.ends_at, movement.moved_at)
            self.assertEqual(movement.destination_location.starts_at, movement.moved_at)
        report = run_data_health(organization_id=self.org.pk)
        self.assertEqual(report["summary"]["status"], "OK", report)

    def receipts(self):
        return AuditLog.objects.filter(metadata__event="box_movement_removed").count()

    def test_two_admins_removing_the_same_movement_remove_it_once(self):
        results = self.race(
            self.removal(self.wrong), self.removal(self.wrong, self.second_admin)
        )
        self.assertCountEqual(results, ["removed", "movement_removal_stale"])
        self.assertEqual(self.receipts(), 1)
        self.following.refresh_from_db()
        self.assertEqual(self.following.revision, 1)
        self.assert_consistent()

    def test_two_overlapping_removals_apply_only_one(self):
        results = self.race(self.removal(self.wrong), self.removal(self.following))
        self.assertCountEqual(results, ["removed", "movement_removal_stale"])
        self.assertEqual(self.receipts(), 1)
        self.assertEqual(self.box.movements.count(), 1)
        self.assert_consistent()

    def test_a_removal_racing_a_new_move(self):
        def move():
            self.move(self.a, W4)
            return "moved"

        results = self.race(self.removal(self.wrong), move)
        self.assertIn(
            sorted(results),
            (sorted(["removed", "moved"]), sorted(["movement_removal_stale", "moved"])),
        )
        self.assert_consistent()

    def test_a_removal_racing_a_correction_of_the_next_departure(self):
        def correct():
            correct_box_movement(
                box_id=self.box.pk,
                movement_id=self.following.pk,
                organization_ids=[self.org.pk],
                user=self.admin,
                data={"notes": "Raced note", "expected_revision": 0},
            )
            return "corrected"

        results = self.race(self.removal(self.wrong), correct)
        self.assertIn(
            sorted(results),
            (
                sorted(["removed", "box_movement_changed"]),
                sorted(["movement_removal_stale", "corrected"]),
            ),
        )
        self.assert_consistent()

    def test_a_removal_racing_a_past_insertion(self):
        revision = Box.objects.get(pk=self.box.pk).movement_history_revision

        def insert():
            insert_box_movement(
                box_id=self.box.pk,
                organization_ids=[self.org.pk],
                user=self.admin,
                data={
                    "date": date(2026, 3, 19).isoformat(),
                    "to_thermal_zone_id": self.a.pk,
                    "expected_revision": revision,
                },
            )
            return "inserted"

        results = self.race(self.removal(self.wrong), insert)
        self.assertIn(
            sorted(results),
            (
                sorted(["removed", "box_movement_history_changed"]),
                sorted(["movement_removal_stale", "inserted"]),
            ),
        )
        self.assert_consistent()
