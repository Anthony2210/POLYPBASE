from django.db import migrations
from django.db.migrations.exceptions import IrreversibleError
from django.db.models import Min


def backfill(apps, schema_editor):
    Probe = apps.get_model("measurements", "Probe")
    Assignment = apps.get_model("measurements", "ProbeLocationAssignment")
    Reading = apps.get_model("measurements", "TemperatureMeasurement")
    Bucket = apps.get_model("measurements", "ProbeTemperatureBucket")
    alias = schema_editor.connection.alias
    from django.utils import timezone

    existing_probe_ids = set(
        Assignment.objects.using(alias).values_list("probe_id", flat=True)
    )
    starts = {}
    for probe_id, instant in (
        Reading.objects.using(alias)
        .values("probe_id")
        .annotate(first=Min("measured_at"))
        .values_list("probe_id", "first")
    ):
        starts[probe_id] = instant
    for probe_id, instant in (
        Bucket.objects.using(alias)
        .values("probe_id")
        .annotate(first=Min("period_start"))
        .values_list("probe_id", "first")
    ):
        if probe_id not in starts or instant < starts[probe_id]:
            starts[probe_id] = instant

    now = timezone.now()
    rows = []
    for probe_id, zone_id in (
        Probe.objects.using(alias)
        .values_list("pk", "thermal_zone_id")
        .iterator(chunk_size=2000)
    ):
        if probe_id in existing_probe_ids:
            continue
        rows.append(
            Assignment(
                probe_id=probe_id,
                thermal_zone_id=zone_id,
                valid_from=starts.get(probe_id, now),
                inferred=True,
            )
        )
        if len(rows) == 2000:
            Assignment.objects.using(alias).bulk_create(rows, batch_size=2000)
            rows.clear()
    if rows:
        Assignment.objects.using(alias).bulk_create(rows, batch_size=2000)


def unbackfill(apps, schema_editor):
    Assignment = apps.get_model("measurements", "ProbeLocationAssignment")
    alias = schema_editor.connection.alias
    if Assignment.objects.using(alias).exclude(inferred=True).exists():
        raise IrreversibleError(
            "Real probe-location assignments exist; refusing to remove assignment history."
        )
    Assignment.objects.using(alias).filter(inferred=True).delete()


class Migration(migrations.Migration):
    dependencies = [("measurements", "0021_probe_location_assignment_schema")]
    operations = [migrations.RunPython(backfill, unbackfill)]
