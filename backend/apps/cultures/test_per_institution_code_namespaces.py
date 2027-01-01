"""Per-institution code namespaces: two-institution, migration, and PostgreSQL tests.

Fixture names and codes are synthetic; no real aquarium data.
"""

from concurrent.futures import ThreadPoolExecutor
import csv
import hashlib
from datetime import date, datetime, time
from decimal import Decimal
from importlib import import_module
import inspect
from io import StringIO
from threading import Barrier, Event
from time import monotonic
from unittest import skipUnless
from unittest import mock
from unittest.mock import patch
import uuid

from django.contrib.auth import get_user_model
from django.core.management import call_command
from django.core.exceptions import ValidationError
from django.db import (
    DatabaseError,
    IntegrityError,
    close_old_connections,
    connection,
    migrations,
    transaction,
)
from django.db.migrations.exceptions import IrreversibleError
from django.db.migrations.loader import MigrationLoader
from django.test import TestCase, TransactionTestCase, override_settings
from django.test.utils import CaptureQueriesContext
from django.urls import reverse
from django.utils import timezone

from apps.accounts.models import OrganizationMembership
from apps.audit.models import AuditJournalProjection, AuditLog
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
from .box_history import box_history
from .inactive_status_repairs import (
    InactiveStatusRepairRefused,
    apply_inactive_status_repair,
    plan_inactive_status_repair,
)
from .models import (
    Box,
    BoxCodeNamespace,
    BoxDonationProposal,
    BoxLocalIdAlias,
    BoxLocation,
    BoxOwnershipEpisode,
    GlobalBoxIdentity,
    IdentificationTag,
    ThermalZone,
)
from .qr import sync_box_qr_tag
from .services import (
    create_subculture,
    deactivate_box,
    reactivate_box,
    resolve_current_polyp_state,
)
from .test_box_donation_steps import (
    DonationStepsBase,
    Role,
    accept_url,
    handover_url,
)

BEFORE_CULTURES = ("cultures", "0038_reconstructed_movements")
AFTER_CULTURES = ("cultures", "0039_per_institution_code_namespaces")
BEFORE_TAXONOMY = ("taxonomy", "0018_strain_revision")
AFTER_TAXONOMY = ("taxonomy", "0019_per_institution_strain_code_namespace")
_ALIAS_MIGRATION = import_module("apps.cultures.migrations.0023_box_local_id_alias")
_NAMESPACE_MIGRATION = import_module(
    "apps.cultures.migrations.0039_per_institution_code_namespaces"
)
_TAXONOMY_MIGRATION = import_module(
    "apps.taxonomy.migrations.0019_per_institution_strain_code_namespace"
)
_CULTURES_MIGRATION_TABLES = (
    "cultures_box",
    "cultures_boxlocalidalias",
    "cultures_boxcodenamespace",
    "cultures_identificationtag",
)


class _InjectedMigrationFailure(RuntimeError):
    """Test-only failure injected mid-migration to verify atomic rollback."""


def _find_run_python(migration_cls, *, code=None, reverse_code=None):
    for op in migration_cls.operations:
        candidates = (
            op.database_operations
            if isinstance(op, migrations.SeparateDatabaseAndState)
            else (op,)
        )
        for candidate in candidates:
            if not isinstance(candidate, migrations.RunPython):
                continue
            if code is not None and candidate.code is code:
                return candidate
            if reverse_code is not None and candidate.reverse_code is reverse_code:
                return candidate
    raise AssertionError("Expected RunPython operation not found")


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
        # 0036's transferred_box_has_no_location constraint / SQLite triggers survive 0039 forward.
        self._assert_transferred_location_guard_active(
            AfterBox,
            box.pk,
            organization_id=org.pk,
            strain_id=strain.pk,
            zone_id=zone.pk,
        )

        # Single-institution data reverses cleanly back to 0038 + 0018.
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
        # 0036's transferred_box_has_no_location constraint / SQLite triggers survive 0039 reverse.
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

    # Each kind of Local ID claim the pre-0039 global resolver reads.
    CLAIM_KINDS = ("current", "previous", "alias")
    SHARED_CLAIM = "CLAIM-SHARED"

    def _claim_fixture(self):
        species = Species.objects.create(scientific_name="Claimia testa")
        strains = {}
        for name in ("A", "B"):
            org = Organization.objects.create(
                name=f"Claim {name}", slug=f"claim-{name.lower()}"
            )
            strains[name] = Strain.objects.create(
                organization=org, species=species, code=f"CLM-LAB-{name}"
            )
        return strains

    def _claim(self, strain, kind, code, number):
        """Give one new box of ``strain`` a claim of ``kind`` on ``code``."""
        own_code = f"{strain.code}.{number:03}"
        box = Box.objects.create(
            organization=strain.organization,
            strain=strain,
            global_code=code if kind == "current" else own_code,
            previous_global_code=code if kind == "previous" else "",
            box_number=f"{number:03}",
        )
        if kind == "alias":
            with transaction.atomic():
                register_box_local_id_alias(
                    box=box, code=code, organization_id=box.organization_id
                )
        return box

    def _reverse_state(self):
        applied = MigrationExecutor(connection).loader.applied_migrations
        return {
            "applied": sorted(
                key for key in applied if key[0] in ("cultures", "taxonomy")
            ),
            "boxes": list(Box.objects.order_by("pk").values()),
            "aliases": list(BoxLocalIdAlias.objects.order_by("pk").values()),
            "namespaces": list(BoxCodeNamespace.objects.order_by("pk").values()),
            "strains": list(Strain.objects.order_by("pk").values()),
        }

    def _assert_shared_claim_refused(self, first, second):
        strains = self._claim_fixture()
        self._claim(strains["A"], first, self.SHARED_CLAIM, 1)
        self._claim(strains["B"], second, self.SHARED_CLAIM, 1)
        before = self._reverse_state()
        self.assertIn(AFTER_CULTURES, before["applied"])
        single_column = first == second and first != "previous"
        # current/current and alias/alias also break a single-column unique
        # constraint; every other pair is seen only by the claim check.
        message = (
            "Cannot restore global uniqueness"
            if single_column
            else f"code {self.SHARED_CLAIM!r} is claimed by 2 institutions"
        )
        for rollback in (
            lambda: self.migrate_to(cultures=BEFORE_CULTURES),
            lambda: call_command(
                "migrate", *BEFORE_CULTURES, verbosity=0, interactive=False
            ),
        ):
            with self.assertRaisesMessage(IrreversibleError, message):
                rollback()
            self.assertEqual(self._reverse_state(), before)

    def _shared_claim_test(first, second):
        def test(self):
            self._assert_shared_claim_refused(first, second)

        test.__name__ = f"test_reverse_refused_for_shared_{first}_and_{second}_claim"
        return test

    for _index, _first in enumerate(CLAIM_KINDS):
        for _second in CLAIM_KINDS[_index:]:
            _test = _shared_claim_test(_first, _second)
            locals()[_test.__name__] = _test
    del _index, _first, _second, _test, _shared_claim_test

    def test_reverse_allows_several_claims_inside_one_institution(self):
        strains = self._claim_fixture()
        # One institution claims the code three times, all reaching one box:
        # the canonical current code, and a merged donor's previous code and
        # alias. Institution B holds unrelated, distinct codes.
        canonical = self._claim(strains["A"], "current", self.SHARED_CLAIM, 1)
        donor = self._claim(strains["A"], "current", "CLM-LAB-A.002", 2)
        Box.objects.filter(pk=donor.pk).update(
            merged_into=canonical,
            status="inactive",
            previous_global_code=self.SHARED_CLAIM,
        )
        donor.refresh_from_db()
        with transaction.atomic():
            register_box_local_id_alias(
                box=donor, code=self.SHARED_CLAIM, organization_id=donor.organization_id
            )
        self._claim(strains["B"], "previous", "CLAIM-B-OLD", 1)
        self._claim(strains["B"], "alias", "CLAIM-B-ALIAS", 2)
        before = self._reverse_state()

        self.migrate_to(cultures=BEFORE_CULTURES)
        self.assertNotIn(
            AFTER_CULTURES, MigrationExecutor(connection).loader.applied_migrations
        )
        self.migrate_to(cultures=AFTER_CULTURES)
        self.assertEqual(self._reverse_state(), before)

    def test_reverse_allows_distinct_claims_in_two_institutions(self):
        strains = self._claim_fixture()
        for number, kind in enumerate(self.CLAIM_KINDS, start=1):
            self._claim(strains["A"], kind, f"CLAIM-A-{kind}", number)
            self._claim(strains["B"], kind, f"CLAIM-B-{kind}", number)
        before = self._reverse_state()

        call_command("migrate", *BEFORE_CULTURES, verbosity=0, interactive=False)
        self.assertNotIn(
            AFTER_CULTURES, MigrationExecutor(connection).loader.applied_migrations
        )
        self.migrate_to(cultures=AFTER_CULTURES)
        self.assertEqual(self._reverse_state(), before)

    def _seed_donation_steps(self, apps):
        """Create accepted, given and not-received (returned) 0037 proposals."""
        Organization = apps.get_model("organizations", "Organization")
        Box = apps.get_model("cultures", "Box")
        Identity = apps.get_model("cultures", "GlobalBoxIdentity")
        Episode = apps.get_model("cultures", "BoxOwnershipEpisode")
        Proposal = apps.get_model("cultures", "BoxDonationProposal")
        Receipt = apps.get_model("cultures", "BoxDonationTransitionReceipt")
        source = Organization.objects.create(name="Donor lab", slug="ns-don-a")
        destination = Organization.objects.create(name="Receiver lab", slug="ns-don-b")
        user = apps.get_model("auth", "User").objects.create(
            username="ns-donation-admin", email="ns-donation-admin@example.test"
        )
        species = apps.get_model("taxonomy", "Species").objects.create(
            scientific_name="Donatia namespacea"
        )
        strain = apps.get_model("taxonomy", "Strain").objects.create(
            species=species, organization=source, code="NSD-LAB-1"
        )
        zone = apps.get_model("cultures", "ThermalZone").objects.create(
            organization=source, name="Donation bench"
        )
        now = timezone.now()
        accepted = {"accepted_by_id": user.pk, "accepted_at": now}
        handed_over = {
            **accepted,
            "handed_over_by_id": user.pk,
            "handed_over_at": now,
            "handed_over_on": date(2026, 12, 1),
        }
        steps = {
            "accepted": ("active", zone.pk, 2, accepted),
            "given": (
                "transferred",
                None,
                3,
                {**handed_over, "handover_mode": "in_person"},
            ),
            "not_received": (
                "active",
                zone.pk,
                4,
                {
                    **handed_over,
                    "handover_mode": "shipped",
                    "not_received_by_id": user.pk,
                    "not_received_at": now,
                },
            ),
        }
        proposals = {}
        for number, (state, (status, zone_id, revision, fields)) in enumerate(
            steps.items(), start=1
        ):
            box = Box.objects.create(
                organization=source,
                strain=strain,
                thermal_zone_id=zone_id,
                global_code=f"NSD-LAB-1.{number:03}",
                box_number=f"{number:03}",
                status=status,
                entered_on=date(2026, 1, 1),
                # 0 is a real measurement and must survive both directions.
                volume_liters=Decimal("0.00"),
            )
            identity = Identity.objects.create(global_box_id=uuid.uuid4())
            episode = Episode.objects.create(
                identity=identity,
                sequence=1,
                organization_id=source.pk,
                local_box_id=box.pk,
            )
            proposals[state] = Proposal.objects.create(
                source_organization_id=source.pk,
                destination_organization_id=destination.pk,
                source_box_id=box.pk,
                identity_id=identity.pk,
                source_episode_id=episode.pk,
                source_ownership_sequence=1,
                source_institution_name=source.name,
                destination_institution_name=destination.name,
                source_box_code=box.global_code,
                source_strain_code=strain.code,
                species_scientific_name=species.scientific_name,
                global_strain_id=uuid.uuid4(),
                history_verified_by_id=user.pk,
                history_verified_at=now,
                history_snapshot_version="1.0",
                history_sha256="0" * 64,
                source_polyp_state_revision=1,
                created_by_id=user.pk,
                created_at=now,
                request_id=uuid.uuid4(),
                request_fingerprint="0" * 64,
                state=state,
                revision=revision,
                **fields,
            )
        Receipt.objects.create(
            proposal_id=proposals["accepted"].pk,
            organization_id=destination.pk,
            actor_id=user.pk,
            action="accept",
            request_id=uuid.uuid4(),
            request_fingerprint="1" * 64,
            resulting_state="accepted",
            resulting_revision=2,
        )
        return source, destination, strain, proposals

    @staticmethod
    def _donation_snapshot(apps):
        Proposal = apps.get_model("cultures", "BoxDonationProposal")
        return {
            "proposals": list(Proposal.objects.order_by("pk").values()),
            "receipts": list(
                apps.get_model("cultures", "BoxDonationTransitionReceipt")
                .objects.order_by("pk")
                .values()
            ),
            "boxes": list(
                apps.get_model("cultures", "Box")
                .objects.order_by("pk")
                .values_list(
                    "pk",
                    "organization_id",
                    "global_code",
                    "status",
                    "thermal_zone_id",
                    "volume_liters",
                )
            ),
        }

    def test_0037_donation_steps_survive_0039_forward_and_reverse(self):
        before_apps = self.migrate_to(cultures=BEFORE_CULTURES)
        _, destination, _, proposals = self._seed_donation_steps(before_apps)
        before = self._donation_snapshot(before_apps)
        self.assertEqual(
            [row["state"] for row in before["proposals"]],
            ["accepted", "given", "not_received"],
        )
        self.assertEqual([row[5] for row in before["boxes"]], [Decimal("0.00")] * 3)

        after_apps = self.migrate_to(cultures=AFTER_CULTURES)
        self.assertEqual(self._donation_snapshot(after_apps), before)

        # The destination may now hold the given box's code: codes are per institution.
        AfterBox = after_apps.get_model("cultures", "Box")
        given_code = proposals["given"].source_box_code
        species = after_apps.get_model("taxonomy", "Species").objects.get(
            scientific_name="Donatia namespacea"
        )
        destination_strain = after_apps.get_model("taxonomy", "Strain").objects.create(
            species=species, organization_id=destination.pk, code="NSD-LAB-1"
        )
        twin = AfterBox.objects.create(
            organization_id=destination.pk,
            strain=destination_strain,
            global_code=given_code,
            box_number="001",
            status="active",
        )
        with_twin = self._donation_snapshot(after_apps)

        # Reverse is refused while two institutions share the code, through the
        # operator path too, and nothing is changed or unapplied.
        refusal = "Cannot restore global uniqueness on Box.global_code"
        with self.assertRaisesRegex(IrreversibleError, refusal):
            self.migrate_to(cultures=BEFORE_CULTURES)
        with self.assertRaisesRegex(IrreversibleError, refusal):
            call_command("migrate", *BEFORE_CULTURES, verbosity=0, interactive=False)
        applied = MigrationExecutor(connection).loader.applied_migrations
        self.assertIn(AFTER_CULTURES, applied)
        self.assertEqual(self._donation_snapshot(after_apps), with_twin)

        # Without the shared code, the operator reverse to 0037 keeps every row.
        AfterBox.objects.filter(pk=twin.pk).delete()
        after_apps.get_model("taxonomy", "Strain").objects.filter(
            pk=destination_strain.pk
        ).delete()
        call_command("migrate", *BEFORE_CULTURES, verbosity=0, interactive=False)
        applied = MigrationExecutor(connection).loader.applied_migrations
        self.assertNotIn(AFTER_CULTURES, applied)
        self.assertIn(BEFORE_CULTURES, applied)
        reverted_apps = (
            MigrationExecutor(connection)
            .loader.project_state(
                historical_targets(
                    MigrationLoader(None), {"cultures"}, [BEFORE_CULTURES]
                )
            )
            .apps
        )
        self.assertEqual(self._donation_snapshot(reverted_apps), before)

        reupgraded_apps = self.migrate_to(cultures=AFTER_CULTURES)
        self.assertEqual(self._donation_snapshot(reupgraded_apps), before)

    def test_box_1902_apply_edit_switches_only_the_namespace_statements(self):
        current = box_1902_sql.EXPECTED_DEFINITIONS["public.box_1902_apply_v2"]
        module = _NAMESPACE_MIGRATION
        self.assertEqual(
            hashlib.sha256(current.encode()).hexdigest(),
            module.BOX_1902_APPLY_SCOPED_SHA256,
        )
        previous = module.rewrite_box_1902_apply_source(current, scoped=False)
        self.assertEqual(
            hashlib.sha256(previous.encode()).hexdigest(),
            module.BOX_1902_APPLY_GLOBAL_SHA256,
        )
        self.assertEqual(
            module.rewrite_box_1902_apply_source(previous, scoped=True), current
        )
        changed = [
            (old, new)
            for old, new in zip(
                previous.splitlines(), current.splitlines(), strict=False
            )
            if old != new
        ]
        self.assertEqual(len(previous.splitlines()) + 1, len(current.splitlines()))
        self.assertTrue(changed)
        for direction in (True, False):
            with self.assertRaisesMessage(RuntimeError, "is not the expected"):
                module.rewrite_box_1902_apply_source(
                    current + "-- edited\n", scoped=direction
                )
        # The migration names only the changed statements, never the whole body.
        migration_source = inspect.getsource(module)
        self.assertNotIn("box_1902_manifest_v2", migration_source)
        self.assertNotIn("approval_v2", migration_source)

    def test_migrations_are_fully_atomic_without_concurrently(self):
        self.assertTrue(_TAXONOMY_MIGRATION.Migration.atomic)
        self.assertTrue(_NAMESPACE_MIGRATION.Migration.atomic)
        for module in (_TAXONOMY_MIGRATION, _NAMESPACE_MIGRATION):
            source = inspect.getsource(module)
            self.assertNotIn("CONCURRENTLY", source)
            self.assertNotIn("NOT VALID", source)
            self.assertNotIn("atomic = False", source)

    def test_namespace_owner_map_uses_grouped_queries_without_per_namespace_scans(self):
        before_apps = self.migrate_to(
            cultures=BEFORE_CULTURES, taxonomy=BEFORE_TAXONOMY
        )
        Org = before_apps.get_model("organizations", "Organization")
        SpeciesModel = before_apps.get_model("taxonomy", "Species")
        StrainModel = before_apps.get_model("taxonomy", "Strain")
        BoxModel = before_apps.get_model("cultures", "Box")
        AliasModel = before_apps.get_model("cultures", "BoxLocalIdAlias")
        NamespaceModel = before_apps.get_model("cultures", "BoxCodeNamespace")

        org_a = Org.objects.create(name="Grouped Lab A", slug="grouped-lab-a")
        org_b = Org.objects.create(name="Grouped Lab B", slug="grouped-lab-b")
        species_a = SpeciesModel.objects.create(scientific_name="Groupia alpha")
        species_b = SpeciesModel.objects.create(scientific_name="Groupia beta")

        # 10 namespaces across strain, box.global_code, box.previous_global_code,
        # and BoxLocalIdAlias, including shared namespaces owned by both orgs.
        strain_a = StrainModel.objects.create(
            organization=org_a, species=species_a, code="GRP-STR-A"
        )
        strain_b = StrainModel.objects.create(
            organization=org_b, species=species_b, code="GRP-STR-B"
        )
        StrainModel.objects.create(
            organization=org_a, species=species_a, code="GRP-SHARED-1"
        )
        StrainModel.objects.create(
            organization=org_b, species=species_b, code="GRP-SHARED-1"
        )
        BoxModel.objects.create(
            organization=org_a,
            strain=strain_a,
            global_code="GRP-BOX-A.001",
            previous_global_code="GRP-PREV-A.001",
            box_number="001",
        )
        box_b = BoxModel.objects.create(
            organization=org_b,
            strain=strain_b,
            global_code="GRP-BOX-B.001",
            previous_global_code="GRP-PREV-B.001",
            box_number="001",
        )
        BoxModel.objects.create(
            organization=org_a,
            strain=strain_a,
            global_code="GRP-SHARED-2.001",
            box_number="001",
        )
        BoxModel.objects.create(
            organization=org_b,
            strain=strain_b,
            global_code="GRP-SHARED-2.002",
            box_number="002",
        )
        AliasModel.objects.create(box=box_b, code="GRP-ALIAS-B.001")
        for idx, ns_name in enumerate(
            (
                "GRP-STR-A",
                "GRP-STR-B",
                "GRP-SHARED-1",
                "GRP-BOX-A",
                "GRP-PREV-A",
                "GRP-BOX-B",
                "GRP-PREV-B",
                "GRP-SHARED-2",
                "GRP-ALIAS-B",
            ),
            start=1,
        ):
            NamespaceModel.objects.create(namespace=ns_name, high_water=idx)

        with (
            connection.schema_editor(atomic=False) as editor,
            CaptureQueriesContext(connection) as queries,
        ):
            _, assignments = _NAMESPACE_MIGRATION._namespace_owner_map(
                before_apps, editor
            )

        # Exact constant query count (orgs + namespaces + 3 grouped source scans),
        # independent of the number of namespaces.
        self.assertEqual(len(queries), 5, [q["sql"] for q in queries])
        by_ns = {ns: org_ids for ns, _hw, org_ids in assignments.values()}
        self.assertEqual(by_ns["GRP-STR-A"], [org_a.pk])
        self.assertEqual(by_ns["GRP-STR-B"], [org_b.pk])
        self.assertEqual(by_ns["GRP-SHARED-1"], sorted([org_a.pk, org_b.pk]))
        self.assertEqual(by_ns["GRP-BOX-A"], [org_a.pk])
        self.assertEqual(by_ns["GRP-PREV-A"], [org_a.pk])
        self.assertEqual(by_ns["GRP-BOX-B"], [org_b.pk])
        self.assertEqual(by_ns["GRP-PREV-B"], [org_b.pk])
        self.assertEqual(by_ns["GRP-SHARED-2"], sorted([org_a.pk, org_b.pk]))
        self.assertEqual(by_ns["GRP-ALIAS-B"], [org_b.pk])

        # Forward migration clones shared namespaces into both institutions cleanly.
        after_apps = self.migrate_to(cultures=AFTER_CULTURES, taxonomy=AFTER_TAXONOMY)
        AfterNs = after_apps.get_model("cultures", "BoxCodeNamespace")
        self.assertEqual(AfterNs.objects.filter(namespace="GRP-SHARED-1").count(), 2)
        self.assertEqual(AfterNs.objects.filter(namespace="GRP-SHARED-2").count(), 2)
        self.assertEqual(AfterNs.objects.count(), 11)


@skipUnless(
    connection.vendor == "postgresql",
    "Requires PostgreSQL constraints, triggers, and concurrency.",
)
class PerInstitutionCodeNamespacesPostgresTests(
    DisposablePostgresFlushMixin, TransactionTestCase
):
    """PostgreSQL-only constraint, trigger, atomicity, lock, and concurrency checks."""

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

    @staticmethod
    def _sqlstate(error):
        cause = getattr(error, "__cause__", None)
        return getattr(cause, "sqlstate", None) or getattr(cause, "pgcode", None)

    def _pg_snapshot(self, tables, *, include_guard_procs=False):
        with connection.cursor() as cursor:
            cursor.execute("SELECT app, name FROM django_migrations ORDER BY app, name")
            applied = cursor.fetchall()
            cursor.execute(
                """
                SELECT table_name, column_name, is_nullable, data_type
                FROM information_schema.columns
                WHERE table_schema = 'public' AND table_name = ANY(%s)
                ORDER BY table_name, ordinal_position
                """,
                [list(tables)],
            )
            columns = cursor.fetchall()
            cursor.execute(
                """
                SELECT c.relname, con.conname, con.contype, pg_get_constraintdef(con.oid)
                FROM pg_constraint con
                JOIN pg_class c ON c.oid = con.conrelid
                JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = 'public' AND c.relname = ANY(%s)
                ORDER BY 1, 2
                """,
                [list(tables)],
            )
            constraints = cursor.fetchall()
            cursor.execute(
                """
                SELECT tablename, indexname, indexdef
                FROM pg_indexes
                WHERE schemaname = 'public' AND tablename = ANY(%s)
                ORDER BY 1, 2
                """,
                [list(tables)],
            )
            indexes = cursor.fetchall()
            cursor.execute(
                """
                SELECT c.relname, t.tgname, pg_get_triggerdef(t.oid)
                FROM pg_trigger t
                JOIN pg_class c ON c.oid = t.tgrelid
                JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE NOT t.tgisinternal
                  AND n.nspname = 'public'
                  AND c.relname = ANY(%s)
                ORDER BY 1, 2
                """,
                [list(tables)],
            )
            triggers = cursor.fetchall()
            guard_procs = []
            if include_guard_procs:
                cursor.execute(
                    """
                    SELECT p.proname, p.prosrc, p.proconfig
                    FROM pg_proc p
                    JOIN pg_namespace n ON n.oid = p.pronamespace
                    WHERE n.nspname = 'public'
                      AND p.proname IN (
                          'validate_box_local_id_alias',
                          'validate_box_local_id_insert',
                          'validate_box_local_id_update'
                      )
                    ORDER BY p.proname
                    """
                )
                guard_procs = cursor.fetchall()
            rows = {}
            for table in tables:
                q_table = connection.ops.quote_name(table)
                cursor.execute(
                    f"SELECT to_jsonb(t)::text FROM public.{q_table} t ORDER BY t.id"
                )
                rows[table] = [row[0] for row in cursor.fetchall()]
        return {
            "migrations": applied,
            "columns": columns,
            "constraints": constraints,
            "indexes": indexes,
            "triggers": triggers,
            "guard_procs": guard_procs,
            "rows": rows,
        }

    def _seed_single_org_cultures_data(self, apps, *, pre_0039):
        Org = apps.get_model("organizations", "Organization")
        SpeciesModel = apps.get_model("taxonomy", "Species")
        StrainModel = apps.get_model("taxonomy", "Strain")
        ZoneModel = apps.get_model("cultures", "ThermalZone")
        BoxModel = apps.get_model("cultures", "Box")
        AliasModel = apps.get_model("cultures", "BoxLocalIdAlias")
        NamespaceModel = apps.get_model("cultures", "BoxCodeNamespace")
        TagModel = apps.get_model("cultures", "IdentificationTag")

        org = Org.objects.create(name="Atomic PG Lab", slug="atomic-pg-lab")
        species = SpeciesModel.objects.create(scientific_name="Atomica testa")
        strain = StrainModel.objects.create(
            organization=org, species=species, code="ATM-LAB-1"
        )
        zone = ZoneModel.objects.create(organization=org, name="Atomic Room")
        box = BoxModel.objects.create(
            organization=org,
            strain=strain,
            thermal_zone=zone,
            global_code="ATM-LAB-1.001",
            previous_global_code="ATM-OLD-1.001",
            box_number="001",
            volume_liters=0,
        )
        if pre_0039:
            AliasModel.objects.create(box=box, code="ATM-ALIAS-1.001")
            NamespaceModel.objects.create(namespace="ATM-LAB-1", high_water=4)
            NamespaceModel.objects.create(namespace="ATM-OLD-1", high_water=2)
            NamespaceModel.objects.create(namespace="ATM-ORPHAN-1", high_water=1)
            TagModel.objects.create(box=box, tag_type="qr", code="QR-ATM-BOX-1")
            TagModel.objects.create(
                thermal_zone=zone, tag_type="qr", code="QR-ATM-ZONE-1"
            )
        else:
            AliasModel.objects.create(organization=org, box=box, code="ATM-ALIAS-1.001")
            NamespaceModel.objects.create(
                organization=org, namespace="ATM-LAB-1", high_water=4
            )
            NamespaceModel.objects.create(
                organization=org, namespace="ATM-OLD-1", high_water=2
            )
            NamespaceModel.objects.create(
                organization=org, namespace="ATM-ORPHAN-1", high_water=1
            )
            TagModel.objects.create(
                organization=org, box=box, tag_type="qr", code="QR-ATM-BOX-1"
            )
            TagModel.objects.create(
                organization=org,
                thermal_zone=zone,
                tag_type="qr",
                code="QR-ATM-ZONE-1",
            )
        return org, box

    def _assert_locked_table_fails_quickly(self, table, action):
        holding, release = Event(), Event()
        q_table = connection.ops.quote_name(table)

        def hold_access_share():
            close_old_connections()
            try:
                with transaction.atomic():
                    with connection.cursor() as cursor:
                        cursor.execute(
                            f"LOCK TABLE public.{q_table} IN ACCESS SHARE MODE"
                        )
                    holding.set()
                    if not release.wait(timeout=15):
                        raise AssertionError("Competing lock holder was not released")
            finally:
                connection.close()

        with ThreadPoolExecutor(max_workers=1) as pool:
            future = pool.submit(hold_access_share)
            try:
                self.assertTrue(holding.wait(timeout=10))
                started = monotonic()
                with self.assertRaises(DatabaseError) as caught:
                    action()
                elapsed = monotonic() - started
            finally:
                release.set()
                future.result(timeout=15)

        self.assertEqual(self._sqlstate(caught.exception), "55P03")
        self.assertLess(elapsed, 8.0)

    def _fail_after(self, real_fn, label):
        def wrapped(apps, schema_editor):
            real_fn(apps, schema_editor)
            raise _InjectedMigrationFailure(label)

        return wrapped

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

    def _box_1902_apply(self):
        """Complete definition of the installed function, or None if absent."""
        with connection.cursor() as cursor:
            cursor.execute(
                """
                SELECT p.prosrc, pg_catalog.pg_get_functiondef(p.oid),
                       p.proowner::regrole::text, p.proacl::text, p.prosecdef,
                       p.proconfig, p.provolatile,
                       obj_description(p.oid, 'pg_proc')
                FROM pg_catalog.pg_proc p
                WHERE p.oid = to_regprocedure('public.box_1902_apply_v2(bigint,text)')
                """
            )
            return cursor.fetchone()

    def _sha(self, definition):
        return hashlib.sha256(definition[0].encode()).hexdigest()

    def _rewrite(self, *, scoped):
        with connection.schema_editor(atomic=False) as editor:
            _NAMESPACE_MIGRATION._rewrite_box_1902_apply(editor, scoped=scoped)

    def test_box_1902_apply_forward_reverse_forward_restores_complete_definition(
        self,
    ):
        scoped = self._box_1902_apply()
        self.assertIsNotNone(scoped, "the CI template installs measurements.0018")
        self.assertEqual(
            self._sha(scoped), _NAMESPACE_MIGRATION.BOX_1902_APPLY_SCOPED_SHA256
        )
        self.assertEqual(scoped[2], box_1902_sql.OWNER)
        self.assertTrue(scoped[4])

        self.migrate_to(cultures=BEFORE_CULTURES)
        unscoped = self._box_1902_apply()
        self.assertEqual(
            self._sha(unscoped), _NAMESPACE_MIGRATION.BOX_1902_APPLY_GLOBAL_SHA256
        )
        # Only the source changed: owner, privileges, SECURITY DEFINER, settings,
        # volatility and comment are those installed by the provisioning.
        self.assertEqual(unscoped[2:], scoped[2:])
        self.assertEqual(unscoped[1], scoped[1].replace(scoped[0], unscoped[0], 1))

        self.migrate_to(cultures=AFTER_CULTURES)
        self.assertEqual(self._box_1902_apply(), scoped)
        self.migrate_to(cultures=BEFORE_CULTURES)
        self.assertEqual(self._box_1902_apply(), unscoped)
        self.migrate_to(cultures=AFTER_CULTURES)
        self.assertEqual(self._box_1902_apply(), scoped)

    def test_box_1902_apply_is_replaced_only_by_its_owner_role(self):
        before = self._box_1902_apply()
        with transaction.atomic():
            with connection.cursor() as cursor:
                cursor.execute(f"SET LOCAL ROLE {box_1902_sql.MIGRATOR}")
            # SET-only membership does not confer ownership without SET ROLE.
            with self.assertRaisesMessage(RuntimeError, "cannot act as its owner"):
                self._rewrite(scoped=False)
            self.assertEqual(self._box_1902_apply(), before)
            with connection.cursor() as cursor:
                cursor.execute(f"SET LOCAL ROLE {box_1902_sql.OWNER}")
                cursor.execute("SELECT session_user, current_user")
                self.assertEqual(cursor.fetchone()[1], box_1902_sql.OWNER)
            self._rewrite(scoped=False)
            self.assertEqual(
                self._sha(self._box_1902_apply()),
                _NAMESPACE_MIGRATION.BOX_1902_APPLY_GLOBAL_SHA256,
            )
            self._rewrite(scoped=True)
            self.assertEqual(self._box_1902_apply(), before)
            transaction.set_rollback(True)

    def test_box_1902_apply_absent_is_left_absent_both_ways(self):
        with transaction.atomic():
            with connection.cursor() as cursor:
                cursor.execute("DROP FUNCTION public.box_1902_apply_v2(bigint, text)")
            for scoped in (True, False):
                with CaptureQueriesContext(connection) as queries:
                    self._rewrite(scoped=scoped)
                self.assertFalse(
                    any("CREATE OR REPLACE" in q["sql"].upper() for q in queries)
                )
                self.assertIsNone(self._box_1902_apply())
            transaction.set_rollback(True)

    def test_box_1902_apply_unexpected_source_is_refused_without_change(self):
        original = self._box_1902_apply()
        tampered_source = original[0] + "-- local edit\n"
        with connection.cursor() as cursor:
            cursor.execute(original[1].replace(original[0], tampered_source, 1))
        self.addCleanup(self._restore_box_1902_apply, original)
        tampered = self._box_1902_apply()
        self.assertEqual(tampered[2:], original[2:])
        for scoped in (True, False):
            with transaction.atomic():
                with self.assertRaisesMessage(RuntimeError, "nothing was changed"):
                    self._rewrite(scoped=scoped)
            self.assertEqual(self._box_1902_apply(), tampered)
        # Through the migration: the reverse is refused and nothing is unapplied.
        with self.assertRaisesMessage(RuntimeError, "is not the expected definition"):
            self.migrate_to(cultures=BEFORE_CULTURES)
        self.assertIn(
            AFTER_CULTURES, MigrationExecutor(connection).loader.applied_migrations
        )
        self.assertEqual(self._box_1902_apply(), tampered)

    def _restore_box_1902_apply(self, original):
        with connection.cursor() as cursor:
            cursor.execute(original[1])
        self.assertEqual(self._box_1902_apply(), original)

    def _catalog(self):
        tables = (*_CULTURES_MIGRATION_TABLES, "taxonomy_strain")
        with connection.cursor() as cursor:
            cursor.execute(
                """
                SELECT table_name, column_name, is_nullable, data_type,
                       character_maximum_length, column_default
                FROM information_schema.columns
                WHERE table_schema = 'public' AND table_name = ANY(%s)
                ORDER BY table_name, column_name
                """,
                [list(tables)],
            )
            columns = cursor.fetchall()
            cursor.execute(
                """
                SELECT c.relname, con.conname, con.contype, con.condeferrable,
                       con.condeferred, pg_get_constraintdef(con.oid)
                FROM pg_constraint con JOIN pg_class c ON c.oid = con.conrelid
                JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = 'public' AND c.relname = ANY(%s)
                ORDER BY 1, 2
                """,
                [list(tables)],
            )
            constraints = cursor.fetchall()
            cursor.execute(
                "SELECT tablename, indexname, indexdef FROM pg_indexes "
                "WHERE schemaname = 'public' AND tablename = ANY(%s) ORDER BY 1, 2",
                [list(tables)],
            )
            indexes = cursor.fetchall()
            cursor.execute(
                """
                SELECT c.relname, t.tgname, t.tgenabled, pg_get_triggerdef(t.oid)
                FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
                JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE NOT t.tgisinternal AND n.nspname = 'public'
                  AND c.relname = ANY(%s)
                ORDER BY 1, 2
                """,
                [list(tables)],
            )
            triggers = cursor.fetchall()
            cursor.execute(
                """
                SELECT c.relname, c.relowner::regrole::text, c.relacl::text,
                       obj_description(c.oid, 'pg_class')
                FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                WHERE n.nspname = 'public' AND c.relname = ANY(%s)
                ORDER BY 1
                """,
                [list(tables)],
            )
            relations = cursor.fetchall()
            cursor.execute(
                """
                SELECT p.oid::regprocedure::text, pg_get_functiondef(p.oid),
                       p.proowner::regrole::text, p.proacl::text,
                       obj_description(p.oid, 'pg_proc')
                FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                WHERE n.nspname = 'public' AND p.prokind IN ('f', 'p')
                ORDER BY 1
                """
            )
            functions = cursor.fetchall()
        return {
            "columns": columns,
            "constraints": constraints,
            "indexes": indexes,
            "triggers": triggers,
            "relations": relations,
            "functions": functions,
        }

    def test_cultures_0039_and_taxonomy_0019_reverse_restores_complete_catalog(self):
        self.migrate_to(cultures=BEFORE_CULTURES, taxonomy=BEFORE_TAXONOMY)
        before = self._catalog()
        self.migrate_to(cultures=AFTER_CULTURES, taxonomy=AFTER_TAXONOMY)
        after = self._catalog()
        self.assertNotEqual(after["constraints"], before["constraints"])
        self.migrate_to(cultures=BEFORE_CULTURES, taxonomy=BEFORE_TAXONOMY)
        reverted = self._catalog()
        for key in before:
            self.assertEqual(reverted[key], before[key], key)
        self.migrate_to(cultures=AFTER_CULTURES, taxonomy=AFTER_TAXONOMY)
        reapplied = self._catalog()
        for key in after:
            self.assertEqual(reapplied[key], after[key], key)

    def test_taxonomy_0019_atomic_forward_failure_and_restart(self):
        before_apps = self.migrate_to(taxonomy=BEFORE_TAXONOMY)
        Org = before_apps.get_model("organizations", "Organization")
        SpeciesModel = before_apps.get_model("taxonomy", "Species")
        StrainModel = before_apps.get_model("taxonomy", "Strain")
        org = Org.objects.create(name="Tax Atomic Fwd", slug="tax-atomic-fwd")
        species = SpeciesModel.objects.create(scientific_name="Taxatomica fwd")
        StrainModel.objects.create(organization=org, species=species, code="TAX-FWD-1")
        StrainModel.objects.create(
            organization=None, species=species, code="TAX-FWD-UNOWNED"
        )

        before = self._pg_snapshot(("taxonomy_strain",))

        data_op = _find_run_python(
            _TAXONOMY_MIGRATION.Migration,
            code=_TAXONOMY_MIGRATION.verify_no_per_org_duplicates,
        )
        with (
            patch.object(
                data_op,
                "code",
                self._fail_after(
                    _TAXONOMY_MIGRATION.verify_no_per_org_duplicates,
                    "after taxonomy.0019 data check",
                ),
            ),
            self.assertRaises(_InjectedMigrationFailure),
        ):
            self.migrate_to(taxonomy=AFTER_TAXONOMY)
        self.assertEqual(self._pg_snapshot(("taxonomy_strain",)), before)

        constraint_op = _find_run_python(
            _TAXONOMY_MIGRATION.Migration,
            code=_TAXONOMY_MIGRATION.drop_legacy_constraint,
        )
        with (
            patch.object(
                constraint_op,
                "code",
                self._fail_after(
                    _TAXONOMY_MIGRATION.drop_legacy_constraint,
                    "after taxonomy.0019 constraints",
                ),
            ),
            self.assertRaises(_InjectedMigrationFailure),
        ):
            self.migrate_to(taxonomy=AFTER_TAXONOMY)
        self.assertEqual(self._pg_snapshot(("taxonomy_strain",)), before)

        after_apps = self.migrate_to(taxonomy=AFTER_TAXONOMY)
        self.assertIn(
            AFTER_TAXONOMY, MigrationExecutor(connection).loader.applied_migrations
        )
        self.assertEqual(after_apps.get_model("taxonomy", "Strain").objects.count(), 2)

    def test_taxonomy_0019_atomic_reverse_failure_and_restart(self):
        org = Organization.objects.create(name="Tax Atomic Rev", slug="tax-atomic-rev")
        species = Species.objects.create(scientific_name="Taxatomica rev")
        Strain.objects.create(organization=org, species=species, code="TAX-REV-1")
        Strain.objects.create(
            organization=None, species=species, code="TAX-REV-UNOWNED"
        )

        before = self._pg_snapshot(("taxonomy_strain",))

        data_op = _find_run_python(
            _TAXONOMY_MIGRATION.Migration,
            reverse_code=_TAXONOMY_MIGRATION.refuse_lossy_reverse,
        )
        with (
            patch.object(
                data_op,
                "reverse_code",
                self._fail_after(
                    _TAXONOMY_MIGRATION.refuse_lossy_reverse,
                    "after taxonomy.0019 reverse data check",
                ),
            ),
            self.assertRaises(_InjectedMigrationFailure),
        ):
            self.migrate_to(taxonomy=BEFORE_TAXONOMY)
        self.assertEqual(self._pg_snapshot(("taxonomy_strain",)), before)

        constraint_op = _find_run_python(
            _TAXONOMY_MIGRATION.Migration,
            reverse_code=_TAXONOMY_MIGRATION.remove_owned_index,
        )
        with (
            patch.object(
                constraint_op,
                "reverse_code",
                self._fail_after(
                    _TAXONOMY_MIGRATION.remove_owned_index,
                    "after taxonomy.0019 reverse constraints",
                ),
            ),
            self.assertRaises(_InjectedMigrationFailure),
        ):
            self.migrate_to(taxonomy=BEFORE_TAXONOMY)
        self.assertEqual(self._pg_snapshot(("taxonomy_strain",)), before)

        reverted_apps = self.migrate_to(taxonomy=BEFORE_TAXONOMY)
        self.assertNotIn(
            AFTER_TAXONOMY, MigrationExecutor(connection).loader.applied_migrations
        )
        self.assertEqual(
            reverted_apps.get_model("taxonomy", "Strain").objects.count(), 2
        )

    def test_taxonomy_0019_locked_table_fails_quickly_forward_and_reverse(self):
        before_apps = self.migrate_to(taxonomy=BEFORE_TAXONOMY)
        Org = before_apps.get_model("organizations", "Organization")
        SpeciesModel = before_apps.get_model("taxonomy", "Species")
        StrainModel = before_apps.get_model("taxonomy", "Strain")
        org = Org.objects.create(name="Tax Lock Lab", slug="tax-lock-lab")
        species = SpeciesModel.objects.create(scientific_name="Taxlockia testa")
        StrainModel.objects.create(organization=org, species=species, code="TAX-LCK-1")

        before_fwd = self._pg_snapshot(("taxonomy_strain",))
        self._assert_locked_table_fails_quickly(
            "taxonomy_strain", lambda: self.migrate_to(taxonomy=AFTER_TAXONOMY)
        )
        self.assertEqual(self._pg_snapshot(("taxonomy_strain",)), before_fwd)

        self.migrate_to(taxonomy=AFTER_TAXONOMY)
        before_rev = self._pg_snapshot(("taxonomy_strain",))
        self._assert_locked_table_fails_quickly(
            "taxonomy_strain", lambda: self.migrate_to(taxonomy=BEFORE_TAXONOMY)
        )
        self.assertEqual(self._pg_snapshot(("taxonomy_strain",)), before_rev)

    def test_cultures_0039_atomic_forward_failure_and_restart(self):
        before_apps = self.migrate_to(cultures=BEFORE_CULTURES)
        org, box = self._seed_single_org_cultures_data(before_apps, pre_0039=True)
        before = self._pg_snapshot(_CULTURES_MIGRATION_TABLES, include_guard_procs=True)

        data_op = _find_run_python(
            _NAMESPACE_MIGRATION.Migration,
            code=_NAMESPACE_MIGRATION.migrate_box_code_namespace_forward,
        )
        with (
            patch.object(
                data_op,
                "code",
                self._fail_after(
                    _NAMESPACE_MIGRATION.migrate_box_code_namespace_forward,
                    "after cultures.0039 namespace backfill",
                ),
            ),
            self.assertRaises(_InjectedMigrationFailure),
        ):
            self.migrate_to(cultures=AFTER_CULTURES)
        self.assertEqual(
            self._pg_snapshot(_CULTURES_MIGRATION_TABLES, include_guard_procs=True),
            before,
        )

        constraint_op = _find_run_python(
            _NAMESPACE_MIGRATION.Migration,
            code=_NAMESPACE_MIGRATION._install_scoped_guards,
        )
        with (
            patch.object(
                constraint_op,
                "code",
                self._fail_after(
                    _NAMESPACE_MIGRATION._install_scoped_guards,
                    "after cultures.0039 constraints and guards",
                ),
            ),
            self.assertRaises(_InjectedMigrationFailure),
        ):
            self.migrate_to(cultures=AFTER_CULTURES)
        self.assertEqual(
            self._pg_snapshot(_CULTURES_MIGRATION_TABLES, include_guard_procs=True),
            before,
        )

        after_apps = self.migrate_to(cultures=AFTER_CULTURES)
        self.assertIn(
            AFTER_CULTURES, MigrationExecutor(connection).loader.applied_migrations
        )
        self.assertEqual(
            after_apps.get_model("cultures", "Box")
            .objects.get(pk=box.pk)
            .volume_liters,
            0,
        )
        self.assertEqual(
            after_apps.get_model("cultures", "BoxLocalIdAlias")
            .objects.get(code="ATM-ALIAS-1.001")
            .organization_id,
            org.pk,
        )
        self.assertEqual(
            after_apps.get_model("cultures", "BoxCodeNamespace")
            .objects.filter(organization_id=org.pk)
            .count(),
            3,
        )
        self.assertEqual(
            after_apps.get_model("cultures", "IdentificationTag")
            .objects.filter(organization_id=org.pk)
            .count(),
            2,
        )

    def test_cultures_0039_atomic_reverse_failure_and_restart(self):
        after_apps = self.migrate_to(cultures=AFTER_CULTURES)
        self._seed_single_org_cultures_data(after_apps, pre_0039=False)
        before = self._pg_snapshot(_CULTURES_MIGRATION_TABLES, include_guard_procs=True)

        data_op = _find_run_python(
            _NAMESPACE_MIGRATION.Migration,
            reverse_code=_NAMESPACE_MIGRATION.refuse_lossy_reverse,
        )
        with (
            patch.object(
                data_op,
                "reverse_code",
                self._fail_after(
                    _NAMESPACE_MIGRATION.refuse_lossy_reverse,
                    "after cultures.0039 reverse data check",
                ),
            ),
            self.assertRaises(_InjectedMigrationFailure),
        ):
            self.migrate_to(cultures=BEFORE_CULTURES)
        self.assertEqual(
            self._pg_snapshot(_CULTURES_MIGRATION_TABLES, include_guard_procs=True),
            before,
        )

        constraint_op = _find_run_python(
            _NAMESPACE_MIGRATION.Migration,
            reverse_code=_NAMESPACE_MIGRATION.migrate_box_global_code_reverse,
        )
        with (
            patch.object(
                constraint_op,
                "reverse_code",
                self._fail_after(
                    _NAMESPACE_MIGRATION.migrate_box_global_code_reverse,
                    "after cultures.0039 reverse constraints",
                ),
            ),
            self.assertRaises(_InjectedMigrationFailure),
        ):
            self.migrate_to(cultures=BEFORE_CULTURES)
        self.assertEqual(
            self._pg_snapshot(_CULTURES_MIGRATION_TABLES, include_guard_procs=True),
            before,
        )

        reverted_apps = self.migrate_to(cultures=BEFORE_CULTURES)
        self.assertNotIn(
            AFTER_CULTURES, MigrationExecutor(connection).loader.applied_migrations
        )
        self.assertEqual(reverted_apps.get_model("cultures", "Box").objects.count(), 1)
        self.assertEqual(
            reverted_apps.get_model("cultures", "BoxLocalIdAlias").objects.count(), 1
        )
        self.assertEqual(
            reverted_apps.get_model("cultures", "BoxCodeNamespace").objects.count(), 3
        )
        self.assertEqual(
            reverted_apps.get_model("cultures", "IdentificationTag").objects.count(), 2
        )

    def test_cultures_0039_locked_table_fails_quickly_forward_and_reverse(self):
        before_apps = self.migrate_to(cultures=BEFORE_CULTURES)
        self._seed_single_org_cultures_data(before_apps, pre_0039=True)
        before_fwd = self._pg_snapshot(
            _CULTURES_MIGRATION_TABLES, include_guard_procs=True
        )
        self._assert_locked_table_fails_quickly(
            "cultures_box", lambda: self.migrate_to(cultures=AFTER_CULTURES)
        )
        self.assertEqual(
            self._pg_snapshot(_CULTURES_MIGRATION_TABLES, include_guard_procs=True),
            before_fwd,
        )

        self.migrate_to(cultures=AFTER_CULTURES)
        before_rev = self._pg_snapshot(
            _CULTURES_MIGRATION_TABLES, include_guard_procs=True
        )
        self._assert_locked_table_fails_quickly(
            "cultures_box", lambda: self.migrate_to(cultures=BEFORE_CULTURES)
        )
        self.assertEqual(
            self._pg_snapshot(_CULTURES_MIGRATION_TABLES, include_guard_procs=True),
            before_rev,
        )


class SharedBoxCodeDonationRepairHistorySearchTests(DonationStepsBase):
    """Two institutions hold the same Local ID; each workflow touches its own box."""

    def day(self, day):
        return date(2026, 9, day)

    def at(self, day):
        return datetime.combine(
            self.day(day), time(12), tzinfo=timezone.get_default_timezone()
        )

    def setUp(self):
        super().setUp()
        self.code = self.box.global_code
        strain_b = Strain.objects.create(
            species=self.species, organization=self.org_b, code=self.strain.code
        )
        # Same Local ID at the receiving institution, with its own history.
        self.twin = Box.objects.create(
            organization=self.org_b,
            strain=strain_b,
            global_code=self.code,
            box_number=self.box.box_number,
            thermal_zone=self.zone_b,
            entered_on=self.day(1),
        )
        BoxLocation.objects.create(
            box=self.twin, thermal_zone=self.zone_b, starts_at=self.at(1)
        )
        BiologicalMeasurement.objects.create(
            box=self.twin, user=self.admin_b, measured_on=self.day(1), polyp_count=0
        )
        Box.objects.filter(pk__in=[self.box.pk, self.twin.pk]).update(
            created_on=self.day(1), entered_on=self.day(1), planned_weekday=1
        )
        BoxLocation.objects.filter(pk=self.location.pk).update(starts_at=self.at(1))
        BiologicalMeasurement.objects.filter(pk=self.measurement.pk).update(
            measured_on=self.day(1),
            week_start=BiologicalMeasurement.week_start_for(self.day(1)),
        )
        # The same former code is registered in both institutions.
        register_box_local_id_alias(
            box=self.box, code="STP-OLD.001", organization_id=self.org_a.pk
        )
        register_box_local_id_alias(
            box=self.twin, code="STP-OLD.001", organization_id=self.org_b.pk
        )
        # One person administers both institutions; the active one decides.
        self.bridge = get_user_model().objects.create_user(
            username="step-bridge", email="bridge@example.test", password="pw"
        )
        for org in (self.org_a, self.org_b):
            OrganizationMembership.objects.create(
                user=self.bridge, organization=org, role=Role.ADMIN
            )
        # Both boxes get an identical inactive period, audited under the same code.
        self.stops = {}
        for box, user, zone in (
            (self.box, self.admin_a, self.zone_a1),
            (self.twin, self.admin_b, self.zone_b),
        ):
            box.refresh_from_db()
            with mock.patch("django.utils.timezone.now", return_value=self.at(7)):
                deactivate_box(box=box, user=user, reason="Incorrect")
            self.stops[box.pk] = AuditLog.objects.get(
                organization_id=box.organization_id,
                metadata__transition="active->inactive",
            )
            box.refresh_from_db()
            with mock.patch("django.utils.timezone.now", return_value=self.at(9)):
                reactivate_box(box=box, thermal_zone=zone, user=user)
        self.assertEqual(
            AuditLog.objects.filter(object_type="box", object_id=self.code)
            .values("organization_id")
            .distinct()
            .count(),
            2,
        )

    def selection(self, box, actor, stop):
        return dict(
            organization_id=box.organization_id,
            actor_id=actor.pk,
            box_id=box.pk,
            stop_audit_id=stop.pk,
            operation="cancel_pair",
        )

    def search(self, org, query):
        client = self.client_for(self.bridge, org)
        response = client.get(reverse("api_box_list"), {"q": query})
        self.assertEqual(response.status_code, 200, response.data)
        rows = (
            response.data["results"]
            if isinstance(response.data, dict)
            else (response.data)
        )
        return {row["id"] for row in rows}

    def journal_box_codes(self, org, box):
        response = self.client_for(self.bridge, org).get(
            reverse("api_account_audit_journal"), {"period": "all"}
        )
        self.assertEqual(response.status_code, 200, response.data)
        return set(
            AuditJournalProjection.objects.filter(
                audit__organization=org, box_id=box.pk
            ).values_list("action_code", flat=True)
        )

    def test_donation_repair_history_and_search_touch_only_their_own_box(self):
        twin_before = Box.objects.values(
            "status",
            "thermal_zone_id",
            "polyp_state_revision",
            "movement_history_revision",
        ).get(pk=self.twin.pk)

        # Search: the same current and former code resolve per active institution.
        for query in (self.code, "STP-OLD.001"):
            self.assertEqual(self.search(self.org_a, query), {self.box.pk})
            self.assertEqual(self.search(self.org_b, query), {self.twin.pk})

        # Repair: the other institution's stop audit is never a candidate.
        with self.assertRaises(InactiveStatusRepairRefused):
            plan_inactive_status_repair(
                **self.selection(self.box, self.admin_a, self.stops[self.twin.pk])
            )
        with self.assertRaises(InactiveStatusRepairRefused):
            plan_inactive_status_repair(
                **self.selection(self.twin, self.admin_b, self.stops[self.box.pk])
            )
        selection = self.selection(self.box, self.admin_a, self.stops[self.box.pk])
        with mock.patch("django.utils.timezone.now", return_value=self.at(10)):
            plan = plan_inactive_status_repair(**selection)
            apply_inactive_status_repair(
                **selection, expected_fingerprint=plan["fingerprint"]
            )
        # The twin's identical inactive period is untouched and still repairable.
        with mock.patch("django.utils.timezone.now", return_value=self.at(10)):
            twin_plan = plan_inactive_status_repair(
                **self.selection(self.twin, self.admin_b, self.stops[self.twin.pk])
            )
        self.assertTrue(twin_plan["fingerprint"])
        self.assertFalse(
            AuditLog.objects.filter(
                organization=self.org_b,
                description__startswith="Box inactive status repaired",
            ).exists()
        )

        # Donation to the institution that holds the twin.
        self.box.refresh_from_db()
        with mock.patch("django.utils.timezone.now", return_value=self.at(17)):
            pid = self.propose().data["proposal_id"]
            accepted = self.client_for(self.admin_b, self.org_b).post(
                accept_url(pid), {"expected_revision": 1}, format="json"
            )
            self.assertEqual(accepted.status_code, 200, accepted.data)
            handed = self.client_for(self.admin_a, self.org_a).post(
                handover_url(pid),
                {"expected_revision": 2, "handover_date": self.day(16).isoformat()},
                format="json",
            )
            self.assertEqual(handed.status_code, 200, handed.data)
        proposal = BoxDonationProposal.objects.get(proposal_id=pid)
        self.assertEqual(proposal.source_box_id, self.box.pk)
        self.assertEqual(proposal.state, BoxDonationProposal.State.GIVEN)
        self.box.refresh_from_db()
        self.assertEqual(self.box.status, Box.Status.TRANSFERRED)
        self.assertEqual(
            Box.objects.values(
                "status",
                "thermal_zone_id",
                "polyp_state_revision",
                "movement_history_revision",
            ).get(pk=self.twin.pk),
            twin_before,
        )

        # History: each box shows only its own audits.
        box_events = box_history(box=self.box, user=self.admin_a)["events"]
        twin_events = box_history(box=self.twin, user=self.admin_b)["events"]
        self.assertFalse(any(e["kind"] == "deactivation" for e in box_events))
        self.assertTrue(any(e["kind"] == "deactivation" for e in twin_events))
        self.assertFalse(any("donation" in e["kind"] for e in twin_events))

        # Journal and box modifications: nothing crosses through the shared code.
        self.assertIn(
            "box_inactive_status_repaired", self.journal_box_codes(self.org_a, self.box)
        )
        twin_codes = self.journal_box_codes(self.org_b, self.twin)
        self.assertTrue({"box_deactivated", "box_reactivated"} <= twin_codes)
        self.assertFalse(
            {"box_inactive_status_repaired", "box_donation_given"} & twin_codes
        )
        self.assertFalse(
            AuditJournalProjection.objects.filter(
                audit__organization=self.org_b, box_id=self.box.pk
            ).exists()
        )
        modifications = {}
        for org, box in ((self.org_a, self.box), (self.org_b, self.twin)):
            response = self.client_for(self.bridge, org).get(
                reverse("api_box_modifications", args=[box.pk])
            )
            self.assertEqual(response.status_code, 200, response.data)
            modifications[org.pk] = [
                row["action_code"] for row in response.data["results"]
            ]
        self.assertEqual(
            modifications,
            {self.org_a.pk: ["box_inactive_status_repaired"], self.org_b.pk: []},
        )
        # Each institution still resolves its own representation of the code.
        self.assertNotIn(self.box.pk, self.search(self.org_b, self.code))
        self.assertEqual(self.search(self.org_b, "STP-OLD.001"), {self.twin.pk})
        self.assertNotIn(self.twin.pk, self.search(self.org_a, self.code))
