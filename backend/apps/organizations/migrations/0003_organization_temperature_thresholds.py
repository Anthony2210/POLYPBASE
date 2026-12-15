"""Add the institution temperature deviation thresholds.

Additive only: existing institutions receive the defaults (0.5 °C and 1.5 °C)
through the column default, which stays in the database so code deployed before
this migration can still create institutions. No existing value is read or
rewritten. Reversing drops the two columns and their constraints.
"""

from decimal import Decimal

from django.db import migrations, models


class Migration(migrations.Migration):
    dependencies = [
        ("organizations", "0002_organization_portable_id"),
    ]

    operations = [
        migrations.AddField(
            model_name="organization",
            name="temperature_watch_threshold_c",
            field=models.DecimalField(
                decimal_places=1,
                default=Decimal("0.5"),
                db_default=Decimal("0.5"),
                max_digits=3,
            ),
        ),
        migrations.AddField(
            model_name="organization",
            name="temperature_out_threshold_c",
            field=models.DecimalField(
                decimal_places=1,
                default=Decimal("1.5"),
                db_default=Decimal("1.5"),
                max_digits=3,
            ),
        ),
        migrations.AddConstraint(
            model_name="organization",
            constraint=models.CheckConstraint(
                condition=models.Q(temperature_watch_threshold_c__gt=0),
                name="organization_temperature_watch_threshold_positive",
            ),
        ),
        migrations.AddConstraint(
            model_name="organization",
            constraint=models.CheckConstraint(
                condition=models.Q(
                    temperature_out_threshold_c__gt=models.F(
                        "temperature_watch_threshold_c"
                    )
                ),
                name="organization_temperature_thresholds_ordered",
            ),
        ),
    ]
