"""Migration 0036 adds the transferred status, its location rule and a guarded rollback."""

from importlib import import_module
from unittest import skipUnless

from django.apps import apps as django_apps
from django.core.management import call_command
from django.db import IntegrityError, connection, transaction
from django.db.migrations.exceptions import IrreversibleError
from django.test import TransactionTestCase

from config import rollback_preflight
from config.disposable_postgres import DisposablePostgresFlushMixin
from config.migration_test_utils import MigrationExecutor, historical_targets

BEFORE = ("cultures", "0035_box_movement_history_revision")
AFTER = ("cultures", "0036_box_transferred_status")
MIGRATION = import_module("apps.cultures.migrations.0036_box_transferred_status")


class BoxTransferredMigrationTests(DisposablePostgresFlushMixin, TransactionTestCase):
    """Run in CI on SQLite and by scripts/run_backend_postgres_ci.py on PostgreSQL."""

    def setUp(self):
        self.addCleanup(rollback_preflight.release_registry_lock, connection.alias)
        latest = MigrationExecutor(connection).loader.graph.leaf_nodes()
        self.addCleanup(lambda: MigrationExecutor(connection).migrate(latest))

    def migrate(self, target):
        executor = MigrationExecutor(connection)
        targets = historical_targets(executor.loader, {"cultures"}, [target])
        executor.migrate(targets)
        return MigrationExecutor(connection).loader.project_state(targets).apps

    def triggers(self):
        with connection.cursor() as cursor:
            if connection.vendor == "postgresql":
                cursor.execute(
                    "SELECT c.relname, t.tgname FROM pg_trigger t "
                    "JOIN pg_class c ON c.oid = t.tgrelid WHERE NOT t.tgisinternal ORDER BY 1, 2"
                )
            else:
                cursor.execute(
                    "SELECT tbl_name, name FROM sqlite_master WHERE type = 'trigger' ORDER BY 1, 2"
                )
            return cursor.fetchall()

    def constraint_names(self):
        with connection.cursor() as cursor:
            constraints = connection.introspection.get_constraints(
                cursor, "cultures_box"
            )
        return set(constraints)

    def fixture(self, apps):
        organization = apps.get_model("organizations", "Organization").objects.create(
            name="Transferred migration QA"
        )
        species = apps.get_model("taxonomy", "Species").objects.create(
            scientific_name="Aurelia transferred migration"
        )
        strain = apps.get_model("taxonomy", "Strain").objects.create(
            species=species, code="TRM-QA-1"
        )
        zone = apps.get_model("cultures", "ThermalZone").objects.create(
            organization=organization, name="Transferred migration zone"
        )
        Box = apps.get_model("cultures", "Box")
        located = Box.objects.create(
            organization=organization,
            strain=strain,
            global_code="TRM-QA-1.001",
            box_number="001",
            thermal_zone=zone,
        )
        unlocated = Box.objects.create(
            organization=organization,
            strain=strain,
            global_code="TRM-QA-1.002",
            box_number="002",
            status="inactive",
        )
        return zone, located, unlocated

    def test_forward_writes_nothing_enforces_location_rule_and_guards_rollback(self):
        apps = self.migrate(BEFORE)
        triggers_before = self.triggers()
        self.assertNotIn("transferred_box_has_no_location", self.constraint_names())
        zone, located, unlocated = self.fixture(apps)
        rows_before = list(
            apps.get_model("cultures", "Box").objects.order_by("pk").values()
        )

        apps = self.migrate(AFTER)
        Box = apps.get_model("cultures", "Box")
        self.assertEqual(list(Box.objects.order_by("pk").values()), rows_before)
        if connection.vendor == "postgresql":
            self.assertIn("transferred_box_has_no_location", self.constraint_names())
        else:
            self.assertEqual(
                sorted(set(self.triggers()) - set(triggers_before)),
                [
                    ("cultures_box", "transferred_box_has_no_location_insert"),
                    ("cultures_box", "transferred_box_has_no_location_update"),
                ],
            )

        # A located Box cannot become transferred, nor a transferred one get a zone.
        with self.assertRaises(IntegrityError), transaction.atomic():
            Box.objects.filter(pk=located.pk).update(status="transferred")
        Box.objects.filter(pk=unlocated.pk).update(status="transferred")
        with self.assertRaises(IntegrityError), transaction.atomic():
            Box.objects.filter(pk=unlocated.pk).update(thermal_zone_id=zone.pk)
        with self.assertRaises(IntegrityError), transaction.atomic():
            Box.objects.create(
                organization_id=located.organization_id,
                strain_id=located.strain_id,
                global_code="TRM-QA-1.003",
                box_number="003",
                status="transferred",
                thermal_zone_id=zone.pk,
            )

        # Direct executor use skips the preflight; the migration's own guard
        # still refuses before dropping anything.
        with self.assertRaisesRegex(
            IrreversibleError, r"1 transferred box\(es\).*Retain migration 0036"
        ):
            self.migrate(BEFORE)
        self.assertIn(AFTER, MigrationExecutor(connection).loader.applied_migrations)
        self.assertEqual(Box.objects.get(pk=unlocated.pk).status, "transferred")
        with self.assertRaises(IntegrityError), transaction.atomic():
            Box.objects.filter(pk=unlocated.pk).update(thermal_zone_id=zone.pk)

        # Through migrate, the preflight refuses the same single rollback.
        with self.assertRaisesRegex(IrreversibleError, "Retain migration 0036"):
            call_command("migrate", *BEFORE, verbosity=0, interactive=False)
        self.assertIn(AFTER, MigrationExecutor(connection).loader.applied_migrations)

        Box.objects.filter(pk=unlocated.pk).update(status="inactive")
        apps = self.migrate(BEFORE)
        self.assertEqual(self.triggers(), triggers_before)
        self.assertNotIn("transferred_box_has_no_location", self.constraint_names())
        self.assertEqual(
            list(apps.get_model("cultures", "Box").objects.order_by("pk").values()),
            rows_before,
        )


@skipUnless(
    connection.vendor == "postgresql", "Requires PostgreSQL isolation and table locks"
)
class BoxTransferredRollbackGuardPostgresTests(
    DisposablePostgresFlushMixin, TransactionTestCase
):
    """Run in CI by scripts/run_backend_postgres_ci.py on a migrated clone."""

    def guard(self):
        with connection.schema_editor(atomic=False) as editor:
            MIGRATION.refuse_transferred_loss(django_apps, editor)

    def test_guard_requires_an_atomic_read_committed_migration(self):
        with self.assertRaisesRegex(IrreversibleError, "requires an atomic migration"):
            self.guard()
        with (
            self.assertRaisesRegex(IrreversibleError, "requires READ COMMITTED"),
            transaction.atomic(),
        ):
            with connection.cursor() as cursor:
                cursor.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
            self.guard()

    def test_constraint_is_a_validated_check(self):
        with connection.cursor() as cursor:
            cursor.execute(
                "SELECT contype, convalidated, pg_get_constraintdef(oid) FROM pg_constraint "
                "WHERE conname = 'transferred_box_has_no_location'"
            )
            contype, validated, definition = cursor.fetchone()
        self.assertEqual(contype, "c")
        self.assertTrue(validated)
        self.assertIn("transferred", definition)
        self.assertIn("thermal_zone_id IS NULL", definition)
