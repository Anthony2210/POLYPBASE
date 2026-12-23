"""Per-institution code namespaces: two-institution, migration, and PostgreSQL tests.

Fixture names and codes are synthetic; no real aquarium data.
"""

from concurrent.futures import ThreadPoolExecutor
import csv
from datetime import date
from importlib import import_module
from io import StringIO
from threading import Barrier
from unittest import skipUnless
import uuid

from django.contrib.auth import get_user_model
from django.core.exceptions import ValidationError
from django.db import (
    DatabaseError,
    IntegrityError,
    close_old_connections,
    connection,
    transaction,
)
from django.db.migrations.exceptions import IrreversibleError
from django.db.migrations.loader import MigrationLoader
from django.test import TestCase, TransactionTestCase, override_settings
from django.test.utils import CaptureQueriesContext
from django.urls import reverse
from django.utils import timezone

from apps.accounts.models import OrganizationMembership
from apps.measurements import box_1902_sql
from apps.measurements.models import BiologicalMeasurement
from apps.organizations.models import Organization
from apps.taxonomy.data_health import (
    check_box_global_code_duplicate,
    check_strain_species_code_duplicate,
)
from apps.taxonomy.diagnostics import diagnose_global_strain_identity_state
from apps.taxonomy.institution_strains import create_institution_strain
from apps.taxonomy.models import (
    InstitutionSpecies,
    OrganizationSpeciesCode,
    Species,
    Strain,
)
from apps.taxonomy.species_code_change import plan_species_code_change
from apps.taxonomy.species_code_change_apply import apply_species_code_change
from apps.taxonomy.species_codes import allocate_species_code
from config.disposable_postgres import DisposablePostgresFlushMixin
from config.migration_test_utils import MigrationExecutor, historical_targets

from .automatic_box_creation import create_automatic_box
from .box_aliases import register_box_local_id_alias
from .box_codes import allocate_box_codes
from .models import (
    Box,
    BoxCodeNamespace,
    BoxOwnershipEpisode,
    GlobalBoxIdentity,
    IdentificationTag,
    ThermalZone,
)
from .qr import sync_box_qr_tag
from .services import create_subculture, resolve_current_polyp_state

BEFORE_CULTURES = ("cultures", "0036_box_transferred_status")
AFTER_CULTURES = ("cultures", "0037_per_institution_code_namespaces")
BEFORE_TAXONOMY = ("taxonomy", "0018_strain_revision")
AFTER_TAXONOMY = ("taxonomy", "0019_per_institution_strain_code_namespace")
_ALIAS_MIGRATION = import_module("apps.cultures.migrations.0023_box_local_id_alias")
_NAMESPACE_MIGRATION = import_module(
    "apps.cultures.migrations.0037_per_institution_code_namespaces"
)


@override_settings(SECURE_SSL_REDIRECT=False)
class TwoInstitutionCodeNamespacesTests(TestCase):
    """Two synthetic institutions sharing identical AAA and BBB codes."""

    def setUp(self):
        self.alpha = Organization.objects.create(
            name="Synthetic Lab Alpha", slug="synthetic-lab-alpha"
        )
        self.beta = Organization.objects.create(
            name="Synthetic Lab Beta", slug="synthetic-lab-beta"
        )
        self.user = get_user_model().objects.create_user(
            username="dual-namespace-admin",
            email="dual-namespace-admin@example.test",
            password="secret",
        )
        for org in (self.alpha, self.beta):
            OrganizationMembership.objects.create(
                organization=org,
                user=self.user,
                role=OrganizationMembership.Role.ADMIN,
            )
        self.client.force_login(self.user)
        self.species = Species.objects.create(
            scientific_name="Aurelia synthetica", genus_species_code="AAA"
        )
        self.profiles = {}
        self.zones = {}
        for org, zone_name in ((self.alpha, "Alpha Tank"), (self.beta, "Beta Tank")):
            self.profiles[org.pk] = InstitutionSpecies.objects.create(
                organization=org,
                species=self.species,
                scientific_name=self.species.scientific_name,
            )
            OrganizationSpeciesCode.objects.create(
                organization=org, species=self.species, code="AAA"
            )
            self.zones[org.pk] = ThermalZone.objects.create(
                organization=org,
                name=zone_name,
                zone_type=ThermalZone.ZoneType.CABINET,
                target_temperature_c=15,
            )

    def headers(self, org):
        return {"HTTP_X_ORGANIZATION_ID": str(org.pk)}

    def create_strain(self, org):
        strain, created = create_institution_strain(
            user=self.user,
            organization=org,
            profile_pk=self.profiles[org.pk].pk,
            data={
                "request_id": str(uuid.uuid4()),
                "country": "FR",
                "location_label": f"Bay {org.slug}",
                "bbb_code": "BBB",
            },
        )
        self.assertTrue(created)
        return strain

    def create_box(self, org, strain, *, initial_polyp_count=0):
        box, created = create_automatic_box(
            actor=self.user,
            organization=org,
            data={
                "request_id": str(uuid.uuid4()),
                "strain": strain.pk,
                "thermal_zone": self.zones[org.pk].pk,
                "entered_on": date(2026, 6, 1),
                "initial_polyp_count": initial_polyp_count,
                "notes": f"Initial box for {org.slug}",
            },
        )
        self.assertTrue(created)
        return box

    def test_end_to_end_workflows_with_identical_aaa_and_bbb_codes(self):
        # 1. Strain creation: both institutions get AAA-BBB-1 independently.
        strain_a = self.create_strain(self.alpha)
        strain_b = self.create_strain(self.beta)
        self.assertEqual(strain_a.code, "AAA-BBB-1")
        self.assertEqual(strain_b.code, "AAA-BBB-1")
        self.assertNotEqual(strain_a.pk, strain_b.pk)

        # Same-institution duplicate (organization, species, code) is rejected.
        with self.assertRaises(IntegrityError), transaction.atomic():
            Strain.objects.create(
                organization=self.alpha, species=self.species, code="AAA-BBB-1"
            )
        # Unowned duplicate (species, code) is also rejected while owned rows coexist.
        Strain.objects.create(organization=None, species=self.species, code="AAA-BBB-1")
        with self.assertRaises(IntegrityError), transaction.atomic():
            Strain.objects.create(
                organization=None, species=self.species, code="AAA-BBB-1"
            )

        # 2. Automatic box creation: both get AAA-BBB-1.001, 0 vs empty preserved.
        box_a = self.create_box(self.alpha, strain_a, initial_polyp_count=0)
        box_b = self.create_box(self.beta, strain_b, initial_polyp_count=12)
        self.assertEqual(box_a.global_code, "AAA-BBB-1.001")
        self.assertEqual(box_b.global_code, "AAA-BBB-1.001")
        self.assertNotEqual(box_a.global_identity_id, box_b.global_identity_id)

        meas_a = BiologicalMeasurement.objects.get(box=box_a)
        self.assertEqual(meas_a.polyp_count, 0)
        self.assertIsNone(meas_a.strobila_count)

        # Add a regular measurement for Alpha (0 polyps) and Beta (10 polyps) for export & subculture.
        BiologicalMeasurement.objects.create(
            box=box_a,
            measured_on=date(2026, 6, 3),
            polyp_count=0,
            ephyrae_count=0,
            strobila_count=None,
            user=self.user,
        )
        BiologicalMeasurement.objects.create(
            box=box_b,
            measured_on=date(2026, 6, 3),
            polyp_count=10,
            ephyrae_count=0,
            strobila_count=0,
            user=self.user,
        )

        # 3. Subculture code preview and creation: independent per institution, 0 vs None preserved.
        preview_a = self.client.get(
            reverse("api_box_subculture_code_preview", args=[box_a.pk]),
            {"count": 2},
            **self.headers(self.alpha),
        )
        preview_b = self.client.get(
            reverse("api_box_subculture_code_preview", args=[box_b.pk]),
            {"count": 2},
            **self.headers(self.beta),
        )
        self.assertEqual(preview_a.status_code, 200)
        self.assertEqual(preview_b.status_code, 200)
        self.assertEqual(
            [c["global_code"] for c in preview_a.json()["children"]],
            ["AAA-BBB-1.002", "AAA-BBB-1.003"],
        )
        self.assertEqual(
            [c["global_code"] for c in preview_b.json()["children"]],
            ["AAA-BBB-1.002", "AAA-BBB-1.003"],
        )

        box_a.refresh_from_db()
        box_b.refresh_from_db()
        _, children_a = create_subculture(
            parent_box=box_a,
            user=self.user,
            organization=self.alpha,
            expected_current_state_revision=resolve_current_polyp_state(box_a)[
                "revision"
            ],
            children=[
                {"thermal_zone": self.zones[self.alpha.pk], "allocated_polyps": 0},
                {"thermal_zone": self.zones[self.alpha.pk], "allocated_polyps": None},
            ],
        )
        _, children_b = create_subculture(
            parent_box=box_b,
            user=self.user,
            organization=self.beta,
            expected_current_state_revision=resolve_current_polyp_state(box_b)[
                "revision"
            ],
            children=[
                {"thermal_zone": self.zones[self.beta.pk], "allocated_polyps": 4},
                {"thermal_zone": self.zones[self.beta.pk], "allocated_polyps": 0},
            ],
        )
        self.assertEqual(
            [c.global_code for c in children_a], ["AAA-BBB-1.002", "AAA-BBB-1.003"]
        )
        self.assertEqual(
            [c.global_code for c in children_b], ["AAA-BBB-1.002", "AAA-BBB-1.003"]
        )
        # Child 0 in Alpha has bonus record with polyp_count=0; child 1 has no bonus record.
        self.assertEqual(
            BiologicalMeasurement.objects.get(box=children_a[0]).polyp_count, 0
        )
        self.assertFalse(
            BiologicalMeasurement.objects.filter(box=children_a[1]).exists()
        )

        # 4. Alias registration: identical alias succeeds in both orgs, collides inside one org.
        alias_a = register_box_local_id_alias(
            box=box_a, code="HIST-AAA-1.050", organization_id=self.alpha.pk
        )
        alias_b = register_box_local_id_alias(
            box=box_b, code="HIST-AAA-1.050", organization_id=self.beta.pk
        )
        self.assertEqual(alias_a.organization_id, self.alpha.pk)
        self.assertEqual(alias_b.organization_id, self.beta.pk)
        with self.assertRaises(ValidationError):
            register_box_local_id_alias(
                box=children_a[0], code="HIST-AAA-1.050", organization_id=self.alpha.pk
            )

        # 5. Species code change: Alpha renames AAA -> ZZZ, then Beta also renames AAA -> ZZZ.
        plan_a = plan_species_code_change(
            user=self.user,
            organization=self.alpha,
            profile_pk=self.profiles[self.alpha.pk].pk,
            proposed_code="ZZZ",
        )
        self.assertTrue(plan_a["feasible"], plan_a["blockers"])
        apply_species_code_change(
            user=self.user,
            organization=self.alpha,
            profile_pk=self.profiles[self.alpha.pk].pk,
            proposed_code="ZZZ",
            expected_plan_fingerprint=plan_a["plan_fingerprint"],
            request_id=uuid.uuid4(),
        )
        box_a.refresh_from_db()
        box_b.refresh_from_db()
        self.assertEqual(box_a.global_code, "ZZZ-BBB-1.001")
        self.assertEqual(box_b.global_code, "AAA-BBB-1.001")

        plan_b = plan_species_code_change(
            user=self.user,
            organization=self.beta,
            profile_pk=self.profiles[self.beta.pk].pk,
            proposed_code="ZZZ",
        )
        self.assertTrue(plan_b["feasible"], plan_b["blockers"])
        apply_species_code_change(
            user=self.user,
            organization=self.beta,
            profile_pk=self.profiles[self.beta.pk].pk,
            proposed_code="ZZZ",
            expected_plan_fingerprint=plan_b["plan_fingerprint"],
            request_id=uuid.uuid4(),
        )
        box_b.refresh_from_db()
        self.assertEqual(box_b.global_code, "ZZZ-BBB-1.001")

        # 6. Box page lookups, QR links, old numeric links, and search are strictly org-scoped.
        for code in ("ZZZ-BBB-1.001", "AAA-BBB-1.001", "HIST-AAA-1.050"):
            with self.subTest(code=code):
                res_a = self.client.get(
                    reverse("api_box_detail_by_code", args=[code]),
                    **self.headers(self.alpha),
                )
                res_b = self.client.get(
                    reverse("api_box_detail_by_code", args=[code]),
                    **self.headers(self.beta),
                )
                self.assertEqual(
                    (res_a.status_code, res_a.json()["id"]), (200, box_a.pk)
                )
                self.assertEqual(
                    (res_b.status_code, res_b.json()["id"]), (200, box_b.pk)
                )

                for route_name in ("api_box_list", "api_admin_box_inventory"):
                    list_a = self.client.get(
                        reverse(route_name), {"q": code}, **self.headers(self.alpha)
                    )
                    list_b = self.client.get(
                        reverse(route_name), {"q": code}, **self.headers(self.beta)
                    )
                    self.assertEqual(
                        [r["id"] for r in list_a.json()["results"]], [box_a.pk]
                    )
                    self.assertEqual(
                        [r["id"] for r in list_b.json()["results"]], [box_b.pk]
                    )

        # Numeric ID, Global ID, QR scan, and QR SVG reject cross-institution access with 404.
        self.assertEqual(
            self.client.get(
                reverse("api_box_detail", args=[box_b.pk]), **self.headers(self.alpha)
            ).status_code,
            404,
        )
        self.assertEqual(
            self.client.get(
                reverse("api_box_global_id_resolve", args=[box_b.global_identity_id]),
                **self.headers(self.alpha),
            ).status_code,
            404,
        )
        self.assertEqual(
            self.client.post(
                reverse("api_box_scan", args=[box_b.pk]), **self.headers(self.alpha)
            ).status_code,
            404,
        )
        self.assertEqual(
            self.client.post(
                reverse("api_box_global_scan", args=[box_b.global_identity_id]),
                **self.headers(self.alpha),
            ).status_code,
            404,
        )
        self.assertEqual(
            self.client.get(
                reverse("qr_boite", args=[box_b.pk]), **self.headers(self.alpha)
            ).status_code,
            404,
        )
        self.assertEqual(
            self.client.get(
                reverse("api_box_global_id_resolve", args=[box_a.global_identity_id]),
                **self.headers(self.alpha),
            ).json()["id"],
            box_a.pk,
        )
        self.assertEqual(
            self.client.post(
                reverse("api_box_global_scan", args=[box_a.global_identity_id]),
                **self.headers(self.alpha),
            ).json()["id"],
            box_a.pk,
        )
        self.assertEqual(
            self.client.get(
                reverse("qr_boite", args=[box_a.pk]), **self.headers(self.alpha)
            ).status_code,
            200,
        )

        # 7. Journal search (admin and personal) returns only the active institution's rows.
        for journal_route in ("api_account_audit_journal", "api_profile_journal"):
            for query in ("ZZZ-BBB-1.001", "AAA-BBB-1.001", "HIST-AAA-1.050"):
                with self.subTest(journal=journal_route, query=query):
                    res_a = self.client.get(
                        reverse(journal_route),
                        {"search": query},
                        **self.headers(self.alpha),
                    )
                    res_b = self.client.get(
                        reverse(journal_route),
                        {"search": query},
                        **self.headers(self.beta),
                    )
                    self.assertEqual(res_a.status_code, 200)
                    self.assertEqual(res_b.status_code, 200)
                    rows_a = res_a.json()["results"]
                    rows_b = res_b.json()["results"]
                    self.assertTrue(
                        rows_a, f"Expected journal hits in Alpha for {query}"
                    )
                    self.assertTrue(
                        rows_b, f"Expected journal hits in Beta for {query}"
                    )
                    self.assertTrue(
                        all(
                            row["box"] is None or row["box"]["code"] == "ZZZ-BBB-1.001"
                            for row in rows_a
                        )
                    )
                    self.assertNotIn("Beta Tank", str(rows_a))
                    self.assertNotIn("Alpha Tank", str(rows_b))

        # 8. Exports: scoped to active institution, 0 vs blank preserved.
        options_a = self.client.get(
            reverse("api_export_options"), **self.headers(self.alpha)
        ).json()
        options_b = self.client.get(
            reverse("api_export_options"), **self.headers(self.beta)
        ).json()
        self.assertEqual({z["name"] for z in options_a["zones"]}, {"Alpha Tank"})
        self.assertEqual({z["name"] for z in options_b["zones"]}, {"Beta Tank"})
        self.assertEqual(
            {b["id"] for b in options_a["boxes"]},
            {box_a.pk, children_a[0].pk, children_a[1].pk},
        )
        self.assertEqual(
            {b["id"] for b in options_b["boxes"]},
            {box_b.pk, children_b[0].pk, children_b[1].pk},
        )
        csv_a = self.client.get(
            reverse("api_export_measurements_csv"),
            {"start_date": "2026-06-01", "end_date": "2026-06-07"},
            **self.headers(self.alpha),
        )
        csv_b = self.client.get(
            reverse("api_export_measurements_csv"),
            {"start_date": "2026-06-01", "end_date": "2026-06-07"},
            **self.headers(self.beta),
        )
        self.assertEqual(csv_a.status_code, 200)
        self.assertEqual(csv_b.status_code, 200)
        rows_a = list(csv.reader(StringIO(csv_a.content.decode("utf-8-sig"))))
        rows_b = list(csv.reader(StringIO(csv_b.content.decode("utf-8-sig"))))
        s23_a = next(row for row in rows_a if row and row[0] == "2026_S23")
        s23_b = next(row for row in rows_b if row and row[0] == "2026_S23")
        # Alpha's 0 polyps stays "0" (never blank); Beta's 10 polyps stays isolated in Beta.
        self.assertEqual(s23_a[5:9], ["0", "", "0", ""])
        self.assertEqual(s23_b[5:9], ["10", "", "0", ""])

        # 9. Labels view, print confirmation, and IdentificationTag uniqueness per org.
        labels_a = self.client.get(
            reverse("api_box_list"), {"view": "labels"}, **self.headers(self.alpha)
        )
        self.assertEqual(labels_a.status_code, 200)
        self.assertEqual(
            {row["id"] for row in labels_a.json()["results"]},
            {box_a.pk, children_a[0].pk, children_a[1].pk},
        )
        confirm_cross = self.client.post(
            reverse("api_box_labels_printed"),
            {"request_id": str(uuid.uuid4()), "box_ids": [box_b.pk]},
            content_type="application/json",
            **self.headers(self.alpha),
        )
        self.assertEqual(confirm_cross.status_code, 404)

        tag_a = IdentificationTag.objects.create(
            box=box_a, tag_type=IdentificationTag.TagType.NFC, code="TAG-SHARED-01"
        )
        tag_b = IdentificationTag.objects.create(
            box=box_b, tag_type=IdentificationTag.TagType.NFC, code="TAG-SHARED-01"
        )
        self.assertEqual(tag_a.organization_id, self.alpha.pk)
        self.assertEqual(tag_b.organization_id, self.beta.pk)
        with self.assertRaises(IntegrityError), transaction.atomic():
            IdentificationTag.objects.create(
                box=children_a[0],
                tag_type=IdentificationTag.TagType.NFC,
                code="TAG-SHARED-01",
            )
        with self.assertRaises(ValidationError):
            IdentificationTag.objects.create(
                organization=self.beta,
                box=box_a,
                tag_type=IdentificationTag.TagType.NFC,
                code="TAG-MISMATCH",
            )
        qr_tag = sync_box_qr_tag(box_a)
        self.assertEqual(qr_tag.organization_id, self.alpha.pk)

        # 10. Data health checks & global strain diagnostics report zero duplicates.
        self.assertEqual(
            check_box_global_code_duplicate(
                organization_id=None, example_limit=5
            ).count,
            0,
        )
        self.assertEqual(
            check_strain_species_code_duplicate(
                organization_id=None, example_limit=5
            ).count,
            0,
        )
        diag = diagnose_global_strain_identity_state().to_dict()
        cats = {c["code"]: c["count"] for c in diag["categories"]}
        self.assertEqual(cats["BOX_GLOBAL_CODE_DUPLICATES"], 0)
        self.assertEqual(cats["CURRENT_SPECIES_CODE_DUPLICATES"], 0)

    def test_donated_box_keeps_former_local_code_reserved_at_departed_institution(self):
        strain_a = self.create_strain(self.alpha)
        strain_b = self.create_strain(self.beta)
        departed = self.create_box(self.alpha, strain_a, initial_polyp_count=5)
        self.assertEqual(departed.global_code, "AAA-BBB-1.001")

        # Represent a completed donation: departed row closes its episode in Alpha,
        # while Beta receives its own Box row linked by the same permanent Global ID.
        shared_global = departed.global_identity
        Box.objects.filter(pk=departed.pk).update(status=Box.Status.INACTIVE)
        received = Box.objects.create(
            organization=self.beta,
            strain=strain_b,
            thermal_zone=self.zones[self.beta.pk],
            global_code="AAA-BBB-1.001",
            box_number="001",
            status=Box.Status.ACTIVE,
            global_identity=shared_global,
        )
        chain = GlobalBoxIdentity.objects.create(box_identity=shared_global)
        now = timezone.now()
        episode_1 = BoxOwnershipEpisode.objects.create(
            identity=chain,
            sequence=1,
            organization=self.alpha,
            local_box=departed,
        )
        episode_1.ended_at = now
        episode_1.save(update_fields=["ended_at"])
        BoxOwnershipEpisode.objects.create(
            identity=chain,
            sequence=2,
            organization=self.beta,
            local_box=received,
            started_at=now,
            arrival_transfer_id=uuid.uuid4(),
            arrival_item_id=uuid.uuid4(),
        )

        # Departed institution's former code remains reserved in Alpha...
        with self.assertRaises(IntegrityError), transaction.atomic():
            Box.objects.create(
                organization=self.alpha,
                strain=strain_a,
                global_code="AAA-BBB-1.001",
                box_number="001",
            )
        # ...and Alpha's next automatic box takes .002, never reusing .001.
        next_alpha = self.create_box(self.alpha, strain_a, initial_polyp_count=0)
        self.assertEqual(next_alpha.global_code, "AAA-BBB-1.002")
        # Permanent Global ID resolves to the active institution's own representation.
        self.assertEqual(
            self.client.get(
                reverse("api_box_global_id_resolve", args=[shared_global.global_id]),
                **self.headers(self.alpha),
            ).json()["id"],
            departed.pk,
        )
        self.assertEqual(
            self.client.get(
                reverse("api_box_global_id_resolve", args=[shared_global.global_id]),
                **self.headers(self.beta),
            ).json()["id"],
            received.pk,
        )

    def test_species_code_generation_and_code_change_preview_ignore_other_institution(
        self,
    ):
        # Two institutions registering different species whose first AAA candidate
        # is AAU both receive AAU independently, even with existing strains/boxes.
        alpha_species = Species.objects.create(scientific_name="Aurelia aurita")
        beta_species = Species.objects.create(scientific_name="Aurelia aurantia")
        with transaction.atomic():
            code_a, created_a = allocate_species_code(
                organization=self.alpha, species=alpha_species
            )
        self.assertTrue(created_a)
        self.assertEqual(code_a.code, "AAU")
        alpha_strain = Strain.objects.create(
            organization=self.alpha, species=alpha_species, code="AAU-LAB-1"
        )
        Box.objects.create(
            organization=self.alpha,
            strain=alpha_strain,
            global_code="AAU-LAB-1.001",
            box_number="001",
        )
        with transaction.atomic():
            code_b, created_b = allocate_species_code(
                organization=self.beta, species=beta_species
            )
        self.assertTrue(created_b)
        self.assertEqual(code_b.code, "AAU")

        # Species code change preview in Beta must not disclose that Alpha uses ZZZ.
        plan_before = plan_species_code_change(
            user=self.user,
            organization=self.beta,
            profile_pk=self.profiles[self.beta.pk].pk,
            proposed_code="ZZZ",
        )
        self.assertTrue(plan_before["feasible"], plan_before["blockers"])
        self.assertEqual(plan_before["warnings"], [])

        alpha_other = Species.objects.create(scientific_name="Zanclea costata")
        OrganizationSpeciesCode.objects.create(
            organization=self.alpha, species=alpha_other, code="ZZZ"
        )
        alpha_other_strain = Strain.objects.create(
            organization=self.alpha, species=alpha_other, code="ZZZ-LAB-1"
        )
        Box.objects.create(
            organization=self.alpha,
            strain=alpha_other_strain,
            global_code="ZZZ-LAB-1.001",
            box_number="001",
        )
        plan_after = plan_species_code_change(
            user=self.user,
            organization=self.beta,
            profile_pk=self.profiles[self.beta.pk].pk,
            proposed_code="ZZZ",
        )
        self.assertTrue(plan_after["feasible"], plan_after["blockers"])
        self.assertEqual(plan_after["warnings"], [])
        self.assertEqual(
            plan_after["plan_fingerprint"], plan_before["plan_fingerprint"]
        )


class PerInstitutionCodeNamespacesMigrationTests(
    DisposablePostgresFlushMixin, TransactionTestCase
):
    """Forward backfill, zero preservation, reversible single-org, and guarded reverse."""

    def _fixture_teardown(self):
        if connection.vendor == "postgresql":
            return super()._fixture_teardown()
        with connection.schema_editor() as editor:
            _ALIAS_MIGRATION.remove_guards(None, editor)
        try:
            super()._fixture_teardown()
        finally:
            with connection.schema_editor() as editor:
                _NAMESPACE_MIGRATION._install_scoped_guards(None, editor)

    def setUp(self):
        super().setUp()
        executor = MigrationExecutor(connection)
        self.latest = executor.loader.graph.leaf_nodes()
        executor.migrate(self.latest)
        self.addCleanup(lambda: MigrationExecutor(connection).migrate(self.latest))

    def migrate_to(self, *, cultures=None, taxonomy=None):
        apps_to_pin = set()
        targets = []
        if cultures is not None:
            apps_to_pin.add("cultures")
            targets.append(cultures)
        if taxonomy is not None:
            apps_to_pin.add("taxonomy")
            targets.append(taxonomy)
        full_targets = historical_targets(MigrationLoader(None), apps_to_pin, targets)
        MigrationExecutor(connection).migrate(full_targets)
        return MigrationExecutor(connection).loader.project_state(full_targets).apps

    def _assert_transferred_location_guard_active(
        self, BoxModel, box_pk, *, organization_id, strain_id, zone_id
    ):
        with connection.cursor() as cursor:
            if connection.vendor == "postgresql":
                constraints = connection.introspection.get_constraints(
                    cursor, "cultures_box"
                )
                self.assertIn("transferred_box_has_no_location", constraints)
            else:
                cursor.execute(
                    "SELECT name FROM sqlite_master "
                    "WHERE type = 'trigger' AND tbl_name = 'cultures_box' "
                    "AND name LIKE 'transferred_box_has_no_location_%' ORDER BY name"
                )
                self.assertEqual(
                    [row[0] for row in cursor.fetchall()],
                    [
                        "transferred_box_has_no_location_insert",
                        "transferred_box_has_no_location_update",
                    ],
                )
        with self.assertRaises(IntegrityError), transaction.atomic():
            BoxModel.objects.filter(pk=box_pk).update(status="transferred")
        with self.assertRaises(IntegrityError), transaction.atomic():
            BoxModel.objects.create(
                organization_id=organization_id,
                strain_id=strain_id,
                thermal_zone_id=zone_id,
                global_code="MIG-LAB-1.099",
                box_number="099",
                status="transferred",
            )

    def test_forward_backfills_preserves_zero_values_and_reverses_when_single_org(self):
        before_apps = self.migrate_to(
            cultures=BEFORE_CULTURES, taxonomy=BEFORE_TAXONOMY
        )
        Org = before_apps.get_model("organizations", "Organization")
        SpeciesModel = before_apps.get_model("taxonomy", "Species")
        StrainModel = before_apps.get_model("taxonomy", "Strain")
        ZoneModel = before_apps.get_model("cultures", "ThermalZone")
        BoxModel = before_apps.get_model("cultures", "Box")
        AliasModel = before_apps.get_model("cultures", "BoxLocalIdAlias")
        NamespaceModel = before_apps.get_model("cultures", "BoxCodeNamespace")
        TagModel = before_apps.get_model("cultures", "IdentificationTag")
        MeasurementModel = before_apps.get_model(
            "measurements", "BiologicalMeasurement"
        )

        org = Org.objects.create(name="Sole Pre-Migration Lab", slug="sole-lab")
        species = SpeciesModel.objects.create(scientific_name="Migrata testa")
        strain = StrainModel.objects.create(
            organization=org, species=species, code="MIG-LAB-1"
        )
        zone = ZoneModel.objects.create(organization=org, name="Cold Room")
        box = BoxModel.objects.create(
            organization=org,
            strain=strain,
            thermal_zone=zone,
            global_code="MIG-LAB-1.001",
            box_number="001",
            volume_liters=0,
        )
        MeasurementModel.objects.create(
            box=box,
            measured_on=date(2026, 6, 1),
            week_start=date(2026, 6, 1),
            polyp_count=0,
            ephyrae_count=0,
            strobila_count=None,
        )
        AliasModel.objects.create(box=box, code="OLD-MIG-1.001")
        NamespaceModel.objects.create(namespace="MIG-LAB-1", high_water=7)
        NamespaceModel.objects.create(namespace="ORPHAN-NS-1", high_water=3)
        TagModel.objects.create(box=box, tag_type="qr", code="QR-MIG-1")
        TagModel.objects.create(thermal_zone=zone, tag_type="qr", code="QR-ZONE-1")

        # Upgrade forward to leaf.
        after_apps = self.migrate_to(cultures=AFTER_CULTURES, taxonomy=AFTER_TAXONOMY)
        AfterBox = after_apps.get_model("cultures", "Box")
        AfterAlias = after_apps.get_model("cultures", "BoxLocalIdAlias")
        AfterNs = after_apps.get_model("cultures", "BoxCodeNamespace")
        AfterTag = after_apps.get_model("cultures", "IdentificationTag")
        AfterMeas = after_apps.get_model("measurements", "BiologicalMeasurement")

        self.assertEqual(AfterBox.objects.get(pk=box.pk).volume_liters, 0)
        meas = AfterMeas.objects.get(box_id=box.pk)
        self.assertEqual(meas.polyp_count, 0)
        self.assertIsNone(meas.strobila_count)
        self.assertEqual(
            AfterAlias.objects.get(code="OLD-MIG-1.001").organization_id, org.pk
        )
        self.assertEqual(
            set(
                AfterNs.objects.values_list(
                    "organization_id", "namespace", "high_water"
                )
            ),
            {(org.pk, "MIG-LAB-1", 7), (org.pk, "ORPHAN-NS-1", 3)},
        )
        self.assertEqual(
            set(AfterTag.objects.values_list("organization_id", "code")),
            {(org.pk, "QR-MIG-1"), (org.pk, "QR-ZONE-1")},
        )
        # 0036's transferred_box_has_no_location constraint / SQLite triggers survive 0037 forward.
        self._assert_transferred_location_guard_active(
            AfterBox,
            box.pk,
            organization_id=org.pk,
            strain_id=strain.pk,
            zone_id=zone.pk,
        )

        # Single-institution data reverses cleanly back to 0036 + 0018.
        reverted_apps = self.migrate_to(
            cultures=BEFORE_CULTURES, taxonomy=BEFORE_TAXONOMY
        )
        RevertedBox = reverted_apps.get_model("cultures", "Box")
        self.assertEqual(RevertedBox.objects.count(), 1)
        self.assertEqual(
            reverted_apps.get_model("cultures", "BoxLocalIdAlias").objects.count(), 1
        )
        self.assertEqual(
            reverted_apps.get_model("cultures", "BoxCodeNamespace").objects.count(), 2
        )
        self.assertEqual(
            reverted_apps.get_model("cultures", "IdentificationTag").objects.count(), 2
        )
        # 0036's transferred_box_has_no_location constraint / SQLite triggers survive 0037 reverse.
        self._assert_transferred_location_guard_active(
            RevertedBox,
            box.pk,
            organization_id=org.pk,
            strain_id=strain.pk,
            zone_id=zone.pk,
        )

        # Re-upgrade forward cleanly and verify the guard is still intact.
        reupgraded_apps = self.migrate_to(
            cultures=AFTER_CULTURES, taxonomy=AFTER_TAXONOMY
        )
        self._assert_transferred_location_guard_active(
            reupgraded_apps.get_model("cultures", "Box"),
            box.pk,
            organization_id=org.pk,
            strain_id=strain.pk,
            zone_id=zone.pk,
        )

    def test_reverse_refused_when_two_institutions_share_codes(self):
        org_a = Organization.objects.create(name="Reverse A", slug="reverse-a")
        org_b = Organization.objects.create(name="Reverse B", slug="reverse-b")
        species = Species.objects.create(scientific_name="Reversia testa")
        strain_a = Strain.objects.create(
            organization=org_a, species=species, code="REV-LAB-1"
        )
        strain_b = Strain.objects.create(
            organization=org_b, species=species, code="REV-LAB-1"
        )
        box_a = Box.objects.create(
            organization=org_a,
            strain=strain_a,
            global_code="REV-LAB-1.001",
            box_number="001",
        )
        box_b = Box.objects.create(
            organization=org_b,
            strain=strain_b,
            global_code="REV-LAB-1.001",
            box_number="001",
        )
        register_box_local_id_alias(
            box=box_a, code="REV-OLD.001", organization_id=org_a.pk
        )
        register_box_local_id_alias(
            box=box_b, code="REV-OLD.001", organization_id=org_b.pk
        )
        IdentificationTag.objects.create(
            box=box_a, tag_type=IdentificationTag.TagType.NFC, code="REV-TAG"
        )
        IdentificationTag.objects.create(
            box=box_b, tag_type=IdentificationTag.TagType.NFC, code="REV-TAG"
        )

        with self.assertRaises(IrreversibleError):
            self.migrate_to(cultures=BEFORE_CULTURES)
        with self.assertRaises(IrreversibleError):
            self.migrate_to(taxonomy=BEFORE_TAXONOMY)
        # Rows remain intact after refused rollback.
        self.assertEqual(Box.objects.filter(global_code="REV-LAB-1.001").count(), 2)
        self.assertEqual(Strain.objects.filter(code="REV-LAB-1").count(), 2)

    def test_frozen_box_1902_sql_matches_current_contract(self):
        self.assertEqual(
            _NAMESPACE_MIGRATION._BOX_1902_APPLY_PROSRC,
            box_1902_sql.EXPECTED_DEFINITIONS["public.box_1902_apply_v2"],
        )
        self.assertEqual(
            _NAMESPACE_MIGRATION._BOX_1902_APPLY_SQL, box_1902_sql.APPLY_SQL
        )


@skipUnless(
    connection.vendor == "postgresql",
    "Requires PostgreSQL constraints, triggers, and concurrency.",
)
class PerInstitutionCodeNamespacesPostgresTests(
    DisposablePostgresFlushMixin, TransactionTestCase
):
    """PostgreSQL-only constraint, trigger, and concurrency verification."""

    def test_postgresql_constraints_indexes_and_trigger_search_path(self):
        with connection.cursor() as cursor:
            cursor.execute(
                """
                SELECT conname
                FROM pg_constraint
                WHERE conname IN (
                    'unique_box_global_code_per_organization',
                    'unique_box_local_id_alias_per_organization',
                    'unique_box_code_namespace_per_organization',
                    'unique_identification_tag_code_per_organization'
                )
                """
            )
            constraints = {row[0] for row in cursor.fetchall()}
            cursor.execute(
                """
                SELECT indexname
                FROM pg_indexes
                WHERE schemaname = 'public'
                  AND indexname IN (
                      'unique_owned_strain_per_organization_species_code',
                      'unique_unowned_strain_per_species'
                  )
                """
            )
            strain_indexes = {row[0] for row in cursor.fetchall()}
            cursor.execute(
                """
                SELECT conname
                FROM pg_constraint
                WHERE conname = 'unique_strain_per_species'
                """
            )
            legacy_strain_constraints = [row[0] for row in cursor.fetchall()]
            cursor.execute(
                """
                SELECT proname, proconfig
                FROM pg_proc
                WHERE proname IN (
                    'validate_box_local_id_alias',
                    'validate_box_local_id_insert',
                    'validate_box_local_id_update'
                )
                """
            )
            trigger_configs = dict(cursor.fetchall())

        self.assertEqual(
            constraints,
            {
                "unique_box_global_code_per_organization",
                "unique_box_local_id_alias_per_organization",
                "unique_box_code_namespace_per_organization",
                "unique_identification_tag_code_per_organization",
            },
        )
        self.assertEqual(
            strain_indexes,
            {
                "unique_owned_strain_per_organization_species_code",
                "unique_unowned_strain_per_species",
            },
        )
        self.assertEqual(legacy_strain_constraints, [])
        for name in (
            "validate_box_local_id_alias",
            "validate_box_local_id_insert",
            "validate_box_local_id_update",
        ):
            self.assertEqual(trigger_configs[name], ["search_path=pg_catalog, pg_temp"])

    def test_concurrent_cross_org_same_code_succeeds_while_same_org_conflicts(self):
        org_a = Organization.objects.create(name="PG Concurrent A", slug="pg-conc-a")
        org_b = Organization.objects.create(name="PG Concurrent B", slug="pg-conc-b")
        species = Species.objects.create(scientific_name="Concurrentia testa")
        strain_a = Strain.objects.create(
            organization=org_a, species=species, code="CON-BBB-1"
        )
        strain_b = Strain.objects.create(
            organization=org_b, species=species, code="CON-BBB-1"
        )

        # Two institutions concurrently allocate and create CON-BBB-1.001: both succeed.
        barrier = Barrier(2)

        def allocate_and_create(org_id, strain_id):
            close_old_connections()
            try:
                with transaction.atomic():
                    barrier.wait(timeout=10)
                    code, number = allocate_box_codes(
                        "CON-BBB-1", 1, organization=org_id
                    )[0]
                    Box.objects.create(
                        organization_id=org_id,
                        strain_id=strain_id,
                        global_code=code,
                        box_number=number,
                    )
                    return code
            finally:
                connection.close()

        with ThreadPoolExecutor(max_workers=2) as pool:
            futures = [
                pool.submit(allocate_and_create, org_a.pk, strain_a.pk),
                pool.submit(allocate_and_create, org_b.pk, strain_b.pk),
            ]
            codes = [future.result(timeout=20) for future in futures]
        self.assertEqual(codes, ["CON-BBB-1.001", "CON-BBB-1.001"])
        self.assertEqual(
            BoxCodeNamespace.objects.filter(namespace="CON-BBB-1").count(), 2
        )

        # Within a single institution, two concurrent raw alias inserts for the same
        # code cannot both commit: one commits, one is rejected.
        box_a1 = Box.objects.get(organization=org_a, global_code="CON-BBB-1.001")
        box_a2 = Box.objects.create(
            organization=org_a,
            strain=strain_a,
            global_code="CON-BBB-1.002",
            box_number="002",
        )
        race_barrier = Barrier(2)

        def insert_alias(box_id):
            close_old_connections()
            try:
                with transaction.atomic():
                    race_barrier.wait(timeout=10)
                    with connection.cursor() as cursor:
                        cursor.execute(
                            "INSERT INTO public.cultures_boxlocalidalias "
                            "(organization_id, code, box_id, created_at) "
                            "VALUES (%s, %s, %s, pg_catalog.now())",
                            [org_a.pk, "CON-RACE-ALIAS", box_id],
                        )
                return "committed"
            except DatabaseError:
                return "rejected"
            finally:
                connection.close()

        with ThreadPoolExecutor(max_workers=2) as pool:
            futures = [
                pool.submit(insert_alias, box_a1.pk),
                pool.submit(insert_alias, box_a2.pk),
            ]
            outcomes = [future.result(timeout=20) for future in futures]
        self.assertCountEqual(outcomes, ["committed", "rejected"])

    def test_box_1902_sync_noop_when_function_absent(self):
        with transaction.atomic():
            with connection.cursor() as cursor:
                cursor.execute(
                    "DROP FUNCTION IF EXISTS public.box_1902_apply_v2(bigint, text)"
                )
                cursor.execute(
                    "SELECT to_regprocedure('public.box_1902_apply_v2(bigint,text)')"
                )
                self.assertIsNone(cursor.fetchone()[0])
            with (
                CaptureQueriesContext(connection) as queries,
                connection.schema_editor(atomic=False) as editor,
            ):
                _NAMESPACE_MIGRATION._sync_box_1902_apply_if_present(None, editor)
            self.assertFalse(
                any("CREATE OR REPLACE FUNCTION" in q["sql"].upper() for q in queries)
            )
            with connection.cursor() as cursor:
                cursor.execute(
                    "SELECT to_regprocedure('public.box_1902_apply_v2(bigint,text)')"
                )
                self.assertIsNone(cursor.fetchone()[0])
            transaction.set_rollback(True)

    def test_box_1902_sync_updates_old_definition_in_place(self):
        legacy_body = (
            "\nBEGIN\n"
            "    -- pre-0037 definition without organization_id\n"
            "    RETURN;\n"
            "END\n"
        )
        with transaction.atomic():
            with connection.cursor() as cursor:
                cursor.execute(
                    "SELECT oid, proowner, proacl FROM pg_catalog.pg_proc "
                    "WHERE oid = to_regprocedure('public.box_1902_apply_v2(bigint,text)')"
                )
                before_meta = cursor.fetchone()
                self.assertIsNotNone(before_meta)
                cursor.execute(
                    "CREATE OR REPLACE FUNCTION public.box_1902_apply_v2"
                    "(actor_id bigint, plan_hash text) RETURNS void\n"
                    "LANGUAGE plpgsql SECURITY DEFINER "
                    "SET search_path = pg_catalog, pg_temp SET TimeZone = 'UTC' "
                    "SET DateStyle = 'ISO, YMD' "
                    f"AS $${legacy_body}$$;"
                )
            with (
                CaptureQueriesContext(connection) as queries,
                connection.schema_editor(atomic=False) as editor,
            ):
                _NAMESPACE_MIGRATION._sync_box_1902_apply_if_present(None, editor)
            self.assertTrue(
                any("CREATE OR REPLACE FUNCTION" in q["sql"].upper() for q in queries)
            )
            with connection.cursor() as cursor:
                cursor.execute(
                    "SELECT oid, proowner, proacl, prosrc FROM pg_catalog.pg_proc "
                    "WHERE oid = to_regprocedure('public.box_1902_apply_v2(bigint,text)')"
                )
                oid, proowner, proacl, prosrc = cursor.fetchone()
            self.assertEqual((oid, proowner, proacl), before_meta)
            self.assertEqual(prosrc, _NAMESPACE_MIGRATION._BOX_1902_APPLY_PROSRC)
            self.assertEqual(
                prosrc, box_1902_sql.EXPECTED_DEFINITIONS["public.box_1902_apply_v2"]
            )
            transaction.set_rollback(True)

    def test_box_1902_sync_leaves_current_definition_unchanged(self):
        with connection.cursor() as cursor:
            cursor.execute(
                "SELECT prosrc FROM pg_catalog.pg_proc "
                "WHERE oid = to_regprocedure('public.box_1902_apply_v2(bigint,text)')"
            )
            row = cursor.fetchone()
            self.assertIsNotNone(row)
            self.assertEqual(row[0], _NAMESPACE_MIGRATION._BOX_1902_APPLY_PROSRC)
        with (
            CaptureQueriesContext(connection) as queries,
            connection.schema_editor(atomic=False) as editor,
        ):
            _NAMESPACE_MIGRATION._sync_box_1902_apply_if_present(None, editor)
        self.assertFalse(
            any("CREATE OR REPLACE FUNCTION" in q["sql"].upper() for q in queries)
        )
        with connection.cursor() as cursor:
            cursor.execute(
                "SELECT prosrc FROM pg_catalog.pg_proc "
                "WHERE oid = to_regprocedure('public.box_1902_apply_v2(bigint,text)')"
            )
            self.assertEqual(
                cursor.fetchone()[0], _NAMESPACE_MIGRATION._BOX_1902_APPLY_PROSRC
            )
