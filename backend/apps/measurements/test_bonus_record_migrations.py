"""Migration 0020 frees the weekly slot from bonus initial counts, reversibly."""

from importlib import import_module
from unittest import skipUnless

from django.db import IntegrityError, connection, transaction
from django.db.migrations.exceptions import IrreversibleError
from django.test import TransactionTestCase

from config.disposable_postgres import DisposablePostgresFlushMixin
from config.migration_test_utils import MigrationExecutor, historical_targets

BEFORE = ("measurements", "0019_box_creation_initial_origin")
AFTER = ("measurements", "0020_bonus_record_week_slot")
MIGRATION = import_module("apps.measurements.migrations.0020_bonus_record_week_slot")


class BonusRecordMigrationTests(DisposablePostgresFlushMixin, TransactionTestCase):
    """Apply forward, reverse only once no week mixes a bonus and a regular record."""

    def migrate(self, target):
        executor = MigrationExecutor(connection)
        targets = historical_targets(executor.loader, {"measurements"}, [target])
        executor.migrate(targets)
        return MigrationExecutor(connection).loader.project_state(targets).apps

    def constraint_allows(self, apps, *, box, measured_on, week_start, origin):
        BiologicalMeasurement = apps.get_model("measurements", "BiologicalMeasurement")
        try:
            with transaction.atomic():
                BiologicalMeasurement.objects.create(
                    box=box,
                    measured_on=measured_on,
                    week_start=week_start,
                    polyp_count=1,
                    ephyrae_count=0,
                    strobila_count=0,
                    origin=origin,
                    observer_status="known",
                )
            return True
        except IntegrityError:
            return False

    def setUp(self):
        latest = MigrationExecutor(connection).loader.graph.leaf_nodes()
        self.addCleanup(lambda: MigrationExecutor(connection).migrate(latest))
        apps = self.migrate(BEFORE)
        organization = apps.get_model("organizations", "Organization").objects.create(
            name="Bonus migration laboratory"
        )
        species = apps.get_model("taxonomy", "Species").objects.create(
            scientific_name="Aurelia bonus migration"
        )
        strain = apps.get_model("taxonomy", "Strain").objects.create(
            species=species, code="BNM-QA-1"
        )
        self.box = apps.get_model("cultures", "Box").objects.create(
            organization=organization,
            strain=strain,
            global_code="BNM-QA-1.001",
            box_number="001",
        )
        BiologicalMeasurement = apps.get_model("measurements", "BiologicalMeasurement")
        self.bonus = BiologicalMeasurement.objects.create(
            box=self.box,
            measured_on="2026-09-28",
            week_start="2026-09-28",
            polyp_count=12,
            ephyrae_count=0,
            strobila_count=0,
            origin="box_creation",
            observer_status="known",
        )
        self.apps = self.migrate(AFTER)

    def test_forward_frees_the_week_and_rollback_is_guarded(self):
        BiologicalMeasurement = self.apps.get_model(
            "measurements", "BiologicalMeasurement"
        )
        box = self.apps.get_model("cultures", "Box").objects.get(pk=self.box.pk)
        # A regular record now fits in the bonus record's week.
        self.assertTrue(
            self.constraint_allows(
                self.apps,
                box=box,
                measured_on="2026-09-30",
                week_start="2026-09-28",
                origin="direct_entry",
            )
        )
        regular = BiologicalMeasurement.objects.get(origin="direct_entry")
        # Two regular records in one week are still refused.
        self.assertFalse(
            self.constraint_allows(
                self.apps,
                box=box,
                measured_on="2026-10-01",
                week_start="2026-09-28",
                origin="direct_entry",
            )
        )
        self.assertEqual(BiologicalMeasurement.objects.count(), 2)

        # Direct executor use skips the preflight; the migration's own guard
        # still refuses before restoring the old constraint.
        with self.assertRaisesRegex(
            IrreversibleError,
            r"1 box week\(s\) hold both a bonus initial count and a regular record",
        ):
            self.migrate(BEFORE)
        self.assertIn(AFTER, MigrationExecutor(connection).loader.applied_migrations)
        self.assertEqual(BiologicalMeasurement.objects.count(), 2)

        # Once the regular record is gone, the rollback restores the old rule.
        regular.delete()
        apps = self.migrate(BEFORE)
        self.assertNotIn(AFTER, MigrationExecutor(connection).loader.applied_migrations)
        old_box = apps.get_model("cultures", "Box").objects.get(pk=self.box.pk)
        self.assertFalse(
            self.constraint_allows(
                apps,
                box=old_box,
                measured_on="2026-09-30",
                week_start="2026-09-28",
                origin="direct_entry",
            )
        )
        # The bonus row itself was never rewritten or dropped.
        self.assertEqual(
            list(
                apps.get_model(
                    "measurements", "BiologicalMeasurement"
                ).objects.values_list("pk", "origin", "polyp_count")
            ),
            [(self.bonus.pk, "box_creation", 12)],
        )


@skipUnless(
    connection.vendor == "postgresql",
    "Bonus-record rollback rehearsal requires PostgreSQL constraints.",
)
class BonusRecordRollbackPostgresTests(
    DisposablePostgresFlushMixin, TransactionTestCase
):
    """Run in CI by scripts/run_backend_postgres_ci.py on a migrated clone."""

    def setUp(self):
        latest = MigrationExecutor(connection).loader.graph.leaf_nodes()
        self.addCleanup(lambda: MigrationExecutor(connection).migrate(latest))

    def test_postgresql_forward_and_guarded_rollback(self):
        apps = self.migrate(BEFORE)
        organization = apps.get_model("organizations", "Organization").objects.create(
            name="Bonus PG laboratory"
        )
        species = apps.get_model("taxonomy", "Species").objects.create(
            scientific_name="Aurelia bonus PG"
        )
        strain = apps.get_model("taxonomy", "Strain").objects.create(
            species=species, code="BPG-QA-1"
        )
        box = apps.get_model("cultures", "Box").objects.create(
            organization=organization,
            strain=strain,
            global_code="BPG-QA-1.001",
            box_number="001",
        )
        apps.get_model("measurements", "BiologicalMeasurement").objects.create(
            box=box,
            measured_on="2026-09-28",
            week_start="2026-09-28",
            polyp_count=5,
            ephyrae_count=0,
            strobila_count=0,
            origin="box_creation",
            observer_status="known",
        )
        apps = self.migrate(AFTER)
        BiologicalMeasurement = apps.get_model("measurements", "BiologicalMeasurement")
        box = apps.get_model("cultures", "Box").objects.get(pk=box.pk)
        BiologicalMeasurement.objects.create(
            box=box,
            measured_on="2026-09-29",
            week_start="2026-09-28",
            polyp_count=2,
            ephyrae_count=0,
            strobila_count=0,
            origin="direct_entry",
            observer_status="known",
        )
        with self.assertRaisesRegex(
            IrreversibleError, "bonus initial count and a regular record"
        ):
            self.migrate(BEFORE)
        self.assertIn(AFTER, MigrationExecutor(connection).loader.applied_migrations)
        BiologicalMeasurement.objects.filter(origin="direct_entry").delete()
        self.migrate(BEFORE)
        self.assertNotIn(AFTER, MigrationExecutor(connection).loader.applied_migrations)

    def migrate(self, target):
        executor = MigrationExecutor(connection)
        targets = historical_targets(executor.loader, {"measurements"}, [target])
        executor.migrate(targets)
        return MigrationExecutor(connection).loader.project_state(targets).apps
