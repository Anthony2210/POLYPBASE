"""Scope Strain (species, code) uniqueness per institution.

Owned strains are unique on (organization, species, code). Legacy unowned
strains (organization IS NULL) remain unique on (species, code).

PostgreSQL builds the new partial unique indexes with CREATE UNIQUE INDEX
CONCURRENTLY (atomic = False) before dropping the old global constraint,
avoiding long write locks on taxonomy_strain.
"""

from django.db import migrations, models
from django.db.migrations.exceptions import IrreversibleError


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


def _legacy_constraint():
    return models.UniqueConstraint(
        fields=["species", "code"],
        name="unique_strain_per_species",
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
    else:
        Strain = apps.get_model("taxonomy", "Strain")
        schema_editor.add_constraint(Strain, _owned_constraint())


def remove_owned_index(apps, schema_editor):
    if schema_editor.connection.vendor == "postgresql":
        schema_editor.execute(
            "DROP INDEX CONCURRENTLY IF EXISTS "
            '"unique_owned_strain_per_organization_species_code"'
        )
    else:
        Strain = apps.get_model("taxonomy", "Strain")
        schema_editor.remove_constraint(Strain, _owned_constraint())


def add_unowned_index(apps, schema_editor):
    if schema_editor.connection.vendor == "postgresql":
        schema_editor.execute(
            "CREATE UNIQUE INDEX CONCURRENTLY "
            '"unique_unowned_strain_per_species" '
            'ON "taxonomy_strain" ("species_id", "code") '
            'WHERE "organization_id" IS NULL'
        )
    else:
        Strain = apps.get_model("taxonomy", "Strain")
        schema_editor.add_constraint(Strain, _unowned_constraint())


def remove_unowned_index(apps, schema_editor):
    if schema_editor.connection.vendor == "postgresql":
        schema_editor.execute(
            'DROP INDEX CONCURRENTLY IF EXISTS "unique_unowned_strain_per_species"'
        )
    else:
        Strain = apps.get_model("taxonomy", "Strain")
        schema_editor.remove_constraint(Strain, _unowned_constraint())


def drop_legacy_constraint(apps, schema_editor):
    if schema_editor.connection.vendor == "postgresql":
        schema_editor.execute(
            'ALTER TABLE "taxonomy_strain" '
            'DROP CONSTRAINT IF EXISTS "unique_strain_per_species"'
        )
    else:
        Strain = apps.get_model("taxonomy", "Strain")
        schema_editor.remove_constraint(Strain, _legacy_constraint())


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
    else:
        Strain = apps.get_model("taxonomy", "Strain")
        schema_editor.add_constraint(Strain, _legacy_constraint())


class Migration(migrations.Migration):
    atomic = False

    dependencies = [
        ("taxonomy", "0018_strain_revision"),
    ]

    operations = [
        migrations.RunPython(verify_no_per_org_duplicates, migrations.RunPython.noop),
        migrations.SeparateDatabaseAndState(
            database_operations=[
                migrations.RunPython(add_owned_index, remove_owned_index),
                migrations.RunPython(add_unowned_index, remove_unowned_index),
            ],
            state_operations=[
                migrations.AddConstraint(
                    model_name="strain",
                    constraint=_owned_constraint(),
                ),
                migrations.AddConstraint(
                    model_name="strain",
                    constraint=_unowned_constraint(),
                ),
            ],
        ),
        migrations.SeparateDatabaseAndState(
            database_operations=[
                migrations.RunPython(drop_legacy_constraint, restore_legacy_constraint),
            ],
            state_operations=[
                migrations.RemoveConstraint(
                    model_name="strain",
                    name="unique_strain_per_species",
                ),
            ],
        ),
        # Last so it runs first on rollback before any DDL executes.
        migrations.RunPython(migrations.RunPython.noop, refuse_lossy_reverse),
    ]
