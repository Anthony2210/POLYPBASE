"""Extend BoxDonationProposal with workflow steps and add transition receipts.

Additive schema change compatible with the running code: every new column on
``BoxDonationProposal`` is nullable, existing ``pending`` and ``cancelled``
rows satisfy the updated constraints unchanged, and no existing row is written.

Rollback is refused while any proposal uses a new state or new field, or while
any transition receipt exists. ``config.rollback_preflight`` runs the same
guard before any migration of a plan is unapplied.
"""

import django.db.models.deletion
import django.utils.timezone
from django.conf import settings
from django.db import migrations, models
from django.db.migrations.exceptions import IrreversibleError


def refuse_donation_steps_loss(apps, schema_editor):
    """Allow rollback only when no proposal step data or receipt exists."""
    connection = schema_editor.connection
    Proposal = apps.get_model("cultures", "BoxDonationProposal")
    Receipt = apps.get_model("cultures", "BoxDonationTransitionReceipt")
    if connection.vendor == "postgresql":
        if not connection.in_atomic_block:
            raise IrreversibleError(
                "Donation steps rollback requires an atomic migration."
            )
        with connection.cursor() as cursor:
            cursor.execute("SHOW transaction_isolation")
            if cursor.fetchone()[0] != "read committed":
                raise IrreversibleError(
                    "Donation steps rollback requires READ COMMITTED isolation."
                )
            for model in (Proposal, Receipt):
                table = connection.ops.quote_name(model._meta.db_table)
                cursor.execute(f"LOCK TABLE {table} IN ACCESS EXCLUSIVE MODE NOWAIT")

    proposals = Proposal._base_manager.using(connection.alias).filter(
        ~models.Q(state__in=("pending", "cancelled"))
        | models.Q(handover_mode__isnull=False)
        | models.Q(source_movement_history_revision__isnull=False)
        | models.Q(accepted_by__isnull=False)
        | models.Q(accepted_at__isnull=False)
        | models.Q(handed_over_by__isnull=False)
        | models.Q(handed_over_at__isnull=False)
        | models.Q(handed_over_on__isnull=False)
        | models.Q(refused_by__isnull=False)
        | models.Q(refused_at__isnull=False)
        | models.Q(not_received_by__isnull=False)
        | models.Q(not_received_at__isnull=False)
    )
    proposal_count = proposals.count()
    receipt_count = Receipt._base_manager.using(connection.alias).count()
    if proposal_count or receipt_count:
        raise IrreversibleError(
            f"Rollback would drop donation step data ({proposal_count} proposal(s), "
            f"{receipt_count} transition receipt(s)). Retain migration 0037."
        )


class Migration(migrations.Migration):
    dependencies = [
        ("cultures", "0036_box_transferred_status"),
        ("organizations", "0004_organization_time_zone"),
        migrations.swappable_dependency(settings.AUTH_USER_MODEL),
    ]

    operations = [
        migrations.CreateModel(
            name="BoxDonationTransitionReceipt",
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
                ("action", models.CharField(editable=False, max_length=32)),
                ("request_id", models.UUIDField(editable=False)),
                (
                    "request_fingerprint",
                    models.CharField(editable=False, max_length=64),
                ),
                (
                    "resulting_state",
                    models.CharField(
                        choices=[
                            ("pending", "Pending"),
                            ("accepted", "Accepted"),
                            ("given", "Given"),
                            ("shipped", "Shipped"),
                            ("refused", "Refused"),
                            ("cancelled", "Cancelled"),
                            ("not_received", "Not Received"),
                        ],
                        editable=False,
                        max_length=20,
                    ),
                ),
                ("resulting_revision", models.PositiveIntegerField(editable=False)),
                (
                    "created_at",
                    models.DateTimeField(
                        default=django.utils.timezone.now, editable=False
                    ),
                ),
                (
                    "actor",
                    models.ForeignKey(
                        editable=False,
                        on_delete=django.db.models.deletion.PROTECT,
                        related_name="box_donation_transition_receipts",
                        to=settings.AUTH_USER_MODEL,
                    ),
                ),
                (
                    "organization",
                    models.ForeignKey(
                        editable=False,
                        on_delete=django.db.models.deletion.PROTECT,
                        related_name="box_donation_transition_receipts",
                        to="organizations.organization",
                    ),
                ),
                (
                    "proposal",
                    models.ForeignKey(
                        editable=False,
                        on_delete=django.db.models.deletion.PROTECT,
                        related_name="transition_receipts",
                        to="cultures.boxdonationproposal",
                    ),
                ),
            ],
        ),
        migrations.AddConstraint(
            model_name="boxdonationtransitionreceipt",
            constraint=models.UniqueConstraint(
                fields=("organization", "actor", "request_id"),
                name="box_donation_transition_request_unique",
            ),
        ),
        migrations.AddConstraint(
            model_name="boxdonationtransitionreceipt",
            constraint=models.CheckConstraint(
                condition=models.Q(("resulting_revision__gte", 2)),
                name="box_donation_transition_revision_ge_2",
            ),
        ),
        migrations.AddField(
            model_name="boxdonationproposal",
            name="accepted_at",
            field=models.DateTimeField(blank=True, editable=False, null=True),
        ),
        migrations.AddField(
            model_name="boxdonationproposal",
            name="accepted_by",
            field=models.ForeignKey(
                blank=True,
                editable=False,
                null=True,
                on_delete=django.db.models.deletion.PROTECT,
                related_name="accepted_box_donation_proposals",
                to=settings.AUTH_USER_MODEL,
            ),
        ),
        migrations.AddField(
            model_name="boxdonationproposal",
            name="handed_over_at",
            field=models.DateTimeField(blank=True, editable=False, null=True),
        ),
        migrations.AddField(
            model_name="boxdonationproposal",
            name="handed_over_by",
            field=models.ForeignKey(
                blank=True,
                editable=False,
                null=True,
                on_delete=django.db.models.deletion.PROTECT,
                related_name="handed_over_box_donation_proposals",
                to=settings.AUTH_USER_MODEL,
            ),
        ),
        migrations.AddField(
            model_name="boxdonationproposal",
            name="handed_over_on",
            field=models.DateField(blank=True, editable=False, null=True),
        ),
        migrations.AddField(
            model_name="boxdonationproposal",
            name="handover_mode",
            field=models.CharField(
                blank=True,
                choices=[("in_person", "In Person"), ("shipped", "Shipped")],
                editable=False,
                max_length=20,
                null=True,
            ),
        ),
        migrations.AddField(
            model_name="boxdonationproposal",
            name="not_received_at",
            field=models.DateTimeField(blank=True, editable=False, null=True),
        ),
        migrations.AddField(
            model_name="boxdonationproposal",
            name="not_received_by",
            field=models.ForeignKey(
                blank=True,
                editable=False,
                null=True,
                on_delete=django.db.models.deletion.PROTECT,
                related_name="not_received_box_donation_proposals",
                to=settings.AUTH_USER_MODEL,
            ),
        ),
        migrations.AddField(
            model_name="boxdonationproposal",
            name="refused_at",
            field=models.DateTimeField(blank=True, editable=False, null=True),
        ),
        migrations.AddField(
            model_name="boxdonationproposal",
            name="refused_by",
            field=models.ForeignKey(
                blank=True,
                editable=False,
                null=True,
                on_delete=django.db.models.deletion.PROTECT,
                related_name="refused_box_donation_proposals",
                to=settings.AUTH_USER_MODEL,
            ),
        ),
        migrations.AddField(
            model_name="boxdonationproposal",
            name="source_movement_history_revision",
            field=models.BigIntegerField(blank=True, editable=False, null=True),
        ),
        migrations.AlterField(
            model_name="boxdonationproposal",
            name="state",
            field=models.CharField(
                choices=[
                    ("pending", "Pending"),
                    ("accepted", "Accepted"),
                    ("given", "Given"),
                    ("shipped", "Shipped"),
                    ("refused", "Refused"),
                    ("cancelled", "Cancelled"),
                    ("not_received", "Not Received"),
                ],
                default="pending",
                editable=False,
                max_length=20,
            ),
        ),
        # Add the wider open-state unique constraint before dropping the narrower one.
        migrations.AddConstraint(
            model_name="boxdonationproposal",
            constraint=models.UniqueConstraint(
                condition=models.Q(
                    ("state__in", ("pending", "accepted", "given", "shipped"))
                ),
                fields=("identity",),
                name="box_donation_single_open",
            ),
        ),
        migrations.RemoveConstraint(
            model_name="boxdonationproposal",
            name="box_donation_single_pending",
        ),
        migrations.RemoveConstraint(
            model_name="boxdonationproposal",
            name="box_donation_coherent_state",
        ),
        migrations.AddConstraint(
            model_name="boxdonationproposal",
            constraint=models.CheckConstraint(
                condition=models.Q(
                    ("handover_mode__isnull", True),
                    ("handover_mode__in", ("in_person", "shipped")),
                    _connector="OR",
                ),
                name="box_donation_valid_handover_mode",
            ),
        ),
        migrations.AddConstraint(
            model_name="boxdonationproposal",
            constraint=models.CheckConstraint(
                condition=models.Q(
                    models.Q(
                        ("accepted_at__isnull", True),
                        ("accepted_by__isnull", True),
                        ("cancelled_at__isnull", True),
                        ("cancelled_by__isnull", True),
                        ("handed_over_at__isnull", True),
                        ("handed_over_by__isnull", True),
                        ("handed_over_on__isnull", True),
                        ("not_received_at__isnull", True),
                        ("not_received_by__isnull", True),
                        ("refused_at__isnull", True),
                        ("refused_by__isnull", True),
                        ("state", "pending"),
                    ),
                    models.Q(
                        ("accepted_at__isnull", False),
                        ("accepted_by__isnull", False),
                        ("cancelled_at__isnull", True),
                        ("cancelled_by__isnull", True),
                        ("handed_over_at__isnull", True),
                        ("handed_over_by__isnull", True),
                        ("handed_over_on__isnull", True),
                        ("not_received_at__isnull", True),
                        ("not_received_by__isnull", True),
                        ("refused_at__isnull", True),
                        ("refused_by__isnull", True),
                        ("revision__gte", 2),
                        ("state", "accepted"),
                    ),
                    models.Q(
                        ("accepted_at__isnull", False),
                        ("accepted_by__isnull", False),
                        ("cancelled_at__isnull", True),
                        ("cancelled_by__isnull", True),
                        ("handed_over_at__isnull", False),
                        ("handed_over_by__isnull", False),
                        ("handed_over_on__isnull", False),
                        ("handover_mode", "in_person"),
                        ("not_received_at__isnull", True),
                        ("not_received_by__isnull", True),
                        ("refused_at__isnull", True),
                        ("refused_by__isnull", True),
                        ("revision__gte", 3),
                        ("state", "given"),
                    ),
                    models.Q(
                        ("accepted_at__isnull", False),
                        ("accepted_by__isnull", False),
                        ("cancelled_at__isnull", True),
                        ("cancelled_by__isnull", True),
                        ("handed_over_at__isnull", False),
                        ("handed_over_by__isnull", False),
                        ("handed_over_on__isnull", False),
                        ("handover_mode", "shipped"),
                        ("not_received_at__isnull", True),
                        ("not_received_by__isnull", True),
                        ("refused_at__isnull", True),
                        ("refused_by__isnull", True),
                        ("revision__gte", 3),
                        ("state", "shipped"),
                    ),
                    models.Q(
                        ("cancelled_at__isnull", True),
                        ("cancelled_by__isnull", True),
                        ("handed_over_at__isnull", True),
                        ("handed_over_by__isnull", True),
                        ("handed_over_on__isnull", True),
                        ("not_received_at__isnull", True),
                        ("not_received_by__isnull", True),
                        ("refused_at__isnull", False),
                        ("refused_by__isnull", False),
                        ("revision__gte", 2),
                        ("state", "refused"),
                        models.Q(
                            models.Q(
                                ("accepted_at__isnull", True),
                                ("accepted_by__isnull", True),
                            ),
                            models.Q(
                                ("accepted_at__isnull", False),
                                ("accepted_by__isnull", False),
                            ),
                            _connector="OR",
                        ),
                    ),
                    models.Q(
                        ("cancelled_at__isnull", False),
                        ("cancelled_by__isnull", False),
                        ("not_received_at__isnull", True),
                        ("not_received_by__isnull", True),
                        ("refused_at__isnull", True),
                        ("refused_by__isnull", True),
                        ("revision__gte", 2),
                        ("state", "cancelled"),
                        models.Q(
                            models.Q(
                                ("accepted_at__isnull", True),
                                ("accepted_by__isnull", True),
                                ("handed_over_at__isnull", True),
                                ("handed_over_by__isnull", True),
                                ("handed_over_on__isnull", True),
                            ),
                            models.Q(
                                ("accepted_at__isnull", False),
                                ("accepted_by__isnull", False),
                                ("handed_over_at__isnull", True),
                                ("handed_over_by__isnull", True),
                                ("handed_over_on__isnull", True),
                            ),
                            models.Q(
                                ("accepted_at__isnull", False),
                                ("accepted_by__isnull", False),
                                ("handed_over_at__isnull", False),
                                ("handed_over_by__isnull", False),
                                ("handed_over_on__isnull", False),
                                ("handover_mode__isnull", False),
                            ),
                            _connector="OR",
                        ),
                    ),
                    models.Q(
                        ("accepted_at__isnull", False),
                        ("accepted_by__isnull", False),
                        ("cancelled_at__isnull", True),
                        ("cancelled_by__isnull", True),
                        ("handed_over_at__isnull", False),
                        ("handed_over_by__isnull", False),
                        ("handed_over_on__isnull", False),
                        ("handover_mode__isnull", False),
                        ("not_received_at__isnull", False),
                        ("not_received_by__isnull", False),
                        ("refused_at__isnull", True),
                        ("refused_by__isnull", True),
                        ("revision__gte", 4),
                        ("state", "not_received"),
                    ),
                    _connector="OR",
                ),
                name="box_donation_coherent_state",
            ),
        ),
        # Last operation, so its reverse runs before any constraint or column drops.
        migrations.RunPython(migrations.RunPython.noop, refuse_donation_steps_loss),
    ]
