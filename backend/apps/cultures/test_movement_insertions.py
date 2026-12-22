from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone as utc
from threading import Barrier
from unittest import skipUnless
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.db import (
    IntegrityError,
    close_old_connections,
    connection,
    connections,
    transaction,
)
from django.test import TestCase, TransactionTestCase, override_settings
from django.urls import reverse

from apps.accounts.models import OrganizationMembership
from apps.audit.models import AuditLog
from apps.measurements.models import DailyTemperature
from apps.organizations.models import Organization
from apps.taxonomy.models import Species, Strain
from config.disposable_postgres import DisposablePostgresFlushMixin
from config.migration_test_utils import MigrationExecutor

from .data_health import run_data_health
from .models import (
    MOVEMENT_WEEK_TIME_ZONE,
    Box,
    BoxLocation,
    BoxMovement,
    HistoricalBoxMovement,
)
from .models import BoxGlobalIdentity, ThermalZone, new_box_global_identity
from .movement_corrections import BoxMovementConflict, correct_box_movement
from .movement_insertions import insert_box_movement
from .services import deactivate_box, move_box_to_thermal_zone, reactivate_box

PARIS = MOVEMENT_WEEK_TIME_ZONE
DAY = date(2026, 3, 29)


def instant(day, hour=12):
    return datetime.combine(day, datetime.min.time().replace(hour=hour), tzinfo=PARIS)


class MovementFixture:
    def setUp(self):
        super().setUp()
        self.org = Organization.objects.create(name="Movement insertion QA")
        self.actor = get_user_model().objects.create_user(
            username="past-move-admin", email="past-move-admin@example.org"
        )
        self.membership = OrganizationMembership.objects.create(
            organization=self.org,
            user=self.actor,
            role=OrganizationMembership.Role.ADMIN,
        )
        species = Species.objects.create(
            scientific_name="Aurelia insertion", genus_species_code="AIN"
        )
        self.strain = Strain.objects.create(
            organization=self.org, species=species, code="AIN-QA-1", number=1
        )
        self.a, self.b, self.c = [
            ThermalZone.objects.create(organization=self.org, name=name)
            for name in ("A", "B", "C")
        ]
        self.box = Box.objects.create(
            organization=self.org,
            global_code="AIN-QA-1.001",
            box_number="001",
            strain=self.strain,
            thermal_zone=self.a,
            entered_on=date(2026, 3, 1),
            global_identity=new_box_global_identity(
                BoxGlobalIdentity.AllocationReason.AUTOMATIC_CREATION
            ),
        )
        self.origin = BoxLocation.objects.create(
            box=self.box, thermal_zone=self.a, starts_at=instant(self.box.entered_on)
        )

    def payload(self, day=DAY, **changes):
        self.box.refresh_from_db()
        return {
            "date": day.isoformat(),
            "to_thermal_zone_id": self.b.pk,
            "expected_revision": self.box.movement_history_revision,
            **changes,
        }

    def following_move(self, day=date(2026, 4, 7), destination=None, at=None):
        return move_box_to_thermal_zone(
            box=self.box,
            thermal_zone=destination or self.c,
            moved_at=at or instant(day),
            user=self.actor,
            notes="Next observation",
        )

    def deactivate(self, day=date(2026, 4, 15)):
        at = instant(day)
        with patch("django.utils.timezone.now", return_value=at):
            deactivate_box(box=self.box, user=self.actor, reason="Synthetic stop")
        return at


@override_settings(SECURE_SSL_REDIRECT=False)
class MovementInsertionTests(MovementFixture, TestCase):
    def setUp(self):
        super().setUp()
        self.client.force_login(self.actor)
        self.headers = {"HTTP_X_ORGANIZATION_ID": str(self.org.pk)}

    def post(self, day=DAY, **changes):
        return self.client.post(
            reverse("api_box_movement_insert", args=[self.box.pk]),
            self.payload(day, **changes),
            content_type="application/json",
            **self.headers,
        )

    def assert_conflict(self, code, day=DAY, **changes):
        before = self.payload()["expected_revision"]
        response = self.post(day, **changes)
        self.assertEqual(response.status_code, 409, response.content)
        self.assertEqual(response.json()["code"], code)
        self.assertEqual(self.payload()["expected_revision"], before)
        self.assertFalse(
            AuditLog.objects.filter(metadata__event="box_movement_inserted").exists()
        )
        return response.json()

    def successful_insert(self, *, changed):
        revision = self.payload()["expected_revision"]
        result = self.post(notes="Historical note")
        self.assertEqual(result.status_code, 200, result.content)
        self.assertEqual(result.json()["current_location_changed"], changed)
        self.assertGreater(result.json()["movement_history_revision"], revision)
        movement = self.box.movements.get(moved_at=instant(DAY))
        self.origin.refresh_from_db()
        self.assertEqual(self.origin.ends_at, instant(DAY))
        self.assertEqual(movement.origin_location_id, self.origin.pk)
        self.assertEqual(movement.destination_location.starts_at, instant(DAY))
        self.assertEqual(movement.destination_location.notes, "Historical note")
        self.assertEqual(movement.moved_at.utcoffset(), timedelta(0))
        self.assertEqual(movement.moved_at.hour, 10)  # Paris noon after the DST switch.
        self.assertEqual(movement.iso_week_start, date(2026, 3, 23))
        self.assertEqual(movement.user_id, self.actor.pk)
        self.assertEqual(movement.kind, BoxMovement.Kind.ORDINARY)
        audit = AuditLog.objects.get(metadata__event="box_movement_inserted")
        self.assertEqual(audit.journal_projection.action_code, "box_movement_inserted")
        self.assertEqual(audit.metadata["movement_id"], movement.pk)
        report = run_data_health(organization_id=self.org.pk)
        self.assertEqual(report["summary"]["status"], "OK", report)
        return movement, audit

    def test_inserts_in_middle_and_preserves_next_date_destination_author_and_pointer(
        self,
    ):
        following = self.following_move()
        before = (
            following.moved_at,
            following.to_thermal_zone_id,
            following.user_id,
            following.destination_location_id,
        )
        original_audit = AuditLog.objects.get(metadata__movement_id=following.pk)
        movement, audit = self.successful_insert(changed=False)
        following.refresh_from_db()
        self.box.refresh_from_db()
        self.assertEqual(self.box.thermal_zone_id, self.c.pk)
        self.assertEqual(following.from_thermal_zone_id, self.b.pk)
        self.assertEqual(following.origin_location_id, movement.destination_location_id)
        self.assertEqual(following.revision, 1)
        self.assertEqual(
            before,
            (
                following.moved_at,
                following.to_thermal_zone_id,
                following.user_id,
                following.destination_location_id,
            ),
        )
        self.assertEqual(
            AuditLog.objects.get(pk=original_audit.pk).metadata, original_audit.metadata
        )
        self.assertEqual(movement.destination_location.ends_at, following.moved_at)
        self.assertEqual(
            audit.metadata["next_departure_change"],
            {
                "movement_id": following.pk,
                "before": {
                    "from_thermal_zone_id": self.a.pk,
                    "origin_location_id": self.origin.pk,
                    "destination_location_id": following.destination_location_id,
                    "revision": 0,
                },
                "proven_periods_before": {
                    "origin_location_id": self.origin.pk,
                    "destination_location_id": following.destination_location_id,
                },
                "after": {
                    "from_thermal_zone_id": self.b.pk,
                    "origin_location_id": movement.destination_location_id,
                    "destination_location_id": following.destination_location_id,
                    "revision": 1,
                },
            },
        )
        self.assert_readers(movement, following)

    def following_recording_evidence(self, movement):
        history = self.client.get(
            reverse("api_box_history", args=[self.box.pk]), **self.headers
        ).json()
        row = next(
            event
            for event in history["events"]
            if event.get("recorded_movement_id") == movement.pk
        )
        return row["evidence"]["recorded_via_polypbase"]

    def correct_following_notes(self, movement):
        return correct_box_movement(
            box_id=self.box.pk,
            movement_id=movement.pk,
            organization_ids=[self.org.pk],
            user=self.actor,
            data={"expected_revision": movement.revision, "notes": "Corrected note"},
        )

    def test_two_insertions_keep_following_movement_evidence(self):
        following = self.following_move(day=date(2026, 4, 30))
        for day, zone in ((date(2026, 3, 16), self.b), (date(2026, 3, 23), self.a)):
            response = self.post(day, to_thermal_zone_id=zone.pk)
            self.assertEqual(response.status_code, 200, response.content)
        following.refresh_from_db()
        self.assertEqual(following.revision, 2)
        self.assertTrue(self.following_recording_evidence(following))

    def test_correction_then_insertion_keeps_following_movement_evidence(self):
        following = self.following_move(day=date(2026, 4, 30))
        corrected = self.correct_following_notes(following)
        following.refresh_from_db()
        self.assertEqual(corrected.revision, 1)
        response = self.post(date(2026, 3, 16), to_thermal_zone_id=self.b.pk)
        self.assertEqual(response.status_code, 200, response.content)
        following.refresh_from_db()
        self.assertEqual(following.revision, 2)
        self.assertTrue(self.following_recording_evidence(following))

    def test_insertion_then_correction_keeps_following_movement_evidence(self):
        following = self.following_move(day=date(2026, 4, 30))
        response = self.post(date(2026, 3, 16), to_thermal_zone_id=self.b.pk)
        self.assertEqual(response.status_code, 200, response.content)
        following.refresh_from_db()
        corrected = self.correct_following_notes(following)
        following.refresh_from_db()
        self.assertEqual(corrected.revision, 2)
        self.assertTrue(self.following_recording_evidence(following))

    def test_unproved_revision_step_remains_unrecorded(self):
        following = self.following_move(day=date(2026, 4, 30))
        self.post(date(2026, 3, 16), to_thermal_zone_id=self.b.pk)
        following.refresh_from_db()
        BoxMovement.objects.filter(pk=following.pk).update(
            revision=following.revision + 1
        )
        following.refresh_from_db()
        self.assertFalse(self.following_recording_evidence(following))

    def test_inserts_into_current_open_period_and_changes_current_location(self):
        moved = self.following_move(day=date(2026, 3, 10), destination=self.c)
        self.origin = moved.destination_location
        movement, audit = self.successful_insert(changed=True)
        self.box.refresh_from_db()
        self.assertEqual(self.box.thermal_zone_id, self.b.pk)
        self.assertIsNone(movement.destination_location.ends_at)
        self.assertEqual(
            audit.metadata["current_thermal_zone_change"]["after"]["id"], self.b.pk
        )

    def test_inserts_before_proven_deactivation_and_preserves_inactive_state(self):
        stopped_at = self.deactivate()
        original = AuditLog.objects.get(metadata__transition="active->inactive")
        movement, audit = self.successful_insert(changed=False)
        self.box.refresh_from_db()
        self.assertEqual(self.box.status, Box.Status.INACTIVE)
        self.assertIsNone(self.box.thermal_zone_id)
        self.assertEqual(movement.destination_location.ends_at, stopped_at)
        self.assertEqual(audit.metadata["deactivation_audit_id"], original.pk)
        self.assertEqual(
            AuditLog.objects.get(pk=original.pk).metadata, original.metadata
        )
        history = self.client.get(
            reverse("api_box_history", args=[self.box.pk]), **self.headers
        ).json()
        end = next(
            row
            for row in history["events"]
            if row["id"] == f"location:{movement.destination_location_id}:end"
        )
        self.assertTrue(end["evidence"]["lifecycle_pairing_reliable"])
        second = self.post(date(2026, 4, 8), to_thermal_zone_id=self.c.pk)
        self.assertEqual(second.status_code, 200, second.content)
        self.assertEqual(
            self.box.movements.get(to_thermal_zone=self.c).destination_location.ends_at,
            stopped_at,
        )

    def assert_readers(self, movement, following):
        history_result = self.client.get(
            reverse("api_box_history", args=[self.box.pk]), **self.headers
        )
        self.assertEqual(history_result.status_code, 200)
        details = {
            row["recorded_movement_id"]: row
            for row in history_result.json()["events"]
            if row["provenance"] == "box_movement"
        }
        self.assertEqual(details[movement.pk]["to_thermal_zone"]["id"], self.b.pk)
        self.assertEqual(details[following.pk]["from_thermal_zone"]["id"], self.b.pk)
        self.assertTrue(details[movement.pk]["evidence"]["recorded_via_polypbase"])
        self.assertTrue(details[following.pk]["evidence"]["recorded_via_polypbase"])
        from .effective_history_sources import load_box_source_history

        source = load_box_source_history(
            organization_id=self.org.pk, box_id=self.box.pk
        )
        source_movements = {
            ref.source_id: event
            for event in source.events
            for ref in event.sources
            if ref.source == "box_movement"
        }
        self.assertTrue(source_movements[movement.pk].details["recorded_via_polypbase"])
        self.assertTrue(
            source_movements[following.pk].details["recorded_via_polypbase"]
        )
        for row in details.values():
            self.assertTrue(row["evidence"]["period_pairing_reliable"])
        preview = self.client.get(
            reverse("api_export_box_trend", args=[self.box.pk]),
            {"date_from": "2026-03-20", "date_to": "2026-04-15"},
            **self.headers,
        )
        self.assertEqual(preview.status_code, 200, preview.content)
        chart = {row["id"]: row for row in preview.json()["movements"]}
        self.assertEqual(chart[movement.pk]["to_thermal_zone"]["id"], self.b.pk)
        self.assertEqual(chart[following.pk]["from_thermal_zone"]["id"], self.b.pk)
        for zone, day, value in (
            (self.a, date(2026, 3, 28), 12),
            (self.b, date(2026, 3, 30), 0),
            (self.c, date(2026, 4, 8), 18),
        ):
            DailyTemperature.objects.create(
                thermal_zone=zone, date=day, average_temperature_c=value
            )
        response = self.client.get(
            reverse("api_box_temperatures", args=[self.box.pk]),
            {
                "start": "2026-03-28",
                "end": "2026-04-08",
            },
            **self.headers,
        )
        self.assertEqual(response.status_code, 200, response.content)
        self.assertEqual(
            [
                (row["zone_id"], row["average_temperature_c"])
                for row in response.json()["results"]
            ],
            [
                (self.a.pk, 12.0),
                (self.b.pk, 0.0),
                (self.c.pk, 18.0),
            ],
        )

    def test_ordinary_week_taken_at_sunday_2359_in_paris_but_monday_is_free(self):
        at = datetime(2026, 3, 29, 21, 59, tzinfo=utc.utc)
        movement = self.following_move(at=at)
        conflict = self.assert_conflict("box_movement_week_conflict")
        self.assertEqual(conflict["conflicting_movement_id"], movement.pk)
        self.assertEqual(conflict["iso_week_start"], "2026-03-23")
        self.assertEqual(self.post(date(2026, 3, 30)).status_code, 200)

    def test_unclassified_at_paris_monday_midnight_blocks_monday_not_sunday(self):
        at = datetime(2026, 3, 29, 22, tzinfo=utc.utc)
        movement = self.following_move(at=at)
        movement.kind = BoxMovement.Kind.UNCLASSIFIED
        movement.save(update_fields=["kind"])
        self.assertIsNone(movement.iso_week_start)
        conflict = self.assert_conflict("box_movement_week_conflict", date(2026, 3, 30))
        self.assertEqual(conflict["conflicting_movement_id"], movement.pk)
        self.assertEqual(conflict["iso_week_start"], "2026-03-30")
        self.assertEqual(self.post().status_code, 200)

    def test_inactive_before_creation_future_and_unproven_end(self):
        self.deactivate()
        self.assert_conflict("movement_box_inactive", date(2026, 4, 17))
        self.assert_conflict("movement_before_creation", date(2026, 2, 28))
        self.assert_conflict("movement_date_in_future", date(9998, 1, 1))
        Box.objects.filter(pk=self.box.pk).update(entered_on=None)
        self.assert_conflict("movement_before_creation", date(2026, 2, 28))
        self.origin.refresh_from_db()
        self.origin.ends_at -= timedelta(hours=1)
        self.origin.save(update_fields=["ends_at"])
        self.assert_conflict("movement_period_unproven")

    def test_lifecycle_barrier_cannot_be_crossed(self):
        self.deactivate()
        with patch(
            "django.utils.timezone.now", return_value=instant(date(2026, 5, 15))
        ):
            reactivate_box(box=self.box, thermal_zone=self.c, user=self.actor)
        self.assert_conflict("movement_lifecycle_barrier")

    def test_legacy_unlinked_movement_gets_exact_links_and_audit(self):
        following = self.following_move()
        original_audit = AuditLog.objects.get(metadata__movement_id=following.pk)
        original_destination = following.destination_location_id
        following.origin_location = None
        following.destination_location = None
        following.kind = BoxMovement.Kind.UNCLASSIFIED
        following.save(
            update_fields=["origin_location", "destination_location", "kind"]
        )

        movement, audit = self.successful_insert(changed=False)
        following.refresh_from_db()
        self.box.refresh_from_db()
        self.assertEqual(self.box.thermal_zone_id, self.c.pk)
        self.assertEqual(following.kind, BoxMovement.Kind.UNCLASSIFIED)
        self.assertEqual(following.moved_at, instant(date(2026, 4, 7)))
        self.assertEqual(following.to_thermal_zone_id, self.c.pk)
        self.assertEqual(following.from_thermal_zone_id, self.b.pk)
        self.assertEqual(following.origin_location_id, movement.destination_location_id)
        self.assertEqual(following.destination_location_id, original_destination)
        self.assertEqual(
            AuditLog.objects.get(pk=original_audit.pk).metadata, original_audit.metadata
        )
        change = audit.metadata["next_departure_change"]
        self.assertIsNone(change["before"]["origin_location_id"])
        self.assertIsNone(change["before"]["destination_location_id"])
        self.assertEqual(
            change["proven_periods_before"],
            {
                "origin_location_id": self.origin.pk,
                "destination_location_id": original_destination,
            },
        )
        self.assertEqual(
            change["after"]["origin_location_id"], movement.destination_location_id
        )
        self.assertEqual(
            change["after"]["destination_location_id"], original_destination
        )

    def test_legacy_movement_accepts_one_missing_link(self):
        following = self.following_move()
        following.origin_location = None
        following.save(update_fields=["origin_location"])
        self.successful_insert(changed=False)

    def test_ambiguous_legacy_destination_is_refused(self):
        following = self.following_move()
        following.destination_location = None
        following.save(update_fields=["destination_location"])
        BoxLocation.objects.create(
            box=self.box, thermal_zone=self.c, starts_at=following.moved_at
        )
        self.assert_conflict("movement_period_unproven")

    def test_inconsistent_stored_link_cannot_fall_back_to_an_exact_period(self):
        following = self.following_move()
        following.destination_location = BoxLocation.objects.create(
            box=self.box,
            thermal_zone=self.c,
            starts_at=following.moved_at + timedelta(hours=1),
        )
        following.save(update_fields=["destination_location"])
        self.assert_conflict("movement_period_unproven")

    def test_exact_legacy_destination_requires_a_valid_period_end(self):
        following = self.following_move()
        period = following.destination_location
        following.destination_location = None
        following.save(update_fields=["destination_location"])
        for end_unknown, end in ((True, None), (False, period.starts_at)):
            with self.subTest(end_unknown=end_unknown):
                period.end_date_unknown = end_unknown
                period.ends_at = end
                period.save(update_fields=["end_date_unknown", "ends_at"])
                self.assert_conflict("movement_period_unproven")

    def test_import_evidence_refused(self):
        following = self.following_move()
        HistoricalBoxMovement.objects.create(
            box=self.box,
            iso_year=2026,
            iso_week=14,
            from_thermal_zone=self.a,
            to_thermal_zone=self.c,
            origin_location=self.origin,
            destination_location=following.destination_location,
            candidate_key="a" * 64,
            plan_fingerprint="b" * 64,
        )
        self.assert_conflict("movement_historical_evidence")

    def test_same_destination_as_next_returns_date_only_metadata(self):
        following = self.following_move(destination=self.b)
        body = self.assert_conflict("movement_same_destination_as_next")
        self.assertEqual(
            body["next_movement"],
            {
                "id": following.pk,
                "date": "2026-04-07",
                "destination": {"id": self.b.pk, "name": "B"},
            },
        )
        self.assert_conflict("movement_same_zone", to_thermal_zone_id=self.a.pk)

    def test_scope_and_non_admin(self):
        other = Organization.objects.create(name="Other institution")
        foreign_zone = ThermalZone.objects.create(
            organization=other, name="Foreign zone"
        )
        self.assertEqual(self.post(to_thermal_zone_id=foreign_zone.pk).status_code, 404)
        foreign_box = Box.objects.create(
            organization=other,
            strain=self.strain,
            global_code="AIN-QA-1.002",
            box_number="002",
        )
        self.assertEqual(
            self.client.post(
                reverse("api_box_movement_insert", args=[foreign_box.pk]),
                self.payload(),
                content_type="application/json",
                **self.headers,
            ).status_code,
            404,
        )
        self.membership.role = OrganizationMembership.Role.LAB_TECHNICIAN
        self.membership.save(update_fields=["role"])
        result = self.post()
        self.assertEqual(result.status_code, 403)
        self.assertEqual(result.json()["code"], "movement_insertion_forbidden")

    def test_malformed_date_and_unknown_source(self):
        self.assertEqual(self.post(date="2026-03-29T12:00:00+02:00").status_code, 400)
        self.assertEqual(self.post(source="not accepted").status_code, 400)

    def test_stale_revision_after_current_move_and_correction(self):
        first = self.payload()["expected_revision"]
        movement = self.following_move()
        after_move = self.payload()["expected_revision"]
        self.assertGreater(after_move, first)
        self.assert_conflict("box_movement_history_changed", expected_revision=first)
        correct_box_movement(
            box_id=self.box.pk,
            movement_id=movement.pk,
            organization_ids=[self.org.pk],
            user=self.actor,
            data={"expected_revision": 0, "notes": "Corrected note"},
        )
        self.assertGreater(self.payload()["expected_revision"], after_move)
        self.assert_conflict(
            "box_movement_history_changed", expected_revision=after_move
        )

    def test_projection_failure_rolls_back_movement_pointer_period_and_revision(self):
        before = self.payload()["expected_revision"]
        with patch(
            "apps.audit.journal_projection.ensure_journal_projections", return_value=0
        ):
            with self.assertRaisesMessage(RuntimeError, "could not be projected"):
                self.post()
        self.box.refresh_from_db()
        self.origin.refresh_from_db()
        self.assertEqual(self.box.thermal_zone_id, self.a.pk)
        self.assertEqual(self.box.movement_history_revision, before)
        self.assertIsNone(self.origin.ends_at)
        self.assertEqual(self.box.locations.count(), 1)
        self.assertFalse(self.box.movements.exists())
        self.assertFalse(
            AuditLog.objects.filter(metadata__event="box_movement_inserted").exists()
        )


@skipUnless(
    connection.vendor == "postgresql",
    "Requires PostgreSQL row locks and storage metadata",
)
class MovementInsertionPostgresTests(
    MovementFixture, DisposablePostgresFlushMixin, TransactionTestCase
):
    def test_two_insertions_with_one_revision_only_commit_once(self):
        barrier = Barrier(2, timeout=10)
        data = self.payload()

        def attempt(destination_id):
            close_old_connections()
            try:

                def request_body():
                    barrier.wait()
                    return {**data, "to_thermal_zone_id": destination_id}

                insert_box_movement(
                    box_id=self.box.pk,
                    organization_ids=[self.org.pk],
                    user=self.actor,
                    data=request_body,
                )
                return "inserted"
            except BoxMovementConflict as error:
                return error.error_code
            finally:
                connections.close_all()

        with ThreadPoolExecutor(max_workers=2) as executor:
            results = list(executor.map(attempt, (self.b.pk, self.c.pk), timeout=30))
        self.assertCountEqual(results, ["inserted", "box_movement_history_changed"])
        self.assertEqual(self.box.movements.count(), 1)
        self.assertEqual(self.box.locations.filter(ends_at__isnull=True).count(), 1)
        self.box.refresh_from_db()
        self.assertEqual(
            self.box.thermal_zone_id, self.box.movements.get().to_thermal_zone_id
        )
        week = self.box.movements.get().iso_week_start
        for key in (week, week + timedelta(days=7)):
            with self.assertRaises(IntegrityError), transaction.atomic():
                BoxMovement.objects.bulk_create(
                    [
                        BoxMovement(
                            box=self.box,
                            from_thermal_zone=self.a,
                            to_thermal_zone=self.c,
                            moved_at=instant(DAY),
                            iso_week_start=key,
                            kind=BoxMovement.Kind.ORDINARY,
                        )
                    ]
                )

    def test_add_column_forward_is_no_rewrite_and_reverse_preserves_history(self):
        latest = MigrationExecutor(connection).loader.graph.leaf_nodes()
        self.addCleanup(lambda: MigrationExecutor(connection).migrate(latest))
        before = ("cultures", "0034_ownership_episode_row_reuse")
        after = ("cultures", "0035_box_movement_history_revision")
        self.following_move()

        def storage():
            with connection.cursor() as cursor:
                cursor.execute(
                    "SELECT pg_relation_filenode('cultures_box'), xmin::text FROM cultures_box WHERE id = %s",
                    [self.box.pk],
                )
                return cursor.fetchone()

        storage_before = storage()
        MigrationExecutor(connection).migrate([before])
        MigrationExecutor(connection).migrate([after])
        self.assertEqual(storage(), storage_before)
        self.assertEqual(self.payload()["expected_revision"], 0)
        self.assertEqual(self.box.locations.count(), 2)
        self.assertEqual(self.box.movements.count(), 1)
        self.assertEqual(
            AuditLog.objects.filter(object_id=self.box.global_code).count(), 1
        )
