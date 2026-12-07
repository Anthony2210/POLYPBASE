"""Migration 0027 backfills the current planned weekdays and reverses only without dated changes."""

from importlib import import_module
from unittest.mock import patch

from django.db import connection
from django.db.migrations.exceptions import IrreversibleError
from django.test import TransactionTestCase

from config.disposable_postgres import DisposablePostgresFlushMixin
from config.migration_test_utils import MigrationExecutor, historical_targets

BEFORE = ("cultures", "0026_box_planned_weekday")
AFTER = ("cultures", "0027_box_planned_weekday_change")
MIGRATION = import_module("apps.cultures.migrations.0027_box_planned_weekday_change")
TABLE = "cultures_boxplannedweekdaychange"


class BoxPlannedWeekdayHistoryMigrationTests(
    DisposablePostgresFlushMixin, TransactionTestCase
):
    def migrate(self, target):
        executor = MigrationExecutor(connection)
        targets = historical_targets(executor.loader, {"cultures"}, [target])
        executor.migrate(targets)
        return MigrationExecutor(connection).loader.project_state(targets).apps

    def tables(self):
        return set(connection.introspection.table_names())

    def history(self, apps):
        return list(
            apps.get_model("cultures", "BoxPlannedWeekdayChange")
            .objects.order_by("box_id")
            .values_list(
                "box_id", "previous_weekday", "planned_weekday", "effective_at"
            )
        )

    def test_backfills_once_keeps_boxes_and_reverses_only_without_dated_rows(self):
        latest = MigrationExecutor(connection).loader.graph.leaf_nodes()
        self.addCleanup(lambda: MigrationExecutor(connection).migrate(latest))
        apps = self.migrate(BEFORE)
        organization = apps.get_model("organizations", "Organization").objects.create(
            name="Weekday history migration QA"
        )
        species = apps.get_model("taxonomy", "Species").objects.create(
            scientific_name="Aurelia weekday history"
        )
        strain = apps.get_model("taxonomy", "Strain").objects.create(
            species=species, code="WDH-QA-1"
        )
        Box = apps.get_model("cultures", "Box")
        boxes = [
            Box.objects.create(
                organization=organization,
                strain=strain,
                global_code=f"WDH-QA-1.00{number}",
                box_number=f"00{number}",
                planned_weekday=weekday,
            )
            for number, weekday in ((1, 3), (2, None), (3, 7))
        ]
        snapshot = list(Box.objects.order_by("pk").values())

        # Batches of one row prove the keyset loop covers every box.
        with patch.object(MIGRATION, "BACKFILL_BATCH_SIZE", 1):
            apps = self.migrate(AFTER)
        expected = [(boxes[0].pk, None, 3, None), (boxes[2].pk, None, 7, None)]
        self.assertEqual(self.history(apps), expected)
        self.assertEqual(
            list(apps.get_model("cultures", "Box").objects.order_by("pk").values()),
            snapshot,
        )
        # A rerun inserts nothing new.
        with connection.schema_editor() as editor:
            MIGRATION.backfill_initial_weekdays(apps, editor)
        self.assertEqual(self.history(apps), expected)

        apps = self.migrate(BEFORE)
        self.assertNotIn(TABLE, self.tables())
        self.assertEqual(
            list(apps.get_model("cultures", "Box").objects.order_by("pk").values()),
            snapshot,
        )

        apps = self.migrate(AFTER)
        self.assertEqual(self.history(apps), expected)
        apps.get_model("cultures", "BoxPlannedWeekdayChange").objects.create(
            box_id=boxes[1].pk,
            previous_weekday=None,
            planned_weekday=2,
            effective_at="2026-12-07T10:00:00Z",
        )
        with self.assertRaisesRegex(
            IrreversibleError, r"discard 1 dated planned weekday change"
        ):
            self.migrate(BEFORE)
        self.assertIn(TABLE, self.tables())
        self.assertIn(AFTER, MigrationExecutor(connection).loader.applied_migrations)
