from datetime import date
from importlib import import_module
from unittest import skipUnless
from uuid import uuid4

from django.apps import apps as django_apps
from django.core.management import call_command
from django.db import IntegrityError, connection, migrations, transaction
from django.db.migrations.exceptions import IrreversibleError
from django.db.migrations.loader import MigrationLoader
from django.db.migrations.recorder import MigrationRecorder
from django.test import SimpleTestCase, TransactionTestCase
from django.utils import timezone

from config import rollback_preflight
from config.disposable_postgres import DisposablePostgresFlushMixin
from config.migration_test_utils import MigrationExecutor, historical_targets


BEFORE = ("cultures", "0019_global_box_identity")
AFTER = ("cultures", "0020_box_donation_proposal")
STEPS_BEFORE = ("cultures", "0036_box_transferred_status")
STEPS_AFTER = ("cultures", "0037_box_donation_proposal_steps")
STEPS_MIGRATION = import_module(
    "apps.cultures.migrations.0037_box_donation_proposal_steps"
)


class BoxDonationMigrationGraphTests(SimpleTestCase):
    def test_migration_is_additive_without_data_operations(self):
        migration = MigrationLoader(None).disk_migrations[AFTER]
        self.assertIn(BEFORE, migration.dependencies)
        created = {
            op.name
            for op in migration.operations
            if isinstance(op, migrations.CreateModel)
        }
        self.assertEqual(created, {"BoxDonationProposal"})
        others = [
            op
            for op in migration.operations
            if not isinstance(op, migrations.CreateModel)
        ]
        # Only a reverse guard: no Box/identity field change, no SQL, no backfill.
        self.assertEqual(len(others), 1)
        self.assertIsInstance(others[0], migrations.RunPython)
        self.assertIs(others[0].code, migrations.RunPython.noop)


class BoxDonationMigrationTests(TransactionTestCase):
    def setUp(self):
        super().setUp()
        executor = MigrationExecutor(connection)
        self.latest = executor.loader.graph.leaf_nodes()
        executor.migrate(self.latest)
        self.addCleanup(lambda: MigrationExecutor(connection).migrate(self.latest))

    def migrate_to(self, cultures):
        targets = historical_targets(MigrationLoader(None), {"cultures"}, [cultures])
        executor = MigrationExecutor(connection)
        executor.migrate(targets)
        return MigrationExecutor(connection).loader.project_state(targets).apps

    def rows(self, apps):
        Organization = apps.get_model("organizations", "Organization")
        source = Organization.objects.create(name="Legacy donor", slug="legacy-don-a")
        destination = Organization.objects.create(
            name="Legacy receiver", slug="legacy-don-b"
        )
        species = apps.get_model("taxonomy", "Species").objects.create(
            scientific_name="Legacy don species"
        )
        strain = apps.get_model("taxonomy", "Strain").objects.create(
            species=species,
            organization=source,
            code="LEG-DON",
        )
        box = apps.get_model("cultures", "Box").objects.create(
            organization=source,
            strain=strain,
            global_code="LEG-DON.1",
            box_number="1",
            status="active",
            entered_on=date(2020, 1, 1),
        )
        apps.get_model("measurements", "BiologicalMeasurement").objects.create(
            box=box,
            measured_on=date(2020, 1, 6),
            week_start=date(2020, 1, 6),
            polyp_count=0,
        )
        identity = apps.get_model("cultures", "GlobalBoxIdentity").objects.create(
            global_box_id=uuid4()
        )
        episode = apps.get_model("cultures", "BoxOwnershipEpisode").objects.create(
            identity=identity,
            sequence=1,
            organization_id=source.pk,
            local_box_id=box.pk,
        )
        return source, destination, box, identity, episode

    def snapshot(self, apps):
        labels = [
            ("cultures", "Box"),
            ("measurements", "BiologicalMeasurement"),
            ("cultures", "GlobalBoxIdentity"),
            ("cultures", "BoxOwnershipEpisode"),
            ("organizations", "Organization"),
        ]
        return {
            label: list(apps.get_model(*label).objects.order_by("pk").values())
            for label in labels
        }

    def test_upgrade_preserves_rows_and_creates_no_proposal(self):
        old_apps = self.migrate_to(BEFORE)
        self.rows(old_apps)
        before = self.snapshot(old_apps)
        new_apps = self.migrate_to(AFTER)
        self.assertEqual(self.snapshot(new_apps), before)
        self.assertFalse(
            new_apps.get_model("cultures", "BoxDonationProposal").objects.exists()
        )
        restored = self.migrate_to(BEFORE)
        self.assertEqual(self.snapshot(restored), before)
        self.assertNotIn(AFTER, MigrationRecorder(connection).applied_migrations())

    def test_reverse_refuses_to_drop_recorded_proposals(self):
        old_apps = self.migrate_to(BEFORE)
        source, destination, box, identity, episode = self.rows(old_apps)
        new_apps = self.migrate_to(AFTER)
        user = new_apps.get_model("auth", "User").objects.create(
            username="legacy-don-admin", email="legacy-don-admin@example.test"
        )
        Proposal = new_apps.get_model("cultures", "BoxDonationProposal")
        now = timezone.now()
        Proposal.objects.create(
            source_organization_id=source.pk,
            destination_organization_id=destination.pk,
            source_box_id=box.pk,
            identity_id=identity.pk,
            source_episode_id=episode.pk,
            source_ownership_sequence=1,
            source_institution_name="Legacy donor",
            destination_institution_name="Legacy receiver",
            source_box_code="LEG-DON.1",
            source_strain_code="LEG-DON",
            species_scientific_name="Legacy don species",
            global_strain_id=uuid4(),
            history_verified_by_id=user.pk,
            history_verified_at=now,
            history_snapshot_version="1.0",
            history_sha256="0" * 64,
            source_polyp_state_revision=1,
            created_by_id=user.pk,
            created_at=now,
            request_id=uuid4(),
            request_fingerprint="0" * 64,
        )
        with self.assertRaisesMessage(RuntimeError, "Refusing to drop"):
            self.migrate_to(BEFORE)
        self.assertIn(AFTER, MigrationRecorder(connection).applied_migrations())
        self.assertEqual(Proposal.objects.count(), 1)


class BoxDonationStepsMigrationTests(DisposablePostgresFlushMixin, TransactionTestCase):
    """Verify migration 0037 forward compatibility, constraints, and guarded rollback."""

    def setUp(self):
        super().setUp()
        self.addCleanup(rollback_preflight.release_registry_lock, connection.alias)
        latest = MigrationExecutor(connection).loader.graph.leaf_nodes()
        self.addCleanup(lambda: MigrationExecutor(connection).migrate(latest))

    def migrate_to(self, target):
        executor = MigrationExecutor(connection)
        targets = historical_targets(executor.loader, {"cultures"}, [target])
        executor.migrate(targets)
        return MigrationExecutor(connection).loader.project_state(targets).apps

    def fixture(self, apps):
        Organization = apps.get_model("organizations", "Organization")
        source = Organization.objects.create(name="Steps donor", slug="steps-don-a")
        destination = Organization.objects.create(
            name="Steps receiver", slug="steps-don-b"
        )
        species = apps.get_model("taxonomy", "Species").objects.create(
            scientific_name="Aurelia steps"
        )
        strain = apps.get_model("taxonomy", "Strain").objects.create(
            species=species, organization=source, code="STP-DON-1"
        )
        box = apps.get_model("cultures", "Box").objects.create(
            organization=source,
            strain=strain,
            global_code="STP-DON-1.001",
            box_number="001",
            status="active",
            entered_on=date(2026, 1, 1),
        )
        identity = apps.get_model("cultures", "GlobalBoxIdentity").objects.create(
            global_box_id=uuid4()
        )
        episode = apps.get_model("cultures", "BoxOwnershipEpisode").objects.create(
            identity=identity,
            sequence=1,
            organization_id=source.pk,
            local_box_id=box.pk,
        )
        user = apps.get_model("auth", "User").objects.create(
            username="steps-don-admin", email="steps-don-admin@example.test"
        )
        return source, destination, box, identity, episode, user

    def base_proposal_kwargs(self, source, destination, box, identity, episode, user):
        now = timezone.now()
        return {
            "source_organization_id": source.pk,
            "destination_organization_id": destination.pk,
            "source_box_id": box.pk,
            "identity_id": identity.pk,
            "source_episode_id": episode.pk,
            "source_ownership_sequence": 1,
            "source_institution_name": source.name,
            "destination_institution_name": destination.name,
            "source_box_code": box.global_code,
            "source_strain_code": "STP-DON-1",
            "species_scientific_name": "Aurelia steps",
            "global_strain_id": uuid4(),
            "history_verified_by_id": user.pk,
            "history_verified_at": now,
            "history_snapshot_version": "1.0",
            "history_sha256": "0" * 64,
            "source_polyp_state_revision": 1,
            "created_by_id": user.pk,
            "created_at": now,
            "request_id": uuid4(),
            "request_fingerprint": "0" * 64,
        }

    def test_forward_keeps_existing_rows_running_code_compatible_and_guards_reverse(
        self,
    ):
        old_apps = self.migrate_to(STEPS_BEFORE)
        source, destination, box, identity, episode, user = self.fixture(old_apps)
        OldProposal = old_apps.get_model("cultures", "BoxDonationProposal")
        existing = OldProposal.objects.create(
            **self.base_proposal_kwargs(
                source, destination, box, identity, episode, user
            )
        )

        new_apps = self.migrate_to(STEPS_AFTER)
        Proposal = new_apps.get_model("cultures", "BoxDonationProposal")
        Receipt = new_apps.get_model("cultures", "BoxDonationTransitionReceipt")
        upgraded = Proposal.objects.get(pk=existing.pk)
        self.assertEqual(upgraded.state, "pending")
        self.assertIsNone(upgraded.handover_mode)
        self.assertIsNone(upgraded.handed_over_on)

        # Running-code compatibility: cancelling without touching any new column
        # and inserting a new pending row without supplying new columns both work.
        now = timezone.now()
        Proposal.objects.filter(pk=existing.pk).update(
            state="cancelled", revision=2, cancelled_by_id=user.pk, cancelled_at=now
        )
        legacy_insert = Proposal.objects.create(
            **self.base_proposal_kwargs(
                source, destination, box, identity, episode, user
            )
        )
        self.assertEqual(legacy_insert.state, "pending")
        self.assertIsNone(legacy_insert.handover_mode)

        # New constraints enforce single open proposal across accepted/given/shipped.
        Proposal.objects.filter(pk=legacy_insert.pk).update(
            state="accepted", revision=2, accepted_by_id=user.pk, accepted_at=now
        )
        with self.assertRaises(IntegrityError), transaction.atomic():
            Proposal.objects.create(
                **self.base_proposal_kwargs(
                    source, destination, box, identity, episode, user
                )
            )

        # Rollback is refused while a proposal holds step data.
        with self.assertRaisesRegex(IrreversibleError, "Retain migration 0037"):
            self.migrate_to(STEPS_BEFORE)
        with self.assertRaisesRegex(IrreversibleError, "Retain migration 0037"):
            call_command("migrate", *STEPS_BEFORE, verbosity=0, interactive=False)
        self.assertIn(
            STEPS_AFTER, MigrationExecutor(connection).loader.applied_migrations
        )

        # Rollback is also refused while a transition receipt exists.
        Proposal.objects.filter(pk=legacy_insert.pk).update(
            state="pending", revision=1, accepted_by_id=None, accepted_at=None
        )
        receipt = Receipt.objects.create(
            proposal_id=legacy_insert.pk,
            organization_id=source.pk,
            actor_id=user.pk,
            action="accept",
            request_id=uuid4(),
            request_fingerprint="1" * 64,
            resulting_state="accepted",
            resulting_revision=2,
        )
        with self.assertRaisesRegex(IrreversibleError, "Retain migration 0037"):
            self.migrate_to(STEPS_BEFORE)

        # Once no step data or receipt exists, rollback restores 0036 cleanly.
        Receipt.objects.filter(pk=receipt.pk).delete()
        restored = self.migrate_to(STEPS_BEFORE)
        self.assertNotIn(
            STEPS_AFTER, MigrationExecutor(connection).loader.applied_migrations
        )
        self.assertEqual(
            restored.get_model("cultures", "BoxDonationProposal").objects.count(), 2
        )


@skipUnless(
    connection.vendor == "postgresql", "Requires PostgreSQL isolation and table locks"
)
class BoxDonationStepsRollbackGuardPostgresTests(
    DisposablePostgresFlushMixin, TransactionTestCase
):
    def guard(self):
        with connection.schema_editor(atomic=False) as editor:
            STEPS_MIGRATION.refuse_donation_steps_loss(django_apps, editor)

    def test_guard_requires_an_atomic_read_committed_migration(self):
        with self.assertRaisesRegex(IrreversibleError, "requires an atomic migration"):
            self.guard()
        with (
            self.assertRaisesRegex(IrreversibleError, "requires READ COMMITTED"),
            transaction.atomic(),
        ):
            with connection.cursor() as cursor:
                cursor.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
            self.guard()
