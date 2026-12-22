"""Add the time zone with a constant database default for old-code inserts."""

import apps.organizations.models
from django.db import migrations, models


class Migration(migrations.Migration):
    dependencies = [
        ("organizations", "0003_organization_temperature_thresholds"),
    ]

    operations = [
        migrations.AddField(
            model_name="organization",
            name="time_zone",
            field=models.CharField(
                db_default="Europe/Paris",
                default="Europe/Paris",
                editable=False,
                max_length=64,
                validators=[apps.organizations.models.validate_institution_time_zone],
                verbose_name="Time zone",
            ),
        ),
    ]
