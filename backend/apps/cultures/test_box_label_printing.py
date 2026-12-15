"""Confirmed box-label printing state, scoping, and audit behavior."""

from uuid import uuid4

from django.contrib.auth import get_user_model
from django.test import TestCase, override_settings
from django.urls import reverse
from rest_framework.test import APIClient

from apps.accounts.models import OrganizationMembership
from apps.audit.models import AuditLog
from apps.cultures.box_identity import box_strain_display_names
from apps.cultures.models import (
    Box,
    BoxGlobalIdentity,
    BoxLabelPrintJob,
    BoxLabelPrintState,
    new_box_global_identity,
)
from apps.cultures.qr import box_scan_url
from apps.cultures.label_printing import box_label_fingerprint
from apps.organizations.models import Organization
from apps.taxonomy.models import Species, Strain, StrainTranslation


@override_settings(SECURE_SSL_REDIRECT=False)
class BoxLabelPrintingTests(TestCase):
    @classmethod
    def setUpTestData(cls):
        cls.organization = Organization.objects.create(name="Label printing lab")
        cls.other_organization = Organization.objects.create(
            name="Other label printing lab"
        )
        cls.user = get_user_model().objects.create_user(
            username="label_printer", email="label_printer@example.org"
        )
        cls.memberships = {}
        for organization in (cls.organization, cls.other_organization):
            cls.memberships[organization.pk] = OrganizationMembership.objects.create(
                user=cls.user,
                organization=organization,
                role=OrganizationMembership.Role.LAB_TECHNICIAN,
                is_active=True,
            )
        cls.species = Species.objects.create(
            scientific_name="Aurelia aurita", genus_species_code="AAU"
        )
        cls.strain = Strain.objects.create(
            species=cls.species,
            organization=cls.organization,
            code="AAU-LAB-1",
        )
        StrainTranslation.objects.create(
            strain=cls.strain, language_code="fr", name="Souche de test"
        )
        StrainTranslation.objects.create(
            strain=cls.strain, language_code="en", name="Test strain"
        )
        StrainTranslation.objects.create(
            strain=cls.strain, language_code="ja", name="テスト株"
        )
        cls.box = Box.objects.create(
            organization=cls.organization,
            strain=cls.strain,
            global_code="AAU-LAB-1.001",
            local_code="AAU-LAB-1.001",
            box_number="001",
        )
        other_strain = Strain.objects.create(
            species=cls.species,
            organization=cls.other_organization,
            code="AAU-OTHER-1",
        )
        cls.other_box = Box.objects.create(
            organization=cls.other_organization,
            strain=other_strain,
            global_code="AAU-OTHER-1.001",
            local_code="AAU-OTHER-1.001",
            box_number="001",
        )

    def setUp(self):
        self.client = APIClient()
        self.client.force_authenticate(self.user)

    def label_list(self, organization=None, *, language="fr"):
        return self.client.get(
            reverse("api_box_list"),
            {"view": "labels"},
            HTTP_X_ORGANIZATION_ID=str((organization or self.organization).pk),
            HTTP_ACCEPT_LANGUAGE=language,
        )

    def confirm(self, box_ids, *, request_id=None, organization=None, language="fr"):
        return self.client.post(
            reverse("api_box_labels_printed"),
            {"request_id": str(request_id or uuid4()), "box_ids": box_ids},
            format="json",
            HTTP_X_ORGANIZATION_ID=str((organization or self.organization).pk),
            HTTP_ACCEPT_LANGUAGE=language,
        )

    def confirm_box(self, box=None, *, request_id=None):
        box = box or self.box
        response = self.confirm([box.pk], request_id=request_id)
        self.assertEqual(response.status_code, 200, response.content)
        return response.json()

    def test_fingerprint_detects_printed_text_changes_but_not_qr_link_changes(self):
        listed = self.label_list()
        self.assertEqual(listed.status_code, 200)
        row = next(row for row in listed.json()["results"] if row["id"] == self.box.pk)
        self.assertTrue(row["to_print"])
        self.assertEqual(row["to_print_reason"], "new_box")

        self.confirm_box()
        self.assertEqual(self.label_reason(), (False, None))

        # A legacy box can be initialized with a permanent Global ID after printing.
        # This changes its QR destination without changing any visible label text.
        old_url = box_scan_url(self.box)
        self.box.global_identity = new_box_global_identity(
            BoxGlobalIdentity.AllocationReason.AUTOMATIC_CREATION
        )
        self.box.save(update_fields=["global_identity"])
        self.assertNotEqual(box_scan_url(self.box), old_url)
        self.assertEqual(self.label_reason(), (False, None))

        Box.objects.filter(pk=self.box.pk).update(global_code="AAU-LAB-1.002")
        self.assertEqual(self.label_reason(), (True, "code_changed"))

        # Restore the code and independently verify the species and strain-name fields.
        Box.objects.filter(pk=self.box.pk).update(global_code="AAU-LAB-1.001")
        self.species.scientific_name = "Aurelia coerulea"
        self.species.save(update_fields=["scientific_name"])
        self.assertEqual(self.label_reason(), (True, "species_changed"))

        self.species.scientific_name = "Aurelia aurita"
        self.species.save(update_fields=["scientific_name"])
        StrainTranslation.objects.filter(strain=self.strain, language_code="fr").update(
            name="Souche renommée"
        )
        self.assertEqual(self.label_reason(), (True, "strain_name_changed"))

    def test_strain_fingerprint_uses_the_language_of_the_printed_label(self):
        self.confirm([self.box.pk], language="fr")
        self.assertEqual(self.label_reason(language="en"), (False, None))
        self.assertEqual(self.label_reason(language="ja"), (False, None))

        StrainTranslation.objects.filter(strain=self.strain, language_code="fr").update(
            name="Souche renommée"
        )
        self.assertEqual(
            self.label_reason(language="ja"), (True, "strain_name_changed")
        )

        StrainTranslation.objects.filter(strain=self.strain, language_code="fr").update(
            name="Souche de test"
        )
        StrainTranslation.objects.filter(strain=self.strain, language_code="en").update(
            name="Renamed strain"
        )
        self.assertEqual(self.label_reason(language="ja"), (False, None))

    def label_reason(self, *, language="fr"):
        response = self.label_list(language=language)
        self.assertEqual(response.status_code, 200)
        row = next(
            row for row in response.json()["results"] if row["id"] == self.box.pk
        )
        return row["to_print"], row["to_print_reason"]

    def test_all_and_subset_confirmations_update_only_included_boxes(self):
        second_strain = Strain.objects.create(
            species=self.species,
            organization=self.organization,
            code="AAU-LAB-2",
        )
        second = Box.objects.create(
            organization=self.organization,
            strain=second_strain,
            global_code="AAU-LAB-2.001",
            local_code="AAU-LAB-2.001",
            box_number="001",
        )
        all_result = self.confirm([self.box.pk, second.pk])
        self.assertEqual(all_result.status_code, 200)
        self.assertEqual(all_result.json(), {"count": 2, "idempotent": False})
        self.assertEqual(BoxLabelPrintState.objects.count(), 2)

        # A later partial job marks its selected box with the current text only.
        partial = self.confirm([self.box.pk])
        self.assertEqual(partial.status_code, 200)
        self.assertEqual(partial.json()["count"], 1)
        self.assertEqual(BoxLabelPrintState.objects.count(), 2)
        self.assertEqual(self.label_reason(), (False, None))
        second_row = next(
            row for row in self.label_list().json()["results"] if row["id"] == second.pk
        )
        self.assertEqual(
            (second_row["to_print"], second_row["to_print_reason"]), (False, None)
        )

    def test_empty_confirmation_marks_none_but_is_audited_once_with_count_zero(self):
        request_id = uuid4()
        response = self.confirm([], request_id=request_id)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {"count": 0, "idempotent": False})
        self.assertFalse(BoxLabelPrintState.objects.exists())
        event = AuditLog.objects.get(metadata__request_id=str(request_id))
        self.assertEqual(event.metadata["event"], "box_labels_printed")
        self.assertEqual(event.metadata["facts"]["count"], 0)
        self.assertEqual(event.metadata["valeurs"]["box_count"], 0)

    def test_confirmation_is_idempotent_and_rejects_reused_id_with_other_boxes(self):
        request_id = uuid4()
        first = self.confirm([self.box.pk], request_id=request_id)
        repeated = self.confirm([self.box.pk], request_id=request_id)
        self.assertEqual(first.status_code, 200)
        self.assertEqual(repeated.status_code, 200)
        self.assertEqual(repeated.json(), {"count": 1, "idempotent": True})
        self.assertEqual(
            AuditLog.objects.filter(metadata__event="box_labels_printed").count(), 1
        )
        self.assertEqual(BoxLabelPrintJob.objects.get().box_ids, [self.box.pk])

        conflict = self.confirm([self.other_box.pk], request_id=request_id)
        self.assertEqual(conflict.status_code, 400)
        self.assertEqual(BoxLabelPrintState.objects.count(), 1)
        self.assertEqual(
            AuditLog.objects.filter(metadata__event="box_labels_printed").count(), 1
        )

    def test_foreign_box_in_the_request_is_rejected_without_partial_writes(self):
        response = self.confirm([self.box.pk, self.other_box.pk])
        self.assertEqual(response.status_code, 404)
        self.assertFalse(BoxLabelPrintJob.objects.exists())
        self.assertFalse(BoxLabelPrintState.objects.exists())
        self.assertFalse(
            AuditLog.objects.filter(metadata__event="box_labels_printed").exists()
        )

    def test_read_only_members_cannot_confirm_prints(self):
        self.memberships[self.organization.pk].role = OrganizationMembership.Role.VIEWER
        self.memberships[self.organization.pk].save(update_fields=["role"])
        response = self.confirm([self.box.pk])
        self.assertEqual(response.status_code, 403)
        self.assertFalse(BoxLabelPrintJob.objects.exists())
        self.assertFalse(
            AuditLog.objects.filter(metadata__event="box_labels_printed").exists()
        )

    def test_each_confirmation_creates_one_catalogued_audit_row_with_count(self):
        request_id = uuid4()
        self.confirm_box(request_id=request_id)
        event = AuditLog.objects.get(metadata__request_id=str(request_id))
        self.assertEqual(event.user, self.user)
        self.assertEqual(event.organization, self.organization)
        self.assertEqual(event.object_type, "box_label_print_job")
        self.assertEqual(event.metadata["event"], "box_labels_printed")
        self.assertEqual(event.metadata["facts"]["count"], 1)
        self.assertEqual(event.metadata["valeurs"]["box_count"], 1)
        self.assertEqual(
            AuditLog.objects.filter(metadata__event="box_labels_printed").count(), 1
        )

    def test_last_print_state_is_scoped_to_each_institutional_box_record(self):
        self.confirm_box()
        Box.objects.filter(pk=self.box.pk).update(
            organization=self.other_organization,
            strain=self.other_box.strain,
        )
        self.assertEqual(
            self.label_list(self.other_organization).status_code,
            200,
        )
        moved = self.client.get(
            reverse("api_box_list"),
            {"view": "labels"},
            HTTP_X_ORGANIZATION_ID=str(self.other_organization.pk),
        )
        moved_row = next(
            row for row in moved.json()["results"] if row["id"] == self.box.pk
        )
        self.assertEqual(
            (moved_row["to_print"], moved_row["to_print_reason"]), (True, "new_box")
        )

        response = self.confirm([self.box.pk], organization=self.other_organization)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(BoxLabelPrintState.objects.filter(box=self.box).count(), 2)

        Box.objects.filter(pk=self.box.pk).update(
            organization=self.organization,
            strain=self.strain,
        )
        self.assertEqual(self.label_reason(), (False, None))

    def test_receipt_and_last_print_state_keep_actor_and_timestamp(self):
        self.confirm_box()
        state = BoxLabelPrintState.objects.get(
            box=self.box, organization=self.organization
        )
        receipt = BoxLabelPrintJob.objects.get(organization=self.organization)
        self.assertEqual(state.printed_by, self.user)
        self.assertIsNotNone(state.printed_at)
        self.assertEqual(receipt.created_by, self.user)
        self.assertEqual(receipt.box_count, 1)
        self.assertEqual(
            set(state.fingerprint), {"local_code", "species_name", "strain_name"}
        )
        self.assertEqual(
            state.fingerprint,
            box_label_fingerprint(
                self.box,
                box_strain_display_names([self.box]).get(self.strain.pk),
            ),
        )
