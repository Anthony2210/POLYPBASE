from django.db import migrations, models


class Migration(migrations.Migration):
    dependencies = [
        ("accounts", "0016_userprofilephoto"),
    ]

    operations = [
        migrations.AddField(
            model_name="userprofilephoto",
            name="visible_to_colleagues",
            field=models.BooleanField(db_default=False, default=False),
        ),
    ]
