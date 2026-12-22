"""Migration 0034: episode rows may reuse a Box row; existing rows are untouched.

Fixture names and codes are synthetic; no real aquarium data.
"""

from datetime import date
from uuid import uuid4

from django.db import connection
from django.db.migrations.loader import MigrationLoader
from django.test import TransactionTestCase
from django.utils import timezone

from config.disposable_postgres import DisposablePostgresFlushMixin
from config.migration_test_utils import MigrationExecutor, historical_targets

BEFORE = ("cultures", "0033_location_block_organization_guard")
AFTER = ("cultures", "0034_ownership_episode_row_reuse")


class EpisodeRowReuseMigrationTests(DisposablePostgresFlushMixin, TransactionTestCase):
    def setUp(self):
        super().setUp()
        executor = MigrationExecutor(connection)
        self.latest = executor.loader.graph.leaf_nodes()
        executor.migrate(self.latest)
        self.addCleanup(lambda: MigrationExecutor(connection).migrate(self.latest))

    def migrate_to(self, cultures):
        targets = historical_targets(MigrationLoader(None), {"cultures"}, [cultures])
        MigrationExecutor(connection).migrate(targets)
        return MigrationExecutor(connection).loader.project_state(targets).apps

    def make_chain(self, apps):
        """A -> B chain on two rows sharing one Global ID, plus an unenrolled box."""
        Organization = apps.get_model("organizations", "Organization")
        GlobalId = apps.get_model("cultures", "BoxGlobalIdentity")
        Box = apps.get_model("cultures", "Box")
        Chain = apps.get_model("cultures", "GlobalBoxIdentity")
        Episode = apps.get_model("cultures", "BoxOwnershipEpisode")
        org_a = Organization.objects.create(name="Reuse A", slug="reuse-a")
        org_b = Organization.objects.create(name="Reuse B", slug="reuse-b")
        species = apps.get_model("taxonomy", "Species").objects.create(
            scientific_name="Reusia testa"
        )
        strain = apps.get_model("taxonomy", "Strain").objects.create(
            species=species, organization=org_a, code="RUS-A"
        )
        shared = GlobalId.objects.create(
            global_id=uuid4(), allocation_reason="automatic_creation"
        )

        def box(org, number, identity):
            return Box.objects.create(
                organization=org,
                strain=strain,
                box_number=str(number),
                global_code=f"RUS-{org.slug[-1].upper()}.{number:03d}",
                status="active",
                entered_on=date(2020, 1, 1),
                global_identity=identity,
            )

        row_a = box(org_a, 1, shared)
        row_b = box(org_b, 1, shared)
        box(org_a, 2, None)
        chain = Chain.objects.create(global_box_id=uuid4(), box_identity=shared)
        at = timezone.now()
        Episode.objects.create(
            identity=chain,
            sequence=1,
            organization=org_a,
            local_box=row_a,
            ended_at=at,
        )
        Episode.objects.create(
            identity=chain,
            sequence=2,
            organization=org_b,
            local_box=row_b,
            started_at=at,
            arrival_transfer_id=uuid4(),
            arrival_item_id=uuid4(),
        )
        return chain, row_a, org_a

    def snapshot(self, apps):
        labels = (
            ("cultures", "Box"),
            ("cultures", "BoxGlobalIdentity"),
            ("cultures", "GlobalBoxIdentity"),
            ("cultures", "BoxOwnershipEpisode"),
        )
        rows = {}
        for label in labels:
            values = list(apps.get_model(*label).objects.order_by("pk").values())
            for row in values:
                row.pop("arrival_proposal_id", None)
            rows[label] = values
        return rows

    def test_forward_and_reverse_keep_every_existing_row(self):
        before_apps = self.migrate_to(BEFORE)
        self.make_chain(before_apps)
        before = self.snapshot(before_apps)

        after_apps = self.migrate_to(AFTER)
        self.assertEqual(self.snapshot(after_apps), before)
        self.assertEqual(
            set(
                after_apps.get_model(
                    "cultures", "BoxOwnershipEpisode"
                ).objects.values_list("arrival_proposal_id", flat=True)
            ),
            {None},
        )
        self.assertEqual(self.snapshot(self.migrate_to(BEFORE)), before)

    def test_reverse_is_refused_once_a_row_is_reused(self):
        before_apps = self.migrate_to(BEFORE)
        chain, row_a, org_a = self.make_chain(before_apps)
        after_apps = self.migrate_to(AFTER)
        Episode = after_apps.get_model("cultures", "BoxOwnershipEpisode")
        at = timezone.now()
        Episode.objects.filter(identity_id=chain.pk, sequence=2).update(ended_at=at)
        Episode.objects.create(
            identity_id=chain.pk,
            sequence=3,
            organization_id=org_a.pk,
            local_box_id=row_a.pk,
            started_at=at,
            arrival_transfer_id=uuid4(),
            arrival_item_id=uuid4(),
        )
        with self.assertRaisesMessage(RuntimeError, "reused Box rows"):
            self.migrate_to(BEFORE)
        self.assertEqual(Episode.objects.filter(local_box_id=row_a.pk).count(), 2)
