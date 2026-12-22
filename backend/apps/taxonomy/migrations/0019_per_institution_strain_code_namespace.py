"""Scope Strain (species, code) uniqueness per institution.

Owned strains are unique on (organization, species, code). Legacy unowned
strains (organization IS NULL) remain unique on (species, code).

PostgreSQL builds the new partial unique indexes with CREATE UNIQUE INDEX
CONCURRENTLY (atomic = False) before dropping the old global constraint,
avoiding long write locks on taxonomy_strain.
"""

from django.db import migrations, models
from django.db.migrations.exceptions import IrreversibleError
from django.db.migrations.operations.base import Operation


class _SqliteSchemaOp(Operation):
    """Apply a standard Django schema op on SQLite; state-only on PostgreSQL."""

    reversible = True

    def __init__(self, inner):
        self.inner = inner

    def state_forwards(self, app_label, state):
        self.inner.state_forwards(app_label, state)

    def database_forwards(self, app_label, schema_editor, from_state, to_state):
        if schema_editor.connection.vendor != "sqlite":
            return
        self.inner.database_forwards(app_label, schema_editor, from_state, to_state)

    def database_backwards(self, app_label, schema_editor, from_state, to_state):
        if schema_editor.connection.vendor != "sqlite":
            return
        self.inner.database_backwards(app_label, schema_editor, from_state, to_state)

    def describe(self):
        return f"SQLite schema {self.inner.describe()}"


def _owned_constraint():
    return models.UniqueConstraint(
        fields=["organization", "species", "code"],
        condition=models.Q(organization__isnull=False),
        name="unique_owned_strain_per_organization_species_code",
    )


def _unowned_constraint():
    return models.UniqueConstraint(
        fields=["species", "code"],
        condition=models.Q(organization__isnull=True),
        name="unique_unowned_strain_per_species",
    )


def verify_no_per_org_duplicates(apps, schema_editor):
    alias = schema_editor.connection.alias
    Strain = apps.get_model("taxonomy", "Strain")
    owned_dup = (
        Strain.objects.using(alias)
        .filter(organization__isnull=False)
        .values("organization_id", "species_id", "code")
        .annotate(row_count=models.Count("pk"))
        .filter(row_count__gt=1)
        .order_by("organization_id", "species_id", "code")
        .first()
    )
    if owned_dup is not None:
        raise RuntimeError(
            "Cannot add unique_owned_strain_per_organization_species_code: "
            f"organization_id={owned_dup['organization_id']}, "
            f"species_id={owned_dup['species_id']}, code={owned_dup['code']!r} "
            f"has {owned_dup['row_count']} rows."
        )
    unowned_dup = (
        Strain.objects.using(alias)
        .filter(organization__isnull=True)
        .values("species_id", "code")
        .annotate(row_count=models.Count("pk"))
        .filter(row_count__gt=1)
        .order_by("species_id", "code")
        .first()
    )
    if unowned_dup is not None:
        raise RuntimeError(
            "Cannot add unique_unowned_strain_per_species: "
            f"species_id={unowned_dup['species_id']}, code={unowned_dup['code']!r} "
            f"has {unowned_dup['row_count']} unowned rows."
        )


def refuse_lossy_reverse(apps, schema_editor):
    alias = schema_editor.connection.alias
    Strain = apps.get_model("taxonomy", "Strain")
    duplicate = (
        Strain.objects.using(alias)
        .values("species_id", "code")
        .annotate(row_count=models.Count("pk"))
        .filter(row_count__gt=1)
        .order_by("species_id", "code")
        .first()
    )
    if duplicate is not None:
        raise IrreversibleError(
            "Cannot restore global unique_strain_per_species: "
            f"species_id={duplicate['species_id']}, code={duplicate['code']!r} "
            f"is used by {duplicate['row_count']} strains across institutions."
        )


def add_owned_index(apps, schema_editor):
    if schema_editor.connection.vendor == "postgresql":
        schema_editor.execute(
            "CREATE UNIQUE INDEX CONCURRENTLY "
            '"unique_owned_strain_per_organization_species_code" '
            'ON "taxonomy_strain" ("organization_id", "species_id", "code") '
            'WHERE "organization_id" IS NOT NULL'
        )


def remove_owned_index(apps, schema_editor):
    if schema_editor.connection.vendor == "postgresql":
        schema_editor.execute(
            "DROP INDEX CONCURRENTLY IF EXISTS "
            '"unique_owned_strain_per_organization_species_code"'
        )


def add_unowned_index(apps, schema_editor):
    if schema_editor.connection.vendor == "postgresql":
        schema_editor.execute(
            "CREATE UNIQUE INDEX CONCURRENTLY "
            '"unique_unowned_strain_per_species" '
            'ON "taxonomy_strain" ("species_id", "code") '
            'WHERE "organization_id" IS NULL'
        )


def remove_unowned_index(apps, schema_editor):
    if schema_editor.connection.vendor == "postgresql":
        schema_editor.execute(
            'DROP INDEX CONCURRENTLY IF EXISTS "unique_unowned_strain_per_species"'
        )


def drop_legacy_constraint(apps, schema_editor):
    if schema_editor.connection.vendor == "postgresql":
        schema_editor.execute(
            'ALTER TABLE "taxonomy_strain" '
            'DROP CONSTRAINT IF EXISTS "unique_strain_per_species"'
        )


def restore_legacy_constraint(apps, schema_editor):
    if schema_editor.connection.vendor == "postgresql":
        schema_editor.execute(
            'CREATE UNIQUE INDEX CONCURRENTLY "unique_strain_per_species" '
            'ON "taxonomy_strain" ("species_id", "code")'
        )
        schema_editor.execute(
            'ALTER TABLE "taxonomy_strain" '
            'ADD CONSTRAINT "unique_strain_per_species" '
            'UNIQUE USING INDEX "unique_strain_per_species"'
        )


class Migration(migrations.Migration):
    atomic = False

    dependencies = [
        ("taxonomy", "0018_strain_revision"),
    ]

    operations = [
        migrations.RunPython(verify_no_per_org_duplicates, migrations.RunPython.noop),
        migrations.RunPython(add_owned_index, remove_owned_index),
        _SqliteSchemaOp(
            migrations.AddConstraint(
                model_name="strain",
                constraint=_owned_constraint(),
            )
        ),
        migrations.RunPython(add_unowned_index, remove_unowned_index),
        _SqliteSchemaOp(
            migrations.AddConstraint(
                model_name="strain",
                constraint=_unowned_constraint(),
            )
        ),
        migrations.RunPython(drop_legacy_constraint, restore_legacy_constraint),
        _SqliteSchemaOp(
            migrations.RemoveConstraint(
                model_name="strain",
                name="unique_strain_per_species",
            )
        ),
        # Last so it runs first on rollback before any DDL executes.
        migrations.RunPython(migrations.RunPython.noop, refuse_lossy_reverse),
    ]
