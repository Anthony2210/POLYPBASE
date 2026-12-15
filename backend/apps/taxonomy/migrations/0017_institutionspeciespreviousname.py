"""Additive history table for names replaced by a confirmed WoRMS update."""

import apps.taxonomy.species_names
import django.db.models.deletion
import django.db.models.expressions
import django.db.models.lookups
from django.db import migrations, models
from django.db.migrations.exceptions import IrreversibleError


def refuse_history_loss(apps, schema_editor):
    PreviousName = apps.get_model("taxonomy", "InstitutionSpeciesPreviousName")
    if PreviousName.objects.using(schema_editor.connection.alias).exists():
        raise IrreversibleError("Recorded previous species names must be retained.")


class Migration(migrations.Migration):
    dependencies = [
        ("taxonomy", "0016_provenance_locations"),
    ]

    operations = [
        migrations.CreateModel(
            name="InstitutionSpeciesPreviousName",
            fields=[
                (
                    "id",
                    models.BigAutoField(
                        auto_created=True,
                        primary_key=True,
                        serialize=False,
                        verbose_name="ID",
                    ),
                ),
                ("scientific_name", models.CharField(max_length=150)),
                ("worms_aphia_id", models.PositiveIntegerField(blank=True, null=True)),
                ("revision", models.PositiveBigIntegerField()),
                ("replaced_at", models.DateTimeField()),
                (
                    "institution_species",
                    models.ForeignKey(
                        on_delete=django.db.models.deletion.PROTECT,
                        related_name="previous_names",
                        to="taxonomy.institutionspecies",
                    ),
                ),
            ],
            options={
                "ordering": ["-replaced_at", "-pk"],
                "constraints": [
                    models.CheckConstraint(
                        condition=django.db.models.expressions.NegatedExpression(
                            django.db.models.lookups.Exact(
                                apps.taxonomy.species_names.ScientificNameKey(
                                    "scientific_name"
                                ),
                                models.Value(""),
                            )
                        ),
                        name="institution_species_previous_name_not_empty",
                    ),
                    models.CheckConstraint(
                        condition=models.Q(
                            ("worms_aphia_id__isnull", True),
                            models.Q(
                                ("worms_aphia_id__gte", 1),
                                ("worms_aphia_id__lte", 2147483647),
                            ),
                            _connector="OR",
                        ),
                        name="institution_species_previous_aphia_positive",
                    ),
                    models.UniqueConstraint(
                        fields=("institution_species", "revision"),
                        name="unique_institution_species_previous_revision",
                    ),
                ],
            },
        ),
        migrations.RunPython(migrations.RunPython.noop, refuse_history_loss),
    ]
