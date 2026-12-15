"""Tests for Admin-only institutional Strain editing (PATCH /api/admin/strains/<id>/)."""

from datetime import date
from decimal import Decimal
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.test import TestCase
from django.urls import reverse
from rest_framework.test import APIClient

from apps.accounts.models import OrganizationMembership
from apps.audit.journal_projection import ensure_journal_projections
from apps.audit.models import AuditLog
from apps.cultures.models import Box
from apps.measurements.models import BiologicalMeasurement
from apps.organizations.models import Organization
from apps.taxonomy.models import (
    BiologicalProvenance,
    GlobalStrainIdentity,
    LocalStrainIdentity,
    OrganizationProvenanceCode,
    OrganizationSpeciesCode,
    Origin,
    Species,
    Strain,
    StrainTranslation,
)

EDIT_URL = "api_admin_strain_detail"


class InstitutionStrainEditTestBase(TestCase):
    def setUp(self):
        User = get_user_model()
        self.org_a = Organization.objects.create(name="Lab A", slug="lab-a")
        self.org_b = Organization.objects.create(name="Lab B", slug="lab-b")

        self.admin_a = User.objects.create_user(
            username="se_admin_a",
            email="se_admin_a@example.org",
            password="test-password-123",
        )
        self.tech_a = User.objects.create_user(
            username="se_tech_a",
            email="se_tech_a@example.org",
            password="test-password-123",
        )
        self.viewer_a = User.objects.create_user(
            username="se_viewer_a",
            email="se_viewer_a@example.org",
            password="test-password-123",
        )
        self.admin_b = User.objects.create_user(
            username="se_admin_b",
            email="se_admin_b@example.org",
            password="test-password-123",
        )
        self.outsider = User.objects.create_user(
            username="se_outsider",
            email="se_outsider@example.org",
            password="test-password-123",
        )

        OrganizationMembership.objects.create(
            user=self.admin_a,
            organization=self.org_a,
            role=OrganizationMembership.Role.ADMIN,
        )
        OrganizationMembership.objects.create(
            user=self.tech_a,
            organization=self.org_a,
            role=OrganizationMembership.Role.LAB_TECHNICIAN,
        )
        OrganizationMembership.objects.create(
            user=self.viewer_a,
            organization=self.org_a,
            role=OrganizationMembership.Role.VIEWER,
        )
        OrganizationMembership.objects.create(
            user=self.admin_b,
            organization=self.org_b,
            role=OrganizationMembership.Role.ADMIN,
        )

        self.species = Species.objects.create(scientific_name="Aurelia aurita")
        self.species_code_a = OrganizationSpeciesCode.objects.create(
            organization=self.org_a, species=self.species, code="AUR"
        )
        self.provenance = BiologicalProvenance.objects.create(name="Brest")
        self.prov_code_a = OrganizationProvenanceCode.objects.create(
            organization=self.org_a,
            biological_provenance=self.provenance,
            code="BRE",
            country_code="FR",
            location_label="Brest",
            location_key="brest",
        )
        self.global_identity = GlobalStrainIdentity.objects.create()
        self.strain_a = Strain.objects.create(
            species=self.species,
            organization=self.org_a,
            global_identity=self.global_identity,
            code="AUR-BRE-1",
            number=1,
            origin_code="BRE",
        )
        self.local_identity = LocalStrainIdentity.objects.create(
            strain=self.strain_a,
            species_code_assignment=self.species_code_a,
            provenance_code_assignment=self.prov_code_a,
        )
        self.strain_b = Strain.objects.create(
            species=self.species,
            organization=self.org_b,
            code="AUR-PAR-1",
            number=1,
            origin_code="PAR",
        )
        self.legacy_unowned = Strain.objects.create(
            species=self.species,
            organization=None,
            code="AUR-LEG-1",
            number=1,
            origin_code="LEG",
        )
        Box.objects.create(
            organization=self.org_a,
            strain=self.legacy_unowned,
            global_code="AUR-LEG-1.001",
            status=Box.Status.ACTIVE,
        )
        self.client = APIClient()

    def patch_strain(self, strain_id, payload, *, user=None, org=None):
        user = user or self.admin_a
        self.client.force_authenticate(user=user)
        headers = {}
        if org is not None:
            headers["HTTP_X_ORGANIZATION_ID"] = str(org.pk)
        return self.client.patch(
            reverse(EDIT_URL, kwargs={"strain_id": strain_id}),
            payload,
            format="json",
            **headers,
        )


class InstitutionStrainEditPermissionsAndScopeTests(InstitutionStrainEditTestBase):
    def test_technician_viewer_and_outsider_are_refused(self):
        for user in (self.tech_a, self.viewer_a, self.outsider, self.admin_b):
            with self.subTest(user=user.username):
                response = self.patch_strain(
                    self.strain_a.pk,
                    {"expected_revision": 1, "notes": "Blocked"},
                    user=user,
                    org=self.org_a,
                )
                self.assertEqual(response.status_code, 403)
        self.strain_a.refresh_from_db()
        self.assertEqual(self.strain_a.notes, "")
        self.assertEqual(self.strain_a.revision, 1)
        self.assertEqual(AuditLog.objects.count(), 0)

    def test_missing_organization_header_is_refused(self):
        response = self.patch_strain(
            self.strain_a.pk,
            {"expected_revision": 1, "notes": "Blocked"},
            user=self.admin_a,
            org=None,
        )
        self.assertEqual(response.status_code, 403)

    def test_foreign_unowned_and_missing_strain_return_not_found(self):
        for label, strain_id in (
            ("foreign", self.strain_b.pk),
            ("unowned", self.legacy_unowned.pk),
            ("missing", 999999),
        ):
            with self.subTest(case=label):
                response = self.patch_strain(
                    strain_id,
                    {"expected_revision": 1, "notes": "Should not write"},
                    user=self.admin_a,
                    org=self.org_a,
                )
                self.assertEqual(response.status_code, 404)
                self.assertEqual(response.json(), {"code": "not_found"})
        self.assertEqual(AuditLog.objects.count(), 0)


class InstitutionStrainEditFieldTests(InstitutionStrainEditTestBase):
    def test_admin_can_edit_every_allowed_field_and_audit_records_old_new(self):
        box = Box.objects.create(
            organization=self.org_a,
            strain=self.strain_a,
            global_code="AUR-BRE-1.001",
            status=Box.Status.ACTIVE,
        )
        record = BiologicalMeasurement.objects.create(
            box=box,
            measured_on=date(2026, 3, 15),
            polyp_count=0,
            ephyrae_count=4,
            notes="Original reading",
        )

        # 1. Name and description (creates StrainTranslation)
        res = self.patch_strain(
            self.strain_a.pk,
            {
                "expected_revision": 1,
                "language": "fr",
                "name": "  Souche   Brest  ",
                "description": "Ligne 1\nLigne 2",
            },
            org=self.org_a,
        )
        self.assertEqual(res.status_code, 200, res.content)
        body = res.json()
        self.assertEqual(body["revision"], 2)
        self.assertEqual(
            body["translations"]["fr"],
            {"name": "Souche Brest", "description": "Ligne 1\nLigne 2"},
        )

        # 2. Acquisition type, donor, date, GPS (including 0!), notes
        res = self.patch_strain(
            self.strain_a.pk,
            {
                "expected_revision": 2,
                "acquisition_type": "donation",
                "donor_institution": "Institut Marin",
                "acquisition_date": "2026-03-14",
                "latitude": 0,
                "longitude": "0.000000",
                "notes": "Culture de référence",
            },
            org=self.org_a,
        )
        self.assertEqual(res.status_code, 200, res.content)
        body = res.json()
        self.assertEqual(body["revision"], 3)
        self.assertEqual(body["notes"], "Culture de référence")
        self.assertEqual(body["origin"]["source_type"], "donation")
        self.assertEqual(body["origin"]["origin_institution_name"], "Institut Marin")
        self.assertEqual(body["origin"]["event_date"], "2026-03-14")
        self.assertEqual(body["origin"]["latitude"], "0.000000")
        self.assertEqual(body["origin"]["longitude"], "0.000000")

        # 3. Verify identifiers, provenance, Box, and biological record are untouched
        self.strain_a.refresh_from_db()
        box.refresh_from_db()
        record.refresh_from_db()
        self.assertEqual(self.strain_a.species_id, self.species.pk)
        self.assertEqual(self.strain_a.organization_id, self.org_a.pk)
        self.assertEqual(self.strain_a.global_identity_id, self.global_identity.pk)
        self.assertEqual(self.strain_a.code, "AUR-BRE-1")
        self.assertEqual(self.strain_a.number, 1)
        self.assertEqual(self.strain_a.origin_code, "BRE")
        self.assertEqual(self.strain_a.local_identity.pk, self.local_identity.pk)
        self.assertEqual(box.global_code, "AUR-BRE-1.001")
        self.assertEqual(box.strain_id, self.strain_a.pk)
        self.assertEqual(record.polyp_count, 0)
        self.assertEqual(record.ephyrae_count, 4)
        self.assertEqual(record.notes, "Original reading")

        # 4. Audit row content and projection (no coordinates or donor in headline)
        logs = list(AuditLog.objects.order_by("pk"))
        self.assertEqual(len(logs), 2)
        second = logs[1]
        self.assertEqual(second.action, AuditLog.Action.UPDATE)
        self.assertEqual(second.object_type, "strain")
        self.assertEqual(second.object_id, str(self.strain_a.pk))
        self.assertEqual(second.description, "Strain updated: AUR-BRE-1")
        self.assertNotIn("Institut Marin", second.description)
        self.assertNotIn("0.000000", second.description)
        self.assertEqual(second.metadata["event"], "strain_updated")
        self.assertEqual(
            second.metadata["changes"],
            {
                "acquisition_type": {"old": None, "new": "donation"},
                "donor_institution": {"old": None, "new": "Institut Marin"},
                "acquisition_date": {"old": None, "new": "2026-03-14"},
                "latitude": {"old": None, "new": "0.000000"},
                "longitude": {"old": None, "new": "0.000000"},
                "notes": {"old": None, "new": "Culture de référence"},
            },
        )
        ensure_journal_projections(organization_id=self.org_a.pk)
        second.refresh_from_db()
        projected = second.journal_projection
        self.assertEqual(projected.action_code, "strain_updated")
        self.assertEqual(projected.facts, {"strain": "AUR-BRE-1"})

    def test_clearing_translation_and_unshared_origin_cleans_rows(self):
        self.patch_strain(
            self.strain_a.pk,
            {
                "expected_revision": 1,
                "language": "fr",
                "name": "Alpha",
                "description": "Desc",
                "acquisition_type": "field_collection",
                "acquisition_date": "2025-01-10",
                "latitude": "48.390000",
                "longitude": "-4.486000",
            },
            org=self.org_a,
        )
        self.strain_a.refresh_from_db()
        origin_id = self.strain_a.origin_id
        self.assertIsNotNone(origin_id)
        self.assertTrue(
            StrainTranslation.objects.filter(
                strain=self.strain_a, language_code="fr"
            ).exists()
        )

        res = self.patch_strain(
            self.strain_a.pk,
            {
                "expected_revision": 2,
                "language": "fr",
                "name": "",
                "description": "",
                "acquisition_type": None,
                "acquisition_date": None,
                "latitude": None,
                "longitude": None,
            },
            org=self.org_a,
        )
        self.assertEqual(res.status_code, 200, res.content)
        self.strain_a.refresh_from_db()
        self.assertEqual(self.strain_a.revision, 3)
        self.assertIsNone(self.strain_a.origin_id)
        self.assertFalse(Origin.objects.filter(pk=origin_id).exists())
        self.assertFalse(
            StrainTranslation.objects.filter(
                strain=self.strain_a, language_code="fr"
            ).exists()
        )

    def test_forbidden_and_unknown_fields_are_refused(self):
        forbidden_payloads = [
            {"expected_revision": 1, "species": self.species.pk},
            {"expected_revision": 1, "species_id": self.species.pk},
            {"expected_revision": 1, "organization": self.org_b.pk},
            {"expected_revision": 1, "code": "XXX-YYY-9"},
            {"expected_revision": 1, "number": 99},
            {"expected_revision": 1, "origin_code": "PAR"},
            {"expected_revision": 1, "bbb_code": "PAR"},
            {"expected_revision": 1, "country": "JP"},
            {"expected_revision": 1, "location_label": "Tokyo"},
            {"expected_revision": 1, "revision": 5},
            {"expected_revision": 1, "unknown_field": "nope"},
        ]
        for payload in forbidden_payloads:
            field = next(k for k in payload if k != "expected_revision")
            with self.subTest(field=field):
                res = self.patch_strain(self.strain_a.pk, payload, org=self.org_a)
                self.assertEqual(res.status_code, 400)
                self.assertEqual(res.json(), {field: ["not_allowed"]})
        self.assertEqual(AuditLog.objects.count(), 0)

    def test_validation_rules_for_coordinates_donor_date_and_language(self):
        # Single coordinate without pair
        res = self.patch_strain(
            self.strain_a.pk,
            {"expected_revision": 1, "latitude": 0},
            org=self.org_a,
        )
        self.assertEqual(res.status_code, 400)
        self.assertEqual(res.json(), {"longitude": ["required_pair"]})

        # Donor institution without donation acquisition type
        res = self.patch_strain(
            self.strain_a.pk,
            {
                "expected_revision": 1,
                "acquisition_type": "field_collection",
                "donor_institution": "Other Lab",
            },
            org=self.org_a,
        )
        self.assertEqual(res.status_code, 400)
        self.assertEqual(res.json(), {"donor_institution": ["donation_only"]})

        # Invalid date
        res = self.patch_strain(
            self.strain_a.pk,
            {"expected_revision": 1, "acquisition_date": "2026-99-99"},
            org=self.org_a,
        )
        self.assertEqual(res.status_code, 400)
        self.assertEqual(res.json(), {"acquisition_date": ["invalid"]})

        # Name without language
        res = self.patch_strain(
            self.strain_a.pk,
            {"expected_revision": 1, "name": "Test"},
            org=self.org_a,
        )
        self.assertEqual(res.status_code, 400)
        self.assertEqual(res.json(), {"language": ["required"]})


class InstitutionStrainEditConcurrencyAndSafetyTests(InstitutionStrainEditTestBase):
    def test_unchanged_submit_is_noop_without_write_or_audit(self):
        res = self.patch_strain(
            self.strain_a.pk,
            {
                "expected_revision": 1,
                "language": "fr",
                "name": "",
                "description": "",
                "acquisition_type": None,
                "donor_institution": None,
                "acquisition_date": None,
                "latitude": None,
                "longitude": None,
                "notes": "",
            },
            org=self.org_a,
        )
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.json()["revision"], 1)
        self.strain_a.refresh_from_db()
        self.assertEqual(self.strain_a.revision, 1)
        self.assertIsNone(self.strain_a.origin_id)
        self.assertEqual(Origin.objects.count(), 0)
        self.assertEqual(AuditLog.objects.count(), 0)

    def test_stale_revision_returns_409_without_changes(self):
        res1 = self.patch_strain(
            self.strain_a.pk,
            {"expected_revision": 1, "notes": "First edit"},
            org=self.org_a,
        )
        self.assertEqual(res1.status_code, 200)
        self.assertEqual(res1.json()["revision"], 2)

        res2 = self.patch_strain(
            self.strain_a.pk,
            {"expected_revision": 1, "notes": "Stale edit"},
            org=self.org_a,
        )
        self.assertEqual(res2.status_code, 409)
        self.assertEqual(res2.json(), {"code": "stale_revision", "revision": 2})

        self.strain_a.refresh_from_db()
        self.assertEqual(self.strain_a.notes, "First edit")
        self.assertEqual(self.strain_a.revision, 2)
        self.assertEqual(AuditLog.objects.count(), 1)

    def test_shared_origin_with_another_strain_uses_copy_on_write(self):
        shared_origin = Origin.objects.create(
            source_type=Origin.SourceType.FIELD_COLLECTION,
            event_date=date(2024, 5, 1),
            latitude=Decimal("48.100000"),
            longitude=Decimal("-4.200000"),
            technique="Net",
        )
        self.strain_a.origin = shared_origin
        self.strain_a.save(update_fields=["origin"])
        sibling = Strain.objects.create(
            species=self.species,
            organization=self.org_a,
            code="AUR-BRE-2",
            number=2,
            origin_code="BRE",
            origin=shared_origin,
        )

        res = self.patch_strain(
            self.strain_a.pk,
            {
                "expected_revision": 1,
                "acquisition_type": "donation",
                "donor_institution": "Partner Lab",
                "acquisition_date": "2026-06-01",
            },
            org=self.org_a,
        )
        self.assertEqual(res.status_code, 200, res.content)

        self.strain_a.refresh_from_db()
        sibling.refresh_from_db()
        shared_origin.refresh_from_db()

        self.assertNotEqual(self.strain_a.origin_id, shared_origin.pk)
        self.assertEqual(sibling.origin_id, shared_origin.pk)
        # Original shared origin untouched!
        self.assertEqual(shared_origin.source_type, Origin.SourceType.FIELD_COLLECTION)
        self.assertEqual(shared_origin.origin_institution_name, "")
        self.assertEqual(shared_origin.event_date, date(2024, 5, 1))
        # New copied origin keeps non-edited fields (technique) and applies edits.
        self.assertEqual(self.strain_a.origin.technique, "Net")
        self.assertEqual(self.strain_a.origin.source_type, Origin.SourceType.DONATION)
        self.assertEqual(self.strain_a.origin.origin_institution_name, "Partner Lab")
        self.assertEqual(self.strain_a.origin.event_date, date(2026, 6, 1))

    def test_shared_origin_with_box_uses_copy_on_write(self):
        shared_origin = Origin.objects.create(
            source_type=Origin.SourceType.FIELD_COLLECTION,
            event_date=date(2024, 5, 1),
        )
        self.strain_a.origin = shared_origin
        self.strain_a.save(update_fields=["origin"])
        box = Box.objects.create(
            organization=self.org_a,
            strain=self.strain_a,
            global_code="AUR-BRE-1.001",
            origin=shared_origin,
            status=Box.Status.ACTIVE,
        )

        res = self.patch_strain(
            self.strain_a.pk,
            {"expected_revision": 1, "acquisition_date": "2026-07-07"},
            org=self.org_a,
        )
        self.assertEqual(res.status_code, 200, res.content)

        self.strain_a.refresh_from_db()
        box.refresh_from_db()
        shared_origin.refresh_from_db()
        self.assertNotEqual(self.strain_a.origin_id, shared_origin.pk)
        self.assertEqual(box.origin_id, shared_origin.pk)
        self.assertEqual(shared_origin.event_date, date(2024, 5, 1))
        self.assertEqual(self.strain_a.origin.event_date, date(2026, 7, 7))

    def test_rollback_on_audit_failure_leaves_nothing_partial(self):
        with patch(
            "apps.taxonomy.institution_strain_edit.AuditLog.objects.create",
            side_effect=RuntimeError("audit write boom"),
        ):
            with self.assertRaises(RuntimeError):
                self.patch_strain(
                    self.strain_a.pk,
                    {
                        "expected_revision": 1,
                        "language": "fr",
                        "name": "Rolled Back",
                        "acquisition_type": "field_collection",
                        "notes": "Should roll back",
                    },
                    org=self.org_a,
                )

        self.strain_a.refresh_from_db()
        self.assertEqual(self.strain_a.revision, 1)
        self.assertEqual(self.strain_a.notes, "")
        self.assertIsNone(self.strain_a.origin_id)
        self.assertEqual(Origin.objects.count(), 0)
        self.assertEqual(StrainTranslation.objects.count(), 0)
        self.assertEqual(AuditLog.objects.count(), 0)
