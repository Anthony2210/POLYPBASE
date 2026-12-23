"""Date-only correction of an ordinary movement to another ISO week."""

from concurrent.futures import ThreadPoolExecutor
from datetime import date, timedelta
from threading import Barrier
from unittest import skipUnless
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.db import close_old_connections, connection, connections
from django.test import TestCase, TransactionTestCase, override_settings
from django.urls import reverse
from django.utils import timezone

from apps.accounts.models import OrganizationMembership
from apps.audit.models import AuditLog
from apps.measurements.models import DailyTemperature
from apps.organizations.models import Organization
from config.disposable_postgres import DisposablePostgresFlushMixin

from .data_health import run_data_health
from .effective_history_sources import load_box_source_history
from .models import (
    MOVEMENT_WEEK_TIME_ZONE,
    Box,
    BoxLocation,
    BoxMovement,
    HistoricalBoxMovement,
)
from .movement_corrections import BoxMovementConflict, correct_box_movement
from .movement_insertions import insert_box_movement
from .test_movement_insertions import MovementFixture, instant

PARIS = MOVEMENT_WEEK_TIME_ZONE


@override_settings(SECURE_SSL_REDIRECT=False)
class MovementWeekCorrectionTests(MovementFixture, TestCase):
    def setUp(self):
        super().setUp()
        self.headers = {"HTTP_X_ORGANIZATION_ID": str(self.org.pk)}
        # A (from 2026-03-01) -> C on Tuesday 2026-04-07 -> B on Tuesday 2026-04-21.
        self.first = self.following_move(day=date(2026, 4, 7))
        self.second = self.following_move(day=date(2026, 4, 21), destination=self.b)

    # Helpers -----------------------------------------------------------------

    def member(self, name, role, organization=None):
        user = get_user_model().objects.create_user(
            username=name, email=f"{name}@example.org"
        )
        OrganizationMembership.objects.create(
            organization=organization or self.org, user=user, role=role
        )
        return user

    def patch(self, movement, user=None, headers=None, **data):
        movement.refresh_from_db()
        self.client.force_login(user or self.actor)
        payload = {"expected_revision": movement.revision, **data}
        if isinstance(payload.get("date"), date):
            payload["date"] = payload["date"].isoformat()
        return self.client.patch(
            reverse("api_box_movement_detail", args=[self.box.pk, movement.pk]),
            data=payload,
            content_type="application/json",
            **(self.headers if headers is None else headers),
        )

    def snapshot(self):
        return {
            "box": list(Box.objects.order_by("id").values()),
            "locations": list(BoxLocation.objects.order_by("id").values()),
            "movements": list(BoxMovement.objects.order_by("id").values()),
            "audits": list(AuditLog.objects.order_by("id").values()),
        }

    def assert_refused(self, movement, status, code, **data):
        before = self.snapshot()
        response = self.patch(movement, **data)
        self.assertEqual(
            (response.status_code, response.json().get("code")),
            (status, code),
            response.content,
        )
        self.assertEqual(self.snapshot(), before)
        return response.json()

    def assert_moved(self, movement, day):
        response = self.patch(movement, date=day)
        self.assertEqual(response.status_code, 200, response.content)
        movement.refresh_from_db()
        self.assertEqual(movement.moved_at, instant(day))
        self.assertEqual(movement.iso_week_start, day - timedelta(days=day.weekday()))
        self.assertEqual(movement.origin_location.ends_at, instant(day))
        self.assertEqual(movement.destination_location.starts_at, instant(day))
        self.assertEqual(movement.user_id, self.actor.pk)
        self.assertEqual(movement.kind, BoxMovement.Kind.ORDINARY)
        report = run_data_health(organization_id=self.org.pk)
        self.assertEqual(report["summary"]["status"], "OK", report)
        return response

    def assert_readers_keep_evidence(self, *movements):
        self.client.force_login(self.actor)
        history = self.client.get(
            reverse("api_box_history", args=[self.box.pk]), **self.headers
        )
        self.assertEqual(history.status_code, 200, history.content)
        rows = {
            row["recorded_movement_id"]: row
            for row in history.json()["events"]
            if row["provenance"] == "box_movement"
        }
        source = load_box_source_history(
            organization_id=self.org.pk, box_id=self.box.pk
        )
        source_movements = {
            ref.source_id: event
            for event in source.events
            for ref in event.sources
            if ref.source == "box_movement"
        }
        for movement in movements:
            movement.refresh_from_db()
            row = rows[movement.pk]
            self.assertTrue(row["evidence"]["recorded_via_polypbase"], movement.pk)
            self.assertTrue(row["evidence"]["period_pairing_reliable"], movement.pk)
            self.assertEqual(
                (row["iso_year"], row["iso_week"]),
                tuple(movement.iso_week_start.isocalendar())[:2],
            )
            self.assertTrue(
                source_movements[movement.pk].details["recorded_via_polypbase"],
                movement.pk,
            )

    # Success -----------------------------------------------------------------

    def test_earlier_week_moves_both_periods_and_keeps_the_neighbours(self):
        box_revision = self.payload()["expected_revision"]
        self.assert_moved(self.first, date(2026, 3, 25))
        self.first.refresh_from_db()
        self.assertEqual(self.first.revision, 1)
        self.assertEqual(self.first.iso_week_start, date(2026, 3, 23))
        self.assertGreater(self.payload()["expected_revision"], box_revision)
        self.second.refresh_from_db()
        self.assertEqual(
            (
                self.second.moved_at,
                self.second.revision,
                self.second.origin_location_id,
            ),
            (instant(date(2026, 4, 21)), 0, self.first.destination_location_id),
        )
        audit = AuditLog.objects.get(metadata__event="box_movement_correction")
        self.assertEqual(audit.metadata["changed_fields"], ["moved_at"])
        self.assertEqual(
            (
                audit.metadata["movement_before"]["iso_week_start"],
                audit.metadata["movement_after"]["iso_week_start"],
            ),
            ("2026-04-06", "2026-03-23"),
        )
        self.assertEqual(
            {change["role"] for change in audit.metadata["period_changes"]},
            {"origin", "destination"},
        )
        self.assert_readers_keep_evidence(self.first, self.second)

    def test_later_week_is_accepted_up_to_the_next_movement(self):
        self.assert_moved(self.first, date(2026, 4, 16))
        self.assertEqual(self.first.iso_week_start, date(2026, 4, 13))
        self.assert_readers_keep_evidence(self.first, self.second)

    def test_terminal_movement_can_move_to_a_later_week_but_not_the_future(self):
        today = timezone.localdate(timezone=PARIS)
        self.assert_moved(self.second, date(2026, 5, 5))
        self.assert_readers_keep_evidence(self.first, self.second)
        body = self.assert_refused(
            self.second,
            400,
            "movement_date_in_future",
            date=today + timedelta(days=7),
        )
        self.assertIn("date", body)

    def test_temperatures_follow_the_corrected_boundary(self):
        for zone, day, value in (
            (self.a, date(2026, 3, 24), 12),
            (self.a, date(2026, 3, 26), 99),
            (self.c, date(2026, 3, 26), 0),
        ):
            DailyTemperature.objects.create(
                thermal_zone=zone, date=day, average_temperature_c=value
            )
        self.assert_moved(self.first, date(2026, 3, 25))
        response = self.client.get(
            reverse("api_box_temperatures", args=[self.box.pk]),
            {"start": "2026-03-24", "end": "2026-03-26"},
            **self.headers,
        )
        self.assertEqual(response.status_code, 200, response.content)
        self.assertEqual(
            [
                (row["zone_id"], row["average_temperature_c"])
                for row in response.json()["results"]
                if row["date"] != "2026-03-25"
            ],
            [(self.a.pk, 12.0), (self.c.pk, 0.0)],
        )

    def test_correction_inside_the_week_is_unchanged_for_a_technician(self):
        technician = self.member(
            "week-tech", OrganizationMembership.Role.LAB_TECHNICIAN
        )
        moved_at = instant(date(2026, 4, 8), hour=9)
        response = self.patch(
            self.first, user=technician, moved_at=moved_at.isoformat()
        )
        self.assertEqual(response.status_code, 200, response.content)
        body = self.assert_refused(
            self.first,
            400,
            "movement_date_outside_week",
            moved_at=instant(date(2026, 3, 25)).isoformat(),
        )
        self.assertIn("moved_at", body)

    # Refusals ----------------------------------------------------------------

    def test_date_must_change_the_week_and_excludes_moved_at(self):
        self.assert_refused(
            self.first, 400, "movement_date_same_week", date=date(2026, 4, 9)
        )
        before = self.snapshot()
        response = self.patch(
            self.first,
            date=date(2026, 3, 25),
            moved_at=instant(date(2026, 4, 8)).isoformat(),
        )
        self.assertEqual(response.status_code, 400)
        self.assertIn("date", response.json())
        self.assertEqual(self.snapshot(), before)

    def test_occupied_week_names_the_blocking_movement_of_any_kind(self):
        body = self.assert_refused(
            self.first, 409, "box_movement_week_conflict", date=date(2026, 4, 22)
        )
        self.assertEqual(body["conflicting_movement_id"], self.second.pk)
        self.assertEqual(
            (body["iso_week_start"], body["iso_year"], body["iso_week"]),
            ("2026-04-20", 2026, 17),
        )
        unclassified = BoxMovement.objects.create(
            box=self.box,
            from_thermal_zone=self.a,
            to_thermal_zone=self.a,
            moved_at=instant(date(2026, 3, 18)),
            kind=BoxMovement.Kind.UNCLASSIFIED,
        )
        body = self.assert_refused(
            self.first, 409, "box_movement_week_conflict", date=date(2026, 3, 20)
        )
        self.assertEqual(body["conflicting_movement_id"], unclassified.pk)

    def test_never_reorders_past_a_neighbour(self):
        body = self.assert_refused(
            self.second, 409, "movement_chronology_conflict", date=date(2026, 3, 31)
        )
        self.assertEqual(
            body["blocking_movement"],
            {"id": self.first.pk, "kind": "ordinary", "date": "2026-04-07"},
        )
        body = self.assert_refused(
            self.first, 409, "movement_chronology_conflict", date=date(2026, 4, 28)
        )
        self.assertEqual(
            body["blocking_movement"],
            {"id": self.second.pk, "kind": "ordinary", "date": "2026-04-21"},
        )

    def test_not_before_the_box_creation(self):
        self.assert_refused(
            self.first, 409, "movement_before_creation", date=date(2026, 2, 24)
        )

    def lifecycle(self, transition, day):
        AuditLog.objects.create(
            organization=self.org,
            user=self.actor,
            action=AuditLog.Action.UPDATE,
            object_type="box",
            object_id=self.box.global_code,
            metadata={
                "box_id": self.box.pk,
                "transition": transition,
                "changed_at": instant(day).isoformat(),
            },
        )

    def test_inactive_date_is_refused(self):
        self.lifecycle("pending_review->active", date(2026, 3, 20))
        self.assert_refused(
            self.first, 409, "movement_box_inactive", date=date(2026, 3, 18)
        )

    def test_lifecycle_event_between_both_dates_is_a_barrier(self):
        self.lifecycle("active->inactive", date(2026, 3, 26))
        self.lifecycle("inactive->active", date(2026, 3, 27))
        self.assert_refused(
            self.first, 409, "movement_lifecycle_barrier", date=date(2026, 3, 25)
        )

    def test_reconstructed_evidence_is_refused(self):
        HistoricalBoxMovement.objects.create(
            box=self.box,
            iso_year=2026,
            iso_week=15,
            from_thermal_zone=self.a,
            to_thermal_zone=self.c,
            origin_location=self.first.origin_location,
            destination_location=self.first.destination_location,
            candidate_key="c" * 64,
            plan_fingerprint="d" * 64,
        )
        self.assert_refused(
            self.first, 409, "movement_historical_evidence", date=date(2026, 3, 25)
        )

    def test_legacy_movement_without_links_is_refused(self):
        BoxMovement.objects.filter(pk=self.first.pk).update(
            origin_location=None, destination_location=None
        )
        self.assert_refused(
            self.first, 409, "movement_period_link_missing", date=date(2026, 3, 25)
        )

    def test_only_ordinary_movements_change_week(self):
        for kind, code in (
            (BoxMovement.Kind.REACTIVATION, "movement_date_not_correctable"),
            (BoxMovement.Kind.UNCLASSIFIED, "movement_provenance_unresolved"),
        ):
            self.first.kind = kind
            self.first.save()
            self.assert_refused(self.first, 409, code, date=date(2026, 3, 25))

    def test_roles_and_institutions(self):
        technician = self.member(
            "week-tech", OrganizationMembership.Role.LAB_TECHNICIAN
        )
        viewer = self.member("week-viewer", OrganizationMembership.Role.VIEWER)
        other = Organization.objects.create(name="Week correction foreign laboratory")
        foreign_admin = self.member(
            "week-foreign", OrganizationMembership.Role.ADMIN, organization=other
        )
        before = self.snapshot()
        cases = (
            (technician, self.headers, 403, "movement_week_correction_forbidden"),
            (viewer, self.headers, 403, "movement_correction_forbidden"),
            (foreign_admin, {"HTTP_X_ORGANIZATION_ID": str(other.pk)}, 404, None),
        )
        for user, headers, status, code in cases:
            response = self.patch(
                self.first, user=user, headers=headers, date=date(2026, 3, 25)
            )
            self.assertEqual(response.status_code, status, (user, response.content))
            if code:
                self.assertEqual(response.json()["code"], code)
        self.assertEqual(self.snapshot(), before)
        self.membership.role = OrganizationMembership.Role.LAB_TECHNICIAN
        self.membership.save()
        self.assert_refused(
            self.first,
            403,
            "movement_week_correction_forbidden",
            date=date(2026, 3, 25),
        )

    def test_role_is_rechecked_under_the_box_lock(self):
        from . import movement_corrections

        original = movement_corrections._scoped_box

        def demote_then_lock(**kwargs):
            if kwargs.get("for_update"):
                OrganizationMembership.objects.filter(pk=self.membership.pk).update(
                    role=OrganizationMembership.Role.LAB_TECHNICIAN
                )
            return original(**kwargs)

        with patch.object(
            movement_corrections, "_scoped_box", side_effect=demote_then_lock
        ):
            self.assert_refused(
                self.first,
                403,
                "movement_week_correction_forbidden",
                date=date(2026, 3, 25),
            )

    def test_transferred_box_is_refused(self):
        self.deactivate(day=date(2026, 5, 4))
        Box.objects.filter(pk=self.box.pk).update(status=Box.Status.TRANSFERRED)
        self.assert_refused(self.first, 409, "box_transferred", date=date(2026, 3, 25))

    def test_audit_failure_rolls_back_every_write(self):
        before = self.snapshot()
        with (
            patch(
                "apps.cultures.movement_corrections.AuditLog.objects.create",
                side_effect=RuntimeError("synthetic audit failure"),
            ),
            self.assertRaises(RuntimeError),
        ):
            correct_box_movement(
                box_id=self.box.pk,
                movement_id=self.first.pk,
                organization_ids=[self.org.pk],
                user=self.actor,
                data={"expected_revision": 0, "date": "2026-03-25"},
            )
        self.assertEqual(self.snapshot(), before)

    # Interplay with past insertion --------------------------------------------

    def insert(self, day, zone):
        self.client.force_login(self.actor)
        response = self.client.post(
            reverse("api_box_movement_insert", args=[self.box.pk]),
            self.payload(day, to_thermal_zone_id=zone.pk),
            content_type="application/json",
            **self.headers,
        )
        self.assertEqual(response.status_code, 200, response.content)
        return self.box.movements.get(moved_at=instant(day))

    def test_correction_after_an_insertion_keeps_every_evidence(self):
        inserted = self.insert(date(2026, 3, 16), self.b)
        self.first.refresh_from_db()
        self.assertEqual(self.first.revision, 1)
        self.assert_moved(inserted, date(2026, 3, 25))
        self.assert_moved(self.first, date(2026, 4, 1))
        self.assert_readers_keep_evidence(inserted, self.first, self.second)

    def test_insertion_after_a_correction_keeps_every_evidence(self):
        self.assert_moved(self.first, date(2026, 3, 25))
        inserted = self.insert(date(2026, 3, 11), self.b)
        self.first.refresh_from_db()
        self.assertEqual(
            (self.first.revision, self.first.from_thermal_zone_id), (2, self.b.pk)
        )
        self.assert_readers_keep_evidence(inserted, self.first, self.second)

    def test_main_use_moves_the_next_movement_earlier_then_insertion_is_not_needed(
        self,
    ):
        self.client.force_login(self.actor)
        refused = self.client.post(
            reverse("api_box_movement_insert", args=[self.box.pk]),
            self.payload(date(2026, 3, 25), to_thermal_zone_id=self.c.pk),
            content_type="application/json",
            **self.headers,
        )
        self.assertEqual(refused.status_code, 409, refused.content)
        offer = refused.json()["next_movement"]
        self.assertEqual(offer["id"], self.first.pk)
        self.assert_moved(self.first, date(2026, 3, 25))
        self.assert_readers_keep_evidence(self.first, self.second)


@skipUnless(
    connection.vendor == "postgresql",
    "Requires PostgreSQL row locks",
)
class MovementWeekCorrectionPostgresTests(
    MovementFixture, DisposablePostgresFlushMixin, TransactionTestCase
):
    def setUp(self):
        super().setUp()
        self.first = self.following_move(day=date(2026, 4, 7))
        self.second = self.following_move(day=date(2026, 4, 21), destination=self.b)

    def race(self, *calls):
        barrier = Barrier(len(calls), timeout=10)

        def attempt(call):
            close_old_connections()
            try:
                return call(barrier)
            except BoxMovementConflict as error:
                return error.error_code
            finally:
                connections.close_all()

        with ThreadPoolExecutor(max_workers=len(calls)) as executor:
            return list(executor.map(attempt, calls, timeout=30))

    def correct(self, movement, day):
        def call(barrier):
            def body():
                barrier.wait()
                return {"expected_revision": 0, "date": day.isoformat()}

            correct_box_movement(
                box_id=self.box.pk,
                movement_id=movement.pk,
                organization_ids=[self.org.pk],
                user=self.actor,
                data=body,
            )
            return "corrected"

        return call

    def insert(self, day, zone):
        data = self.payload(day, to_thermal_zone_id=zone.pk)

        def call(barrier):
            def body():
                barrier.wait()
                return data

            insert_box_movement(
                box_id=self.box.pk,
                organization_ids=[self.org.pk],
                user=self.actor,
                data=body,
            )
            return "inserted"

        return call

    def assert_one_movement_in_week(self, week):
        in_week = [
            row
            for row in self.box.movements.all()
            if BoxMovement.week_start_for(row.moved_at) == week
        ]
        self.assertEqual(len(in_week), 1)
        report = run_data_health(organization_id=self.org.pk)
        self.assertEqual(report["summary"]["status"], "OK", report)

    def test_two_corrections_into_the_same_free_week_commit_once(self):
        # Both movements may reach week 2026-04-13 on their own: only one does.
        results = self.race(
            self.correct(self.first, date(2026, 4, 14)),
            self.correct(self.second, date(2026, 4, 16)),
        )
        self.assertCountEqual(results, ["corrected", "box_movement_week_conflict"])
        self.assert_one_movement_in_week(date(2026, 4, 13))
        self.assertEqual(
            AuditLog.objects.filter(metadata__event="box_movement_correction").count(),
            1,
        )

    def test_correction_racing_an_insertion_into_the_same_week(self):
        results = self.race(
            self.correct(self.first, date(2026, 3, 25)),
            self.insert(date(2026, 3, 26), self.b),
        )
        successes = [
            result for result in results if result in ("corrected", "inserted")
        ]
        self.assertEqual(len(successes), 1, results)
        # The loser is refused by its own stale token or by the occupied week:
        # an insertion first rewrites the corrected movement's departure.
        self.assertTrue(
            set(results) - set(successes)
            <= {
                "box_movement_week_conflict",
                "box_movement_history_changed",
                "box_movement_changed",
            },
            results,
        )
        self.assert_one_movement_in_week(date(2026, 3, 23))
