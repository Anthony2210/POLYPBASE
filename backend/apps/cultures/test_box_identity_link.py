"""Link between donation identities and operational Global IDs (0028/0029).

Fixture names and codes are synthetic; no real aquarium data.
"""

from concurrent.futures import ThreadPoolExecutor
from datetime import date
from importlib import import_module
from io import StringIO
import json
import threading
from unittest import skipUnless
from uuid import uuid4

from django.core.management import call_command
from django.db import IntegrityError, connection, connections, transaction
from django.db.migrations.loader import MigrationLoader
from django.test import TestCase, TransactionTestCase
from django.urls import reverse
from django.utils import timezone
from rest_framework.exceptions import ValidationError

from apps.audit.models import AuditLog
from apps.organizations.models import Organization
from apps.taxonomy.models import Species, Strain
from config.disposable_postgres import DisposablePostgresFlushMixin
from config.migration_test_utils import MigrationExecutor, historical_targets

from .box_ownership import enroll_origin_box, verify_ownership_chain
from .data_health import check_unlinked_box_identity
from .models import (
    Box,
    BoxGlobalIdentity,
    BoxOwnershipEpisode,
    GlobalBoxIdentity,
    new_box_global_identity,
)
from .test_box_donation import DonationTestCase

BASELINE = ("cultures", "0027_box_planned_weekday_change")
SCHEMA = ("cultures", "0028_global_box_identity_link")
AFTER = ("cultures", "0029_link_global_box_identities")
Reason = BoxGlobalIdentity.AllocationReason


class IdentityLinkMigrationTests(DisposablePostgresFlushMixin, TransactionTestCase):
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

    def make_cases(self, apps):
        """One chain per backfill case, plus an operational-only Global ID."""
        Organization = apps.get_model("organizations", "Organization")
        BoxGlobalIdentity = apps.get_model("cultures", "BoxGlobalIdentity")
        Chain = apps.get_model("cultures", "GlobalBoxIdentity")
        Episode = apps.get_model("cultures", "BoxOwnershipEpisode")
        PlannedWeekdayChange = apps.get_model("cultures", "BoxPlannedWeekdayChange")
        org_a = Organization.objects.create(name="Link A", slug="link-a")
        org_b = Organization.objects.create(name="Link B", slug="link-b")
        species = apps.get_model("taxonomy", "Species").objects.create(
            scientific_name="Linkia testa"
        )
        strains = {
            org.pk: apps.get_model("taxonomy", "Strain").objects.create(
                species=species,
                organization=org,
                code=f"LNK-{org.slug[-1].upper()}",
            )
            for org in (org_a, org_b)
        }

        def global_id():
            return BoxGlobalIdentity.objects.create(
                global_id=uuid4(),
                allocation_reason="automatic_creation",
            )

        def box(org, number, identity, *, planned_weekday=None):
            return apps.get_model("cultures", "Box").objects.create(
                organization=org,
                strain=strains[org.pk],
                box_number=str(number),
                global_code=f"LNK-{org.slug[-1].upper()}.{number:03d}",
                status="active",
                entered_on=date(2020, 1, 1),
                global_identity=identity,
                planned_weekday=planned_weekday,
            )

        def chain(*boxes):
            identity = Chain.objects.create(global_box_id=uuid4())
            at = timezone.now()
            for sequence, local_box in enumerate(boxes, start=1):
                if sequence > 1:
                    Episode.objects.filter(
                        identity=identity, sequence=sequence - 1
                    ).update(ended_at=at)
                Episode.objects.create(
                    identity=identity,
                    sequence=sequence,
                    organization_id=local_box.organization_id,
                    local_box_id=local_box.pk,
                    started_at=at if sequence > 1 else None,
                    arrival_transfer_id=uuid4() if sequence > 1 else None,
                    arrival_item_id=uuid4() if sequence > 1 else None,
                )
            return identity

        matched_id = global_id()
        shared_id = global_id()
        operational_only = global_id()
        weekday_box = box(org_a, 9, operational_only, planned_weekday=3)
        PlannedWeekdayChange.objects.create(
            box=weekday_box,
            previous_weekday=None,
            planned_weekday=3,
            effective_at=None,
        )
        return {
            "matched": (chain(box(org_a, 1, matched_id)), matched_id),
            "donation_only": (chain(box(org_a, 2, None)), None),
            "orphan": (Chain.objects.create(global_box_id=uuid4()), None),
            # One Global ID claimed by two chains (two institutional rows).
            "ambiguous_shared_a": (chain(box(org_a, 3, shared_id)), shared_id),
            "ambiguous_shared_b": (chain(box(org_b, 3, shared_id)), shared_id),
            # One chain whose representations carry two Global IDs.
            "ambiguous_split": (
                chain(box(org_a, 4, global_id()), box(org_b, 4, global_id())),
                None,
            ),
            "operational_only": (None, operational_only),
        }

    def snapshot(self, apps):
        labels = [
            ("cultures", "Box"),
            ("cultures", "BoxGlobalIdentity"),
            ("cultures", "BoxOwnershipEpisode"),
            ("cultures", "BoxPlannedWeekdayChange"),
            ("organizations", "Organization"),
        ]
        rows = {
            label: list(apps.get_model(*label).objects.order_by("pk").values())
            for label in labels
        }
        rows["chains"] = list(
            apps.get_model("cultures", "GlobalBoxIdentity")
            .objects.order_by("pk")
            .values(
                "pk",
                "global_box_id",
                "created_at",
            )
        )
        return rows

    def links(self, apps):
        return dict(
            apps.get_model("cultures", "GlobalBoxIdentity").objects.values_list(
                "pk", "box_identity_id"
            )
        )

    def test_forward_links_only_unique_matches_and_reverse_only_unlinks(self):
        baseline_apps = self.migrate_to(BASELINE)
        cases = self.make_cases(baseline_apps)
        before = self.snapshot(baseline_apps)

        new_apps = self.migrate_to(AFTER)
        self.assertEqual(
            self.snapshot(new_apps), before
        )  # no UUID rewritten, nothing created or deleted
        matched, matched_id = cases["matched"]
        expected = {chain.pk: None for chain, _ in cases.values() if chain is not None}
        expected[matched.pk] = matched_id.global_id
        self.assertEqual(self.links(new_apps), expected)

        # Running the backfill again changes nothing.
        migration = import_module(
            "apps.cultures.migrations.0029_link_global_box_identities"
        )
        migration.link_identities(new_apps, None)
        self.assertEqual(self.links(new_apps), expected)
        self.assertEqual(self.snapshot(new_apps), before)

        schema_apps = self.migrate_to(SCHEMA)
        self.assertEqual(set(self.links(schema_apps).values()), {None})
        self.assertEqual(self.snapshot(schema_apps), before)
        restored = self.migrate_to(BASELINE)
        self.assertEqual(self.snapshot(restored), before)
        with connection.cursor() as cursor:
            columns = {
                column.name
                for column in connection.introspection.get_table_description(
                    cursor,
                    "cultures_globalboxidentity",
                )
            }
        self.assertNotIn("box_global_id", columns)

        # Forward again after a rollback gives the same deterministic result.
        self.assertEqual(self.links(self.migrate_to(AFTER)), expected)

    def test_backfill_keeps_an_existing_link_and_never_steals_it(self):
        baseline_apps = self.migrate_to(BASELINE)
        cases = self.make_cases(baseline_apps)
        schema_apps = self.migrate_to(SCHEMA)
        Chain = schema_apps.get_model("cultures", "GlobalBoxIdentity")
        orphan, _ = cases["orphan"]
        _matched_chain, matched_id = cases["matched"]
        # A chain already holds the matched Global ID: the backfill must not
        # move it or create a second claim.
        Chain.objects.filter(pk=orphan.pk).update(box_identity=matched_id.global_id)
        migration = import_module(
            "apps.cultures.migrations.0029_link_global_box_identities"
        )
        migration.link_identities(schema_apps, None)
        links = self.links(schema_apps)
        self.assertEqual(links[orphan.pk], matched_id.global_id)
        self.assertIsNone(links[cases["matched"][0].pk])


class IdentityLinkTestCase(TestCase):
    @classmethod
    def setUpTestData(cls):
        cls.org_a = Organization.objects.create(
            name="Link model A", slug="link-model-a"
        )
        cls.org_b = Organization.objects.create(
            name="Link model B", slug="link-model-b"
        )
        species = Species.objects.create(scientific_name="Linkia modela")
        cls.strains = {
            org.pk: Strain.objects.create(
                species=species, organization=org, code=f"LKM-{org.pk}"
            )
            for org in (cls.org_a, cls.org_b)
        }

    def box(self, org, number, global_identity=None):
        return Box.objects.create(
            organization=org,
            strain=self.strains[org.pk],
            box_number=str(number),
            global_code=f"LKM-{org.pk}.{number:03d}",
            global_identity=global_identity,
        )


class IdentityLinkConstraintTests(IdentityLinkTestCase):
    def test_one_global_id_links_at_most_one_chain(self):
        identity = new_box_global_identity(Reason.AUTOMATIC_CREATION)
        GlobalBoxIdentity.objects.create(box_identity=identity)
        with self.assertRaises(IntegrityError), transaction.atomic():
            GlobalBoxIdentity.objects.create(box_identity=identity)

    def test_unlinked_chains_may_coexist(self):
        GlobalBoxIdentity.objects.create()
        GlobalBoxIdentity.objects.create()
        self.assertEqual(
            GlobalBoxIdentity.objects.filter(box_identity__isnull=True).count(), 2
        )

    def test_link_is_set_at_creation_only(self):
        chain = GlobalBoxIdentity.objects.create()
        chain.box_identity = new_box_global_identity(Reason.AUTOMATIC_CREATION)
        with self.assertRaisesMessage(Exception, "immutable"):
            chain.save()
        with self.assertRaisesMessage(Exception, "immutable"):
            GlobalBoxIdentity.objects.filter(pk=chain.pk).update(box_identity=None)

    def test_linked_global_id_cannot_be_deleted(self):
        identity = new_box_global_identity(Reason.AUTOMATIC_CREATION)
        GlobalBoxIdentity.objects.create(box_identity=identity)
        with self.assertRaises(Exception), transaction.atomic():
            BoxGlobalIdentity.objects.filter(pk=identity.pk).delete()
        self.assertTrue(BoxGlobalIdentity.objects.filter(pk=identity.pk).exists())


class EnrollmentLinkTests(IdentityLinkTestCase):
    def test_enrollment_links_the_box_global_id_in_the_same_transaction(self):
        identity = new_box_global_identity(Reason.AUTOMATIC_CREATION)
        box = self.box(self.org_a, 1, identity)
        episode = enroll_origin_box(organization=self.org_a, box=box)
        chain = GlobalBoxIdentity.objects.get(pk=episode.identity_id)
        self.assertEqual(chain.box_identity_id, identity.global_id)
        self.assertNotEqual(chain.global_box_id, identity.global_id)
        self.assertEqual(identity.donation_identity, chain)
        # Idempotent: no second chain, the link is unchanged.
        self.assertEqual(enroll_origin_box(organization=self.org_a, box=box), episode)
        self.assertEqual(GlobalBoxIdentity.objects.count(), 1)

    def test_box_without_global_id_is_refused_and_none_is_allocated(self):
        box = self.box(self.org_a, 2)
        with self.assertRaises(ValidationError) as caught:
            enroll_origin_box(organization=self.org_a, box=box)
        self.assertEqual(
            caught.exception.get_codes(), {"box": "box_global_identity_required"}
        )
        self.assertFalse(GlobalBoxIdentity.objects.exists())
        self.assertFalse(BoxGlobalIdentity.objects.exists())
        box.refresh_from_db()
        self.assertIsNone(box.global_identity_id)

    def test_second_chain_for_the_same_physical_box_is_refused(self):
        identity = new_box_global_identity(Reason.AUTOMATIC_CREATION)
        enroll_origin_box(
            organization=self.org_a, box=self.box(self.org_a, 3, identity)
        )
        sibling = self.box(self.org_b, 3, identity)
        with self.assertRaises(ValidationError) as caught:
            enroll_origin_box(organization=self.org_b, box=sibling)
        self.assertEqual(
            caught.exception.get_codes(), {"box": "box_ownership_conflict"}
        )
        self.assertEqual(GlobalBoxIdentity.objects.count(), 1)
        self.assertFalse(BoxOwnershipEpisode.objects.filter(local_box=sibling).exists())


class DonationLinkTests(DonationTestCase):
    def test_created_proposal_identity_is_linked_to_the_box_global_id(self):
        response = self.create()
        self.assertEqual(response.status_code, 201, response.data)
        chain = BoxOwnershipEpisode.objects.get(local_box=self.box_a).identity
        self.assertEqual(chain.box_identity_id, self.box_a.global_identity_id)

    def test_box_without_global_id_is_refused_without_writes(self):
        box = self.make_box(self.org_a, "DON-AAA-1.070", global_identity=None)
        audits = AuditLog.objects.count()
        preflight = self.preflight(box=box)
        self.assertEqual(preflight.status_code, 409)
        self.assertEqual(preflight.data["code"], "box_global_identity_required")
        created = self.create(data=self.payload(box=box))
        self.assertEqual(created.status_code, 409)
        self.assertEqual(created.data["code"], "box_global_identity_required")
        self.assertFalse(GlobalBoxIdentity.objects.exists())
        self.assertEqual(AuditLog.objects.count(), audits)

    def test_link_grants_no_access_to_another_institution_row(self):
        self.assertEqual(self.create().status_code, 201)
        # Institution C holds its own row of the same physical Box.
        sibling = Box.objects.create(
            organization=self.org_c,
            strain=self.strain_c,
            global_code="DON-CCC-1.050",
            box_number="050",
            global_identity_id=self.box_a.global_identity_id,
        )
        client = self.client_for(self.admin_c, self.org_c)
        resolved = client.get(
            reverse("api_box_global_id_resolve", args=[self.box_a.global_identity_id])
        )
        self.assertEqual(resolved.status_code, 200)
        self.assertEqual(resolved.data["id"], sibling.pk)
        self.assertEqual(client.get(f"/api/boxes/{self.box_a.pk}/").status_code, 404)
        self.assertEqual(
            self.preflight(
                user=self.admin_c, organization=self.org_c, box=self.box_a
            ).status_code,
            404,
        )
        self.assertEqual(
            client.get(reverse("api_box_donation_outgoing")).json()["results"], []
        )


class UnlinkedIdentityHealthTests(IdentityLinkTestCase):
    def test_counts_unlinked_chains_and_active_boxes_without_global_id(self):
        linked = new_box_global_identity(Reason.AUTOMATIC_CREATION)
        enroll_origin_box(organization=self.org_a, box=self.box(self.org_a, 1, linked))
        legacy_a = self.box(self.org_a, 2)
        legacy_b = self.box(self.org_b, 2)
        for box in (legacy_a, legacy_b):
            BoxOwnershipEpisode.objects.create(
                identity=GlobalBoxIdentity.objects.create(),
                sequence=1,
                organization_id=box.organization_id,
                local_box=box,
            )
        GlobalBoxIdentity.objects.create()  # orphan: no institution
        self.box(self.org_b, 3)

        everywhere = check_unlinked_box_identity(organization_id=None, example_limit=10)
        self.assertEqual(everywhere.severity, "warning")
        self.assertEqual(everywhere.count, 3)
        self.assertEqual(everywhere.examples, ())
        self.assertEqual(everywhere.extra, {"active_boxes_without_global_id": 3})
        scoped = check_unlinked_box_identity(
            organization_id=self.org_a.pk, example_limit=10
        )
        self.assertEqual(scoped.count, 1)
        self.assertEqual(scoped.extra, {"active_boxes_without_global_id": 1})


class OwnershipIdentityHealthTests(IdentityLinkTestCase):
    def test_chain_and_health_agree_on_different_and_missing_identities(self):
        def new_identity():
            return new_box_global_identity(Reason.AUTOMATIC_CREATION)

        matching = new_identity()
        cases = (
            (self.org_a, matching, matching, []),
            (self.org_a, None, None, []),
            (self.org_a, new_identity(), new_identity(), ["identity_mismatch"]),
            (self.org_a, new_identity(), None, ["identity_mismatch"]),
            (self.org_b, None, new_identity(), ["identity_mismatch"]),
        )
        for number, (org, chain_identity, box_identity, problems) in enumerate(
            cases, start=1
        ):
            box = self.box(org, number, box_identity)
            Box.objects.filter(pk=box.pk).update(status=Box.Status.INACTIVE)
            # bulk_create bypasses the save guard that now refuses a mismatch:
            # these rows stand for legacy data the health check must report.
            (episode,) = BoxOwnershipEpisode.objects.bulk_create(
                [
                    BoxOwnershipEpisode(
                        identity=GlobalBoxIdentity.objects.create(
                            box_identity=chain_identity
                        ),
                        sequence=1,
                        organization=org,
                        local_box=box,
                    )
                ]
            )
            self.assertEqual(verify_ownership_chain(episode.identity), problems)

        for organization_id, mismatch_count, legacy_count in (
            (None, 3, 2),
            (self.org_a.pk, 2, 2),
            (self.org_b.pk, 1, 0),
        ):
            with self.subTest(organization_id=organization_id):
                output = StringIO()
                call_command(
                    "check_data_health",
                    stdout=output,
                    as_json=True,
                    organization_id=organization_id,
                    examples=1,
                )
                checks = {
                    check["name"]: check
                    for check in json.loads(output.getvalue())["checks"]
                }
                self.assertEqual(checks["identity_mismatch"]["severity"], "warning")
                self.assertEqual(checks["identity_mismatch"]["count"], mismatch_count)
                self.assertEqual(len(checks["identity_mismatch"]["examples"]), 1)
                self.assertEqual(checks["box_without_global_id"]["severity"], "warning")
                self.assertEqual(checks["box_without_global_id"]["count"], legacy_count)


@skipUnless(connection.vendor == "postgresql", "Requires PostgreSQL row locks.")
class EnrollmentLinkPostgresTests(DisposablePostgresFlushMixin, TransactionTestCase):
    def setUp(self):
        self.org_a = Organization.objects.create(name="PG link A", slug="pg-link-a")
        self.org_b = Organization.objects.create(name="PG link B", slug="pg-link-b")
        species = Species.objects.create(scientific_name="PG link species")
        strain = Strain.objects.create(
            species=species, organization=self.org_a, code="PG-LNK"
        )
        identity = new_box_global_identity(Reason.AUTOMATIC_CREATION)
        self.boxes = [
            Box.objects.create(
                organization=org,
                strain=strain,
                global_code=f"PG-LNK.00{n}",
                box_number=f"00{n}",
                global_identity=identity,
            )
            for n, org in enumerate((self.org_a, self.org_b), start=1)
        ]
        self.pool = ThreadPoolExecutor(max_workers=2)
        self.addCleanup(self.pool.shutdown, wait=True)

    def test_concurrent_chains_for_one_physical_box_are_serialized(self):
        barrier = threading.Barrier(2)

        def enroll(box):
            def run():
                try:
                    barrier.wait(20)
                    enroll_origin_box(organization=box.organization, box=box)
                    return "ok"
                except ValidationError as error:
                    return error.get_codes()["box"]
                except IntegrityError:
                    return "integrity_error"
                finally:
                    connections.close_all()

            return run

        outcomes = sorted(
            future.result(20)
            for future in [self.pool.submit(enroll(box)) for box in self.boxes]
        )
        self.assertEqual(outcomes, ["box_ownership_conflict", "ok"])
        self.assertEqual(GlobalBoxIdentity.objects.count(), 1)
        self.assertEqual(BoxOwnershipEpisode.objects.count(), 1)
