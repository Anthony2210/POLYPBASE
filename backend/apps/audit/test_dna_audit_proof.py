from django.contrib.auth import get_user_model
from django.core.exceptions import ValidationError
from django.test import RequestFactory, TestCase
from django.utils import timezone
from rest_framework.exceptions import PermissionDenied

from apps.accounts.models import OrganizationMembership
from apps.cultures.models import Box, BoxDnaValidation
from apps.organizations.models import Organization
from apps.taxonomy.models import Species, Strain

from .proof_links import project_dna_proof_link
from .writer import prepare_audit_action


URL = "https://example.invalid/proof"
HTTP = "http://example.invalid/proof"


class DnaAuditProofTests(TestCase):
    @classmethod
    def setUpTestData(cls):
        cls.viewer = get_user_model().objects.create_user(
            username="fixture-viewer", email="fixture-viewer@example.invalid"
        )
        cls.own = Organization.objects.create(name="Fixture Institution")
        cls.other = Organization.objects.create(name="Other Fixture Institution")
        OrganizationMembership.objects.create(user=cls.viewer, organization=cls.own)
        species = Species.objects.create(scientific_name="Fixture species")
        own_strain = Strain.objects.create(
            organization=cls.own, species=species, code="ZZZ-AAA-1"
        )
        foreign_strain = Strain.objects.create(
            organization=cls.other, species=species, code="ZZZ-BBB-1"
        )
        cls.box = Box.objects.create(
            organization=cls.own,
            strain=own_strain,
            global_code="ZZZ-AAA-1.001",
            box_number="001",
        )
        cls.foreign = Box.objects.create(
            organization=cls.other,
            strain=foreign_strain,
            global_code="ZZZ-BBB-1.002",
            box_number="002",
        )
        cls.proof = BoxDnaValidation.objects.create(
            box=cls.box, evidence_url=URL, created_by=cls.viewer, updated_by=cls.viewer
        )
        BoxDnaValidation.objects.create(
            box=cls.foreign,
            evidence_url=URL,
            created_by=cls.viewer,
            updated_by=cls.viewer,
        )

    def request(self, organization):
        request = RequestFactory().get(
            "/", headers={"X-Organization-Id": str(organization.pk)}
        )
        request.user = self.viewer
        return request

    def test_optional_https_proof_on_all_three_actions(self):
        for suffix, action in (
            ("added", "creation"),
            ("updated", "update"),
            ("revoked", "update"),
        ):
            with self.subTest(suffix=suffix):

                def prepare(**facts):
                    return prepare_audit_action(
                        f"box_dna_validation_{suffix}",
                        action=action,
                        object_type="box",
                        facts={"boxCode": "TEST-BOX-001", **facts},
                    )["facts"]

                self.assertNotIn("proof", prepare())
                self.assertEqual(prepare(proof=URL)["proof"], URL)
                for invalid in (
                    HTTP,
                    "//example.invalid/proof",
                    "https:///proof",
                    "https://user:pass@example.invalid/proof",
                    "https://example.invalid/white space",
                    URL + "x" * 2000,
                    None,
                ):
                    with (
                        self.subTest(url=invalid),
                        self.assertRaisesMessage(ValidationError, "invalid fact proof"),
                    ):
                        prepare(proof=invalid)

    def test_active_proof_is_labelled_and_scoped_to_the_box_page(self):
        request = self.request(self.own)
        self.assertEqual(
            project_dna_proof_link(request=request, box_id=self.box.pk, href=URL),
            {"href": URL, "label_key": "dnaEvidenceLabel"},
        )
        OrganizationMembership.objects.create(user=self.viewer, organization=self.other)
        self.assertIsNone(
            project_dna_proof_link(request=request, box_id=self.foreign.pk, href=URL)
        )
        self.assertIsNone(
            project_dna_proof_link(
                request=request,
                box_id=self.box.pk,
                href="https://example.invalid/older",
            )
        )
        with self.assertRaises(PermissionDenied):
            unauthorized = Organization.objects.create(
                name="Unauthorized Fixture Institution"
            )
            project_dna_proof_link(
                request=self.request(unauthorized), box_id=self.box.pk, href=URL
            )

    def test_revoked_and_http_proofs_are_not_projected(self):
        request = self.request(self.own)
        self.proof.evidence_url = HTTP
        self.proof.save()
        self.assertIsNone(
            project_dna_proof_link(request=request, box_id=self.box.pk, href=HTTP)
        )
        self.proof.evidence_url = URL
        self.proof.revoked_at = timezone.now()
        self.proof.revoked_by = self.viewer
        self.proof.save()
        self.assertIsNone(
            project_dna_proof_link(request=request, box_id=self.box.pk, href=URL)
        )
