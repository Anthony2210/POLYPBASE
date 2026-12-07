"""Extend existing assignments without inferring any classifications."""

from django.db import migrations, models
from django.db.migrations.exceptions import IrreversibleError


def refuse_location_loss(apps, schema_editor):
    connection = schema_editor.connection
    Assignment = apps.get_model("taxonomy", "OrganizationProvenanceCode")
    if connection.vendor == "postgresql":
        if not connection.in_atomic_block:
            raise IrreversibleError("Provenance rollback requires an atomic migration.")
        with connection.cursor() as cursor:
            cursor.execute("SHOW transaction_isolation")
            if cursor.fetchone()[0] != "read committed":
                raise IrreversibleError(
                    "Provenance rollback requires READ COMMITTED isolation."
                )
            # Keep writers out between the evidence check and the schema change.
            table = connection.ops.quote_name(Assignment._meta.db_table)
            cursor.execute(f"LOCK TABLE {table} IN ACCESS EXCLUSIVE MODE NOWAIT")
    assignments = Assignment.objects.using(connection.alias)
    if assignments.filter(
        models.Q(location_label__isnull=False)
        | models.Q(country_unknown=True)
        | models.Q(location_unknown=True),
    ).exists():
        raise IrreversibleError("Recorded provenance classifications must be retained.")
    if (
        assignments.filter(country_code__isnull=False)
        .order_by()
        .values("organization_id", "country_code")
        .annotate(total=models.Count("pk"))
        .filter(total__gt=1)
        .exists()
    ):
        raise IrreversibleError(
            "Multiple provenance codes for one institution and country must be retained."
        )


class Migration(migrations.Migration):
    dependencies = [
        ("organizations", "0002_organization_portable_id"),
        ("taxonomy", "0015_provenance_country_acquisition_types"),
    ]

    operations = [
        migrations.RemoveConstraint(
            model_name="organizationprovenancecode",
            name="unique_provenance_code_per_organization_country",
        ),
        migrations.AddField(
            model_name="organizationprovenancecode",
            name="country_unknown",
            field=models.BooleanField(db_default=False, default=False, editable=False),
        ),
        migrations.AddField(
            model_name="organizationprovenancecode",
            name="location_key",
            field=models.TextField(editable=False, null=True),
        ),
        migrations.AddField(
            model_name="organizationprovenancecode",
            name="location_label",
            field=models.CharField(
                blank=True, editable=False, max_length=150, null=True
            ),
        ),
        migrations.AddField(
            model_name="organizationprovenancecode",
            name="location_unknown",
            field=models.BooleanField(db_default=False, default=False, editable=False),
        ),
        migrations.AddConstraint(
            model_name="organizationprovenancecode",
            constraint=models.UniqueConstraint(
                condition=models.Q(
                    ("country_code__isnull", False), ("location_key__isnull", False)
                ),
                fields=("organization", "country_code", "location_key"),
                name="unique_provenance_country_location",
            ),
        ),
        migrations.AddConstraint(
            model_name="organizationprovenancecode",
            constraint=models.CheckConstraint(
                condition=models.Q(
                    models.Q(
                        ("country_unknown", False),
                        ("location_key__isnull", True),
                        ("location_label__isnull", True),
                        ("location_unknown", False),
                    ),
                    models.Q(
                        models.Q(
                            models.Q(
                                ("country_code__isnull", False),
                                ("country_unknown", False),
                            ),
                            models.Q(
                                ("country_code__isnull", True),
                                ("country_unknown", True),
                            ),
                            _connector="OR",
                        ),
                        models.Q(
                            models.Q(
                                ("location_key__isnull", True),
                                ("location_label__isnull", True),
                                ("location_unknown", True),
                            ),
                            models.Q(
                                ("location_key__isnull", False),
                                ("location_label__isnull", False),
                                ("location_unknown", False),
                                models.Q(("location_label", ""), _negated=True),
                                models.Q(("location_key", ""), _negated=True),
                            ),
                            _connector="OR",
                        ),
                    ),
                    _connector="OR",
                ),
                name="provenance_classification_consistent",
            ),
        ),
        migrations.RunPython(migrations.RunPython.noop, refuse_location_loss),
    ]
