"""Add the transferred Box status; no row is written.

A transferred Box has been given or shipped to another institution. This row
keeps its history read-only and has no current location. Nothing sets the
status in this migration, and no existing row is reclassified.

The status choice change is state-only. SQLite cannot add a CHECK to an
existing table without rebuilding it, and rebuilding cultures_box breaks the
triggers that reference it (see 0022 and 0026). On SQLite the named rule is
therefore enforced by two triggers; PostgreSQL uses the ordinary CHECK.

Rollback is refused while any Box is transferred: the previous schema has no
such status, so those rows would become invalid. config.rollback_preflight runs
the same guard before any migration of a plan is unapplied.
"""

from django.db import migrations, models
from django.db.migrations.exceptions import IrreversibleError

CONSTRAINT = models.CheckConstraint(
    condition=~models.Q(status="transferred") | models.Q(thermal_zone__isnull=True),
    name="transferred_box_has_no_location",
)
SQLITE_TRIGGERS = (
    ("transferred_box_has_no_location_insert", "INSERT"),
    ("transferred_box_has_no_location_update", "UPDATE OF status, thermal_zone_id"),
)


def refuse_transferred_loss(apps, schema_editor):
    """Allow rollback only when no Box is transferred."""
    connection = schema_editor.connection
    Box = apps.get_model("cultures", "Box")
    if connection.vendor == "postgresql":
        if not connection.in_atomic_block:
            raise IrreversibleError(
                "Transferred status rollback requires an atomic migration."
            )
        with connection.cursor() as cursor:
            cursor.execute("SHOW transaction_isolation")
            if cursor.fetchone()[0] != "read committed":
                raise IrreversibleError(
                    "Transferred status rollback requires READ COMMITTED isolation."
                )
            # Exclude writers before counting; NOWAIT refuses a busy table
            # instead of waiting. The lock is held through the constraint drop.
            table = connection.ops.quote_name(Box._meta.db_table)
            cursor.execute(f"LOCK TABLE {table} IN ACCESS EXCLUSIVE MODE NOWAIT")
    count = (
        Box.objects.using(connection.alias).filter(status="transferred").count()
    )
    if count:
        raise IrreversibleError(
            f"Rollback would leave {count} transferred box(es) with a status the "
            "previous schema does not know. Retain migration 0036."
        )


class AddTransferredLocationConstraint(migrations.AddConstraint):
    def database_forwards(self, app_label, schema_editor, from_state, to_state):
        if schema_editor.connection.vendor != "sqlite":
            return super().database_forwards(
                app_label, schema_editor, from_state, to_state
            )
        for name, event in SQLITE_TRIGGERS:
            schema_editor.execute(
                f"CREATE TRIGGER {name} BEFORE {event} ON cultures_box "
                "WHEN NEW.status = 'transferred' AND NEW.thermal_zone_id IS NOT NULL "
                f"BEGIN SELECT RAISE(ABORT, 'CHECK constraint failed: {CONSTRAINT.name}'); END"
            )

    def database_backwards(self, app_label, schema_editor, from_state, to_state):
        if schema_editor.connection.vendor != "sqlite":
            return super().database_backwards(
                app_label, schema_editor, from_state, to_state
            )
        for name, _event in SQLITE_TRIGGERS:
            schema_editor.execute(f"DROP TRIGGER {name}")


class Migration(migrations.Migration):
    dependencies = [("cultures", "0035_box_movement_history_revision")]

    operations = [
        migrations.AlterField(
            model_name="box",
            name="status",
            field=models.CharField(
                choices=[
                    ("pending_review", "À vérifier"),
                    ("active", "Active"),
                    ("inactive", "Inactive"),
                    ("transferred", "Transferred"),
                ],
                default="active",
                max_length=30,
            ),
        ),
        AddTransferredLocationConstraint(model_name="box", constraint=CONSTRAINT),
        # Last operation, so its reverse runs before the constraint is dropped.
        migrations.RunPython(migrations.RunPython.noop, refuse_transferred_loss),
    ]
