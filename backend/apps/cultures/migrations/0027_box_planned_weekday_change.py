"""Add the dated planned weekday history and backfill the current values.

Each box with a planned weekday gets one row with a NULL effective_at: its
current day is assumed to have applied in the past (DM-026). Boxes are not
written. The backfill is idempotent. Rollback is refused once a dated change
exists; config.rollback_preflight runs the same guard first.
"""

import django.db.models.deletion
from django.db import migrations, models
from django.db.migrations.exceptions import IrreversibleError


BACKFILL_BATCH_SIZE = 1000


def backfill_initial_weekdays(apps, schema_editor):
    """Record each current planned weekday as in force since the beginning.

    Idempotent: a box that already has its initial row is skipped, so a rerun
    after a partial failure inserts only the missing rows. No Box is changed.
    """
    alias = schema_editor.connection.alias
    Box = apps.get_model("cultures", "Box")
    Change = apps.get_model("cultures", "BoxPlannedWeekdayChange")
    initial = Change.objects.using(alias).filter(effective_at__isnull=True)
    pending = (
        Box.objects.using(alias)
        .filter(planned_weekday__isnull=False)
        .exclude(pk__in=initial.values("box_id"))
        .order_by("pk")
        .values_list("pk", "planned_weekday")
    )
    last_pk = 0
    # Keyset batches: memory stays bounded by BACKFILL_BATCH_SIZE rows.
    while batch := list(pending.filter(pk__gt=last_pk)[:BACKFILL_BATCH_SIZE]):
        Change.objects.using(alias).bulk_create(
            Change(box_id=pk, previous_weekday=None, planned_weekday=day)
            for pk, day in batch
        )
        last_pk = batch[-1][0]


def refuse_history_loss(apps, schema_editor):
    """Allow rollback only while the table holds nothing but backfilled rows.

    Backfilled rows repeat Box.planned_weekday and can be dropped; a dated row
    is a real change whose past effect the current value cannot rebuild.
    """
    connection = schema_editor.connection
    Change = apps.get_model("cultures", "BoxPlannedWeekdayChange")
    if connection.vendor == "postgresql":
        if not connection.in_atomic_block:
            raise IrreversibleError(
                "Planned weekday history rollback requires an atomic migration."
            )
        with connection.cursor() as cursor:
            table = connection.ops.quote_name(Change._meta.db_table)
            cursor.execute(f"LOCK TABLE {table} IN ACCESS EXCLUSIVE MODE NOWAIT")
    count = (
        Change.objects.using(connection.alias)
        .filter(effective_at__isnull=False)
        .count()
    )
    if count:
        raise IrreversibleError(
            f"Rollback would discard {count} dated planned weekday change(s). "
            "Retain migration 0027."
        )


class Migration(migrations.Migration):
    dependencies = [
        ("cultures", "0026_box_planned_weekday"),
    ]

    operations = [
        migrations.CreateModel(
            name="BoxPlannedWeekdayChange",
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
                (
                    "previous_weekday",
                    models.PositiveSmallIntegerField(blank=True, null=True),
                ),
                (
                    "planned_weekday",
                    models.PositiveSmallIntegerField(blank=True, null=True),
                ),
                ("effective_at", models.DateTimeField(blank=True, null=True)),
                (
                    "box",
                    models.ForeignKey(
                        on_delete=django.db.models.deletion.CASCADE,
                        related_name="planned_weekday_changes",
                        to="cultures.box",
                    ),
                ),
            ],
            options={
                "indexes": [
                    models.Index(
                        fields=["box", "effective_at"],
                        name="cultures_bo_box_id_041f16_idx",
                    )
                ],
                "constraints": [
                    models.CheckConstraint(
                        condition=models.Q(
                            models.Q(
                                ("previous_weekday__isnull", True),
                                ("previous_weekday__in", [1, 2, 3, 4, 5, 6, 7]),
                                _connector="OR",
                            ),
                            models.Q(
                                ("planned_weekday__isnull", True),
                                ("planned_weekday__in", [1, 2, 3, 4, 5, 6, 7]),
                                _connector="OR",
                            ),
                        ),
                        name="box_planned_weekday_change_iso_range",
                    ),
                    models.UniqueConstraint(
                        condition=models.Q(("effective_at__isnull", True)),
                        fields=("box",),
                        name="unique_initial_planned_weekday_per_box",
                    ),
                ],
            },
        ),
        migrations.RunPython(backfill_initial_weekdays, refuse_history_loss),
    ]
