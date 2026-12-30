from concurrent.futures import ThreadPoolExecutor
from threading import Event
from time import monotonic, sleep
from unittest import skipUnless
from unittest.mock import patch

from django.core.management import call_command
from django.db import DatabaseError, connection, connections, transaction
from django.db.migrations.exceptions import IrreversibleError
from django.db.migrations.executor import MigrationExecutor
from django.test import TransactionTestCase

from apps.measurements.models import (
    HistoricalTemperatureEvidence,
)
from config.disposable_postgres import DisposablePostgresFlushMixin
from config.rollback_preflight import guarded_migrations

from . import reconstructed_movement_import as importer
from .models import (
    ReconstructedBoxMovement,
    ReconstructedMovementImport,
    ThermalZone,
)

from .reconstructed_movement_test_fixtures import ImportFixtures


@skipUnless(
    connection.vendor == "postgresql", "Requires PostgreSQL row and table locks"
)
class ReconstructedMovementImportPostgresTests(
    ImportFixtures, DisposablePostgresFlushMixin, TransactionTestCase
):
    def test_concurrent_apply_commits_once_then_replays(self):
        self.observe_pair(self.box)
        plan = self.command()
        receipt_written, waiter_at_lock, release = Event(), Event(), Event()
        write = importer.write_reconstructed_movement_import

        def hold_transaction(*args, **kwargs):
            write(*args, **kwargs)
            receipt_written.set()
            if not release.wait(5):
                raise AssertionError("Concurrent importer did not arrive")

        def run(*, waiter=False):
            try:
                if waiter:
                    with connection.cursor() as cursor:
                        cursor.execute("SELECT pg_backend_pid()")
                        waiter_pids.append(cursor.fetchone()[0])
                    waiter_at_lock.set()
                return self.apply(plan)
            finally:
                connections.close_all()

        waiter_pids = []

        def wait_until_blocked():
            deadline = monotonic() + 1.5
            with connection.cursor() as cursor:
                while monotonic() < deadline:
                    cursor.execute("SELECT pg_blocking_pids(%s)", [waiter_pids[0]])
                    if cursor.fetchone()[0]:
                        return True
                    sleep(0.01)
            return False

        with patch.object(
            importer,
            "write_reconstructed_movement_import",
            side_effect=hold_transaction,
        ):
            with ThreadPoolExecutor(max_workers=2) as pool:
                first = pool.submit(run)
                try:
                    self.assertTrue(receipt_written.wait(5))
                    second = pool.submit(run, waiter=True)
                    self.assertTrue(waiter_at_lock.wait(5))
                    self.assertTrue(
                        wait_until_blocked(), "second import never waited for the first"
                    )
                finally:
                    release.set()
                self.assertEqual(
                    first.result(timeout=10), {**plan, "result": "applied"}
                )
                self.assertEqual(
                    second.result(timeout=10), {**plan, "result": "already_imported"}
                )
        self.assertEqual(ReconstructedBoxMovement.objects.count(), 1)
        self.assertEqual(ReconstructedMovementImport.objects.count(), 1)
        self.assertEqual(self.import_audits().count(), 1)

    def test_apply_uses_existing_runtime_permissions(self):
        self.observe_pair(self.box)
        plan = self.command()
        with connection.cursor() as cursor:
            cursor.execute("SET ROLE polypbase")
        try:
            self.assertEqual(self.apply(plan), {**plan, "result": "applied"})
        finally:
            with connection.cursor() as cursor:
                cursor.execute("RESET ROLE")
        self.assertEqual(self.import_audits().count(), 1)

    def test_source_inserts_are_fenced_until_commit(self):
        self.observe_pair(self.box)
        plan = self.command()
        write = importer.write_reconstructed_movement_import

        def add_location():
            try:
                with transaction.atomic():
                    with connection.cursor() as cursor:
                        cursor.execute("SET LOCAL lock_timeout = '150ms'")
                    ThermalZone.objects.create(
                        organization_id=self.other.pk, name="Synthetic concurrent zone"
                    )
            except DatabaseError as exc:
                return exc.__cause__.sqlstate
            finally:
                connections.close_all()

        def try_insert(*args, **kwargs):
            with ThreadPoolExecutor(max_workers=1) as pool:
                self.assertEqual(pool.submit(add_location).result(timeout=5), "55P03")
            return write(*args, **kwargs)

        with patch.object(
            importer, "write_reconstructed_movement_import", side_effect=try_insert
        ):
            self.apply(plan)
        self.assertFalse(ThermalZone.objects.filter(organization=self.other).exists())


class ReconstructedMovementMigrationTests(
    ImportFixtures, DisposablePostgresFlushMixin, TransactionTestCase
):
    previous = ("cultures", "0037_box_donation_proposal_steps")
    current = ("cultures", "0038_reconstructed_movements")

    def assert_populated_rollback_refused(self):
        executor = MigrationExecutor(connection)
        leaf_nodes = executor.loader.graph.leaf_nodes()
        try:
            executor.migrate([self.current])
            executor = MigrationExecutor(connection)
            historical = executor.loader.project_state([self.current]).apps
            movement_model = historical.get_model(
                "cultures", "ReconstructedBoxMovement"
            )
            receipt_model = historical.get_model(
                "cultures", "ReconstructedMovementImport"
            )
            movements = list(movement_model.objects.values())
            receipts = list(receipt_model.objects.values())
            plan = executor.migration_plan([self.previous])
            self.assertEqual(
                [
                    (migration.app_label, migration.name, backwards)
                    for migration, backwards in plan
                ],
                [(*self.current, True)],
            )
            self.assertEqual(
                [guard for _, guard in guarded_migrations(plan)],
                ["refuse_reconstructed_movement_loss"],
            )
            for reverse in (
                lambda: executor.migrate([self.previous]),
                lambda: call_command(
                    "migrate", *self.previous, verbosity=0, interactive=False
                ),
            ):
                with self.assertRaisesMessage(
                    IrreversibleError,
                    "Rollback would drop stored reconstructed movements or import receipts.",
                ):
                    reverse()
                self.assertIn(
                    self.current,
                    MigrationExecutor(connection).loader.applied_migrations,
                )
                self.assertEqual(list(movement_model.objects.values()), movements)
                self.assertEqual(list(receipt_model.objects.values()), receipts)
        finally:
            MigrationExecutor(connection).migrate(leaf_nodes)

    def test_rollback_refuses_with_only_a_stored_movement(self):
        self.observe_pair(self.box)
        (transition,) = importer.project_historical_transitions(
            organization_id=self.org.pk
        )
        ReconstructedBoxMovement.from_projection(self.org.pk, transition).save()
        self.assertFalse(ReconstructedMovementImport.objects.exists())
        self.assert_populated_rollback_refused()

    def test_rollback_refuses_with_only_an_empty_import_receipt(self):
        self.apply(self.command())
        self.assertFalse(ReconstructedBoxMovement.objects.exists())
        self.assert_populated_rollback_refused()

    def test_only_new_tables_are_added_and_reversed(self):
        self.observe_pair(self.box)
        tables = {
            ReconstructedBoxMovement._meta.db_table,
            ReconstructedMovementImport._meta.db_table,
        }
        reading_before = list(HistoricalTemperatureEvidence.objects.values())
        try:
            MigrationExecutor(connection).migrate([self.previous])
            old_tables = set(connection.introspection.table_names())
            self.assertTrue(tables.isdisjoint(old_tables))
            MigrationExecutor(connection).migrate([self.current])
            self.assertEqual(
                set(connection.introspection.table_names()) - old_tables, tables
            )
            self.assertFalse(ReconstructedBoxMovement.objects.exists())
            self.assertFalse(ReconstructedMovementImport.objects.exists())
            call_command("migrate", *self.previous, verbosity=0, interactive=False)
            self.assertEqual(set(connection.introspection.table_names()), old_tables)
            self.assertEqual(
                list(HistoricalTemperatureEvidence.objects.values()), reading_before
            )
        finally:
            executor = MigrationExecutor(connection)
            executor.migrate(executor.loader.graph.leaf_nodes())
