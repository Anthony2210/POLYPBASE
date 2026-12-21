from django.db import migrations, models


TABLES = (
    "cultures_boxlocation",
    "cultures_boxmovement",
    "cultures_historicalboxmovement",
)
FUNCTION = "cultures_advance_movement_history_revision"


def install_revision_triggers(apps, schema_editor):
    # Cover bulk and maintenance writers too. Operational writers lock the Box
    # before its history; a maintenance writer must follow the same lock order.
    if schema_editor.connection.vendor == "postgresql":
        schema_editor.execute(f"""
            CREATE FUNCTION {FUNCTION}() RETURNS trigger LANGUAGE plpgsql
            SET search_path FROM CURRENT AS $$
            BEGIN
                IF TG_OP = 'INSERT' THEN
                    UPDATE cultures_box SET movement_history_revision = movement_history_revision + 1
                    WHERE id = NEW.box_id;
                ELSIF TG_OP = 'DELETE' THEN
                    UPDATE cultures_box SET movement_history_revision = movement_history_revision + 1
                    WHERE id = OLD.box_id;
                ELSE
                    UPDATE cultures_box SET movement_history_revision = movement_history_revision + 1
                    WHERE id IN (OLD.box_id, NEW.box_id);
                END IF;
                RETURN NULL;
            END;
            $$
        """)
        for table in TABLES:
            schema_editor.execute(f"""
                CREATE TRIGGER {table}_history_revision AFTER INSERT OR UPDATE OR DELETE ON {table}
                FOR EACH ROW EXECUTE FUNCTION {FUNCTION}()
            """)
    elif schema_editor.connection.vendor == "sqlite":
        for table in TABLES:
            for verb, ids in (
                ("INSERT", "NEW.box_id"),
                ("UPDATE", "OLD.box_id, NEW.box_id"),
                ("DELETE", "OLD.box_id"),
            ):
                schema_editor.execute(f"""
                    CREATE TRIGGER {table}_history_revision_{verb.lower()} AFTER {verb} ON {table}
                    BEGIN
                        UPDATE cultures_box SET movement_history_revision = movement_history_revision + 1
                        WHERE id IN ({ids});
                    END
                """)


def remove_revision_triggers(apps, schema_editor):
    if schema_editor.connection.vendor == "postgresql":
        for table in TABLES:
            schema_editor.execute(f"DROP TRIGGER {table}_history_revision ON {table}")
        schema_editor.execute(f"DROP FUNCTION {FUNCTION}()")
    elif schema_editor.connection.vendor == "sqlite":
        for table in TABLES:
            for verb in ("insert", "update", "delete"):
                schema_editor.execute(f"DROP TRIGGER {table}_history_revision_{verb}")


class Migration(migrations.Migration):
    dependencies = [("cultures", "0033_location_block_organization_guard")]
    operations = [
        # The constant default takes PostgreSQL's fast ADD COLUMN path. Direct
        # SQL also avoids Django rebuilding SQLite's Box table under its guards.
        migrations.SeparateDatabaseAndState(
            database_operations=[
                migrations.RunSQL(
                    "ALTER TABLE cultures_box ADD COLUMN movement_history_revision bigint "
                    "NOT NULL DEFAULT 0",
                    "ALTER TABLE cultures_box DROP COLUMN movement_history_revision",
                )
            ],
            state_operations=[
                migrations.AddField(
                    model_name="box",
                    name="movement_history_revision",
                    field=models.BigIntegerField(
                        default=0, db_default=0, editable=False
                    ),
                )
            ],
        ),
        migrations.RunPython(install_revision_triggers, remove_revision_triggers),
    ]
