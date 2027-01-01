from datetime import timedelta

from django.contrib.auth import get_user_model
from django.test import TestCase
from django.urls import reverse
from django.utils import timezone
from rest_framework.test import APIClient

from apps.accounts.models import OrganizationMembership
from apps.cultures.models import Box, BoxDnaValidation, ThermalZone
from apps.organizations.models import Organization
from apps.taxonomy.models import Species, Strain

from .journal_api import _author_key
from .journal_projection import ACTIONS, ensure_journal_projections
from .models import AuditJournalProjection, AuditLog


class BoxModificationsAPITests(TestCase):
    @classmethod
    def setUpTestData(cls):
        cls.organization = Organization.objects.create(name="Modifications laboratory")
        cls.foreign = Organization.objects.create(name="Other modifications laboratory")
        cls.admin = cls._member(
            "admin", cls.organization, OrganizationMembership.Role.ADMIN
        )
        cls.technician = cls._member(
            "technician", cls.organization, OrganizationMembership.Role.LAB_TECHNICIAN
        )
        cls.viewer = cls._member(
            "viewer", cls.organization, OrganizationMembership.Role.VIEWER
        )
        OrganizationMembership.objects.create(
            user=cls.admin,
            organization=cls.foreign,
            role=OrganizationMembership.Role.ADMIN,
        )
        OrganizationMembership.objects.create(
            user=cls.viewer,
            organization=cls.foreign,
            role=OrganizationMembership.Role.ADMIN,
        )
        species = Species.objects.create(scientific_name="Aurelia synthetic")
        cls.strain = Strain.objects.create(
            organization=cls.organization, species=species, code="MOD-LAB-1"
        )
        foreign_strain = Strain.objects.create(
            organization=cls.foreign, species=species, code="MOD-LAB-2"
        )
        cls.box = cls._box(cls.strain, "001")
        cls.other_box = cls._box(cls.strain, "002")
        cls.foreign_box = cls._box(foreign_strain, "001")

    @staticmethod
    def _member(name, organization, role):
        user = get_user_model().objects.create_user(
            username=name,
            email=f"{name}@example.invalid",
            first_name=name.title(),
            last_name="Fixture",
        )
        OrganizationMembership.objects.create(
            user=user, organization=organization, role=role
        )
        return user

    @staticmethod
    def _box(strain, number, **kwargs):
        return Box.objects.create(
            organization=strain.organization,
            strain=strain,
            global_code=f"{strain.code}.{number}",
            box_number=number,
            **kwargs,
        )

    def setUp(self):
        self.client = APIClient()
        self.client.force_authenticate(self.admin)

    def _get(self, box=None, **params):
        return self.client.get(
            reverse("api_box_modifications", args=[(box or self.box).pk]),
            params,
            HTTP_X_ORGANIZATION_ID=str(self.organization.pk),
        )

    def _data(self, response):
        self.assertEqual(response.status_code, 200, response.content)
        return response.json()

    def _log(
        self, code, *, box=None, organization=None, metadata=None, created_at=None
    ):
        box = box or self.box
        entry = ACTIONS[code]
        row = AuditLog.objects.create(
            organization=organization or box.organization,
            user=self.admin,
            action=entry["action"],
            object_type=entry["object_type"],
            object_id=box.global_code,
            metadata={"event": code, "box_id": box.pk, **(metadata or {})},
        )
        if created_at is not None:
            AuditLog.objects.filter(pk=row.pk).update(created_at=created_at)
        return row

    def test_allowed_actions_use_personal_journal_rows_and_keep_zero_distinct_from_empty(
        self,
    ):
        codes = [
            "biological_measurement_corrected",
            "box_movement_corrected",
            "box_movement_inserted",
            "box_movement_removed",
            "box_identity_corrected",
            "box_dna_validation_updated",
            "box_dna_validation_revoked",
        ]
        for code in codes:
            self._log(
                code,
                metadata={"modifications": {"polypes": {"avant": None, "apres": 0}}}
                if code == codes[0]
                else None,
            )

        data = self._data(self._get())
        rows = data["results"]
        self.assertEqual(data["total_count"], len(codes))
        self.assertEqual([row["action_code"] for row in rows], codes[::-1])
        self.assertEqual(
            rows[-1]["person"],
            {
                "name": "Admin Fixture",
                "key": _author_key(self.organization.pk, self.admin.pk),
            },
        )
        self.assertIsNone(rows[-1]["comparison"]["before"]["polypes"])
        self.assertIs(type(rows[-1]["comparison"]["after"]["polypes"]), int)
        self.assertEqual(rows[-1]["comparison"]["after"]["polypes"], 0)
        journal = self._data(
            self.client.get(
                reverse("api_profile_journal"),
                {"period": "all"},
                HTTP_X_ORGANIZATION_ID=str(self.organization.pk),
            )
        )
        self.assertEqual(rows, journal["results"])

    def test_excluded_actions_and_unrelated_boxes_do_not_count(self):
        excluded = (
            "historical_record_reassigned",
            "historical_reassignment_receipt",
            "box_identity_correction_receipt",
            "csv_measurement_import_accepted",
            "box_dna_validation_added",
            "manual_salinity_corrected",
            "box_location_recorded",
            "historical_movement_reconstructed",
            "biological_measurement_recorded",
        )
        for code in excluded:
            self._log(code)
        self._log("box_identity_corrected", box=self.other_box)
        self._log("box_identity_corrected", organization=self.foreign)
        ensure_journal_projections(organization_id=self.organization.pk)
        ensure_journal_projections(organization_id=self.foreign.pk)
        self.assertEqual(
            self._data(self._get()),
            {
                "results": [],
                "limit": 40,
                "total_count": 0,
                "has_more": False,
                "next_cursor": None,
            },
        )

    def test_roles_and_active_institution(self):
        row = self._log("box_identity_corrected")
        unrelated = self._log("box_identity_corrected", box=self.other_box)
        foreign = self._log("box_identity_corrected", box=self.foreign_box)
        self.client.force_authenticate(self.viewer)
        self.assertEqual(self._get().status_code, 403)
        self.assertFalse(AuditJournalProjection.objects.filter(audit=row).exists())
        self.client.force_authenticate(self.technician)
        self.assertEqual(self._data(self._get())["total_count"], 1)
        self.client.force_authenticate(self.admin)
        self.assertEqual(self._get(self.foreign_box).status_code, 404)
        self.assertEqual(self._get().status_code, 200)
        self.assertFalse(
            AuditJournalProjection.objects.filter(
                audit__in=[unrelated, foreign]
            ).exists()
        )
        self.assertEqual(
            self.client.post(
                reverse("api_box_modifications", args=[self.box.pk]),
                HTTP_X_ORGANIZATION_ID=str(self.organization.pk),
            ).status_code,
            405,
        )

    def test_canonical_and_retired_ids_include_transitive_merges(self):
        middle = self._box(self.strain, "003")
        oldest = self._box(self.strain, "004")
        projected_before_merge = self._log("box_identity_corrected", box=oldest)
        ensure_journal_projections(organization_id=self.organization.pk)
        Box.objects.filter(pk=oldest.pk).update(
            merged_into=middle, status=Box.Status.INACTIVE
        )
        Box.objects.filter(pk=middle.pk).update(
            merged_into=self.box, status=Box.Status.INACTIVE
        )
        self._log("box_movement_corrected", box=middle, metadata={"box_id": None})
        self._log("box_identity_corrected")
        canonical = self._data(self._get())
        self.assertEqual(canonical["total_count"], 3)
        self.assertEqual(self._data(self._get(oldest)), canonical)
        self.assertEqual(
            [row["box"]["code"] for row in canonical["results"]],
            [self.box.global_code] * 3,
        )
        self.assertEqual(
            canonical["results"][-1]["box"]["formerly"], oldest.global_code
        )
        self.assertEqual(
            AuditJournalProjection.objects.get(audit=projected_before_merge).box_id,
            oldest.pk,
        )

    def test_cursor_breaks_timestamp_ties_and_rejects_another_box_cursor(self):
        now = timezone.now()
        for number in range(3):
            self._log(
                "biological_measurement_corrected",
                created_at=now,
                metadata={
                    "modifications": {"polypes": {"avant": None, "apres": number}}
                },
            )
        first = self._data(self._get(limit=2))
        cursor = first["next_cursor"]
        self.assertEqual(first["total_count"], 3)
        self.assertTrue(first["has_more"])
        self.assertEqual(
            [row["comparison"]["after"]["polypes"] for row in first["results"]], [2, 1]
        )
        self._log("box_identity_corrected", created_at=now + timedelta(seconds=1))
        second = self._data(self._get(limit=2, cursor=cursor))
        self.assertEqual(second["total_count"], 4)
        self.assertEqual(
            [row["comparison"]["after"]["polypes"] for row in second["results"]], [0]
        )
        self.assertFalse(second["has_more"])
        self.assertIsNone(second["next_cursor"])
        self.assertEqual(self._get(self.other_box, cursor=cursor).status_code, 400)
        self.assertEqual(self._get(offset=0).status_code, 400)

    def test_foreign_zone_is_masked_in_stored_comparison(self):
        local = ThermalZone.objects.create(
            organization=self.organization, name="Visible shelf"
        )
        foreign = ThermalZone.objects.create(
            organization=self.foreign, name="Foreign shelf"
        )
        row = self._log(
            "box_movement_corrected",
            metadata={
                "event": "box_movement_correction",
                "to_thermal_zone_id": foreign.pk,
                "movement_before": {
                    "to_thermal_zone": {"id": local.pk, "name": local.name}
                },
                "movement_after": {
                    "to_thermal_zone": {"id": foreign.pk, "name": foreign.name}
                },
                "modifications": {
                    "nouvelle_zone": {"avant": local.name, "apres": foreign.name}
                },
            },
        )
        response = self._get()
        result = self._data(response)["results"][0]
        self.assertIsNone(result["location"])
        self.assertEqual(result["comparison"]["before"]["nouvelle_zone"], local.name)
        self.assertIsNone(result["comparison"]["after"]["nouvelle_zone"])
        self.assertNotContains(response, foreign.name)
        self.assertEqual(
            AuditJournalProjection.objects.get(audit=row).comparison["after"][
                "nouvelle_zone"
            ],
            foreign.name,
        )

    def test_warm_query_count_is_fixed_with_many_dna_rows(self):
        active_url = "https://example.invalid/current"
        old_url = "https://example.invalid/old"
        BoxDnaValidation.objects.create(
            box=self.box,
            evidence_url=active_url,
            created_by=self.admin,
            updated_by=self.admin,
        )
        self._log(
            "box_dna_validation_updated",
            metadata={"after": {"evidence_url": active_url}},
        )
        ensure_journal_projections(organization_id=self.organization.pk)
        with self.assertNumQueries(14):
            small_page = self._data(self._get())
        self.assertEqual(small_page["results"][0]["proof_link"]["href"], active_url)
        for _ in range(15):
            self._log(
                "box_dna_validation_updated",
                metadata={"after": {"evidence_url": old_url}},
            )
        ensure_journal_projections(organization_id=self.organization.pk)
        with self.assertNumQueries(14):
            large_page = self._data(self._get())
        self.assertEqual(large_page["total_count"], 16)
        self.assertTrue(
            all(row["proof_link"] is None for row in large_page["results"][:-1])
        )
        self.assertEqual(large_page["results"][-1]["proof_link"]["href"], active_url)
        self.assertEqual(
            BoxDnaValidation.objects.get(box=self.box).evidence_url, active_url
        )
