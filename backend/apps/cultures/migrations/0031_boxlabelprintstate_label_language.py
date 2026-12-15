from django.db import migrations, models


class Migration(migrations.Migration):
    dependencies = [
        ("cultures", "0030_boxlabelprintstate_boxlabelprintjob"),
    ]

    operations = [
        migrations.AddField(
            model_name="boxlabelprintstate",
            name="label_language",
            field=models.CharField(blank=True, max_length=10, null=True),
        ),
    ]
