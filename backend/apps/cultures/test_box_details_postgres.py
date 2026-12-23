"""Box details edits serialize on the Box row lock (PostgreSQL only)."""

from concurrent.futures import ThreadPoolExecutor
from datetime import date, timedelta
from threading import Barrier, Lock, get_ident
from unittest import skipUnless
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.db import close_old_connections, connection, connections
from django.test import TransactionTestCase

from apps.accounts.models import OrganizationMembership
from apps.audit.models import AuditLog
from apps.measurements import services as measurement_services
from apps.measurements.models import BiologicalMeasurement
from apps.measurements.services import MeasurementWriteError
from apps.organizations.models import Organization
from apps.taxonomy.models import Species, Strain
from config.disposable_postgres import DisposablePostgresFlushMixin

from . import movement_insertions
from . import services as cultures_services
from .box_details import BoxDetailsConflict, BoxDetailsInvalid, update_box_details
from .models import Box, BoxMovement, ThermalZone
from .movement_corrections import BoxMovementWriteError
from .test_movement_insertions import DAY, MovementFixture

EVENT = "box_details_updated"


class RaceMixin:
    def race(self, *writers):
        """Run the writers once both have reached the shared registry lock."""
        barrier = Barrier(len(writers), timeout=10)
        original = cultures_services.lock_local_id_registry
        synced = set()
        guard = Lock()

        def synchronized_lock(*args, **kwargs):
            # Only each writer's first registry lock waits for the other one.
            with guard:
                first_call = get_ident() not in synced
                synced.add(get_ident())
            if first_call:
                barrier.wait()
            return original(*args, **kwargs)

        def run(writer):
            close_old_connections()
            try:
                return ("ok", writer())
            except (
                BoxDetailsConflict,
                BoxDetailsInvalid,
                MeasurementWriteError,
                BoxMovementWriteError,
            ) as exc:
                return ("refused", exc)
            finally:
                connections.close_all()

        with (
            patch.object(
                cultures_services, "lock_local_id_registry", synchronized_lock
            ),
            patch.object(
                measurement_services, "lock_local_id_registry", synchronized_lock
            ),
            patch.object(
                movement_insertions, "lock_local_id_registry", synchronized_lock
            ),
            ThreadPoolExecutor(max_workers=len(writers)) as pool,
        ):
            futures = [pool.submit(run, writer) for writer in writers]
            return [future.result(timeout=30) for future in futures]


@skipUnless(
    connection.vendor == "postgresql",
    "Box details write races require PostgreSQL row locks.",
)
class BoxDetailsConcurrencyTests(
    RaceMixin, DisposablePostgresFlushMixin, TransactionTestCase
):
    reset_sequences = True

    def setUp(self):
        users = get_user_model().objects
        self.org = Organization.objects.create(name="Details race laboratory")
        self.admin_one = users.create_user(
            username="details-race-one", email="details-one@example.org"
        )
        self.admin_two = users.create_user(
            username="details-race-two", email="details-two@example.org"
        )
        for user in (self.admin_one, self.admin_two):
            OrganizationMembership.objects.create(
                user=user,
                organization=self.org,
                role=OrganizationMembership.Role.ADMIN,
            )
        species = Species.objects.create(
            scientific_name="Aurelia details race", genus_species_code="DRC"
        )
        strain = Strain.objects.create(
            organization=self.org, species=species, code="DRC-QA-1"
        )
        zone = ThermalZone.objects.create(organization=self.org, name="Race zone")
        self.box = Box.objects.create(
            organization=self.org,
            strain=strain,
            thermal_zone=zone,
            global_code="DRC-QA-1.001",
            box_number="001",
            notes="Before",
            entered_on=date(2026, 3, 2),
        )

    def edit(self, user, changes, expected):
        box = Box.objects.get(pk=self.box.pk)
        return lambda: update_box_details(
            box=box,
            organization=self.org,
            user=user,
            changes=changes,
            expected=expected,
        )

    def test_two_admins_with_the_same_expected_value_have_one_winner(self):
        results = self.race(
            self.edit(self.admin_one, {"notes": "One"}, {"notes": "Before"}),
            self.edit(self.admin_two, {"notes": "Two"}, {"notes": "Before"}),
        )
        outcomes = sorted(kind for kind, _ in results)
        self.assertEqual(outcomes, ["ok", "refused"])
        loser = next(value for kind, value in results if kind == "refused")
        self.assertIsInstance(loser, BoxDetailsConflict)
        self.assertEqual(loser.status_code, 409)
        self.box.refresh_from_db()
        self.assertIn(self.box.notes, ("One", "Two"))
        self.assertEqual(loser.detail["current"]["notes"], self.box.notes)
        audit = AuditLog.objects.get(metadata__event=EVENT)
        self.assertEqual(
            audit.metadata["modifications"],
            {"note": {"avant": "Before", "apres": self.box.notes}},
        )

    def test_entry_date_edit_and_measurement_never_contradict_each_other(self):
        def record():
            return measurement_services.create_biological_measurement(
                box_id=self.box.pk,
                organization_ids=(self.org.pk,),
                user=self.admin_two,
                data={
                    "measured_on": "2026-03-05",
                    "polyp_count": 0,
                    "ephyrae_count": 0,
                },
            )

        results = self.race(
            self.edit(
                self.admin_one,
                {"entered_on": date(2026, 3, 10)},
                {"entered_on": date(2026, 3, 2)},
            ),
            record,
        )
        # Whichever commits first wins; the other sees it under the lock.
        self.assertEqual(sorted(kind for kind, _ in results), ["ok", "refused"])
        self.box.refresh_from_db()
        first = (
            BiologicalMeasurement.objects.filter(box=self.box)
            .order_by("measured_on")
            .values_list("measured_on", flat=True)
            .first()
        )
        if first is not None:
            self.assertLessEqual(self.box.entered_on, first)
            self.assertFalse(AuditLog.objects.filter(metadata__event=EVENT).exists())
        else:
            self.assertEqual(self.box.entered_on, date(2026, 3, 10))
            self.assertTrue(AuditLog.objects.filter(metadata__event=EVENT).exists())


@skipUnless(
    connection.vendor == "postgresql",
    "Box details write races require PostgreSQL row locks.",
)
class BoxDetailsMovementRaceTests(
    RaceMixin, MovementFixture, DisposablePostgresFlushMixin, TransactionTestCase
):
    reset_sequences = True

    def test_entry_date_edit_and_past_movement_never_contradict_each_other(self):
        box = Box.objects.get(pk=self.box.pk)
        data = self.payload()  # A past movement on DAY, after 1 March.
        later = DAY + timedelta(days=1)

        def edit():
            return update_box_details(
                box=box,
                organization=self.org,
                user=self.actor,
                changes={"entered_on": later},
                expected={"entered_on": self.box.entered_on},
            )

        def insert():
            return movement_insertions.insert_box_movement(
                box_id=self.box.pk,
                organization_ids=[self.org.pk],
                user=self.actor,
                data=data,
            )

        results = self.race(edit, insert)
        # Whichever commits first wins; the other sees it under the Box lock.
        self.assertEqual(sorted(kind for kind, _ in results), ["ok", "refused"])
        self.box.refresh_from_db()
        moved = BoxMovement.objects.filter(box=self.box).exists()
        edited = AuditLog.objects.filter(metadata__event=EVENT).exists()
        self.assertNotEqual(moved, edited)
        # The movement keeps the original entry date; the edit leaves no movement.
        self.assertEqual(self.box.entered_on, date(2026, 3, 1) if moved else later)
