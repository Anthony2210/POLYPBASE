from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.db import IntegrityError, transaction
from django.test import TestCase
from rest_framework.test import APIClient

from apps.accounts.models import OrganizationMembership
from apps.audit.models import AuditLog
from apps.organizations.models import Organization

from .api_views import _record_location_block_audit
from .models import LocationBlock, ThermalZone


class LocationBlocksAPITests(TestCase):
    def setUp(self):
        user_model = get_user_model()
        self.admin = user_model.objects.create_user(
            username="block-admin",
            email="block-admin@example.test",
            password="StrongPassword123!",
        )
        self.member = user_model.objects.create_user(
            username="block-member",
            email="block-member@example.test",
            password="StrongPassword123!",
        )
        self.organization = Organization.objects.create(
            name="Blocks Lab", slug="blocks-lab"
        )
        self.other_organization = Organization.objects.create(
            name="Other Blocks Lab", slug="other-blocks-lab"
        )
        OrganizationMembership.objects.create(
            user=self.admin,
            organization=self.organization,
            role=OrganizationMembership.Role.ADMIN,
        )
        OrganizationMembership.objects.create(
            user=self.admin,
            organization=self.other_organization,
            role=OrganizationMembership.Role.ADMIN,
        )
        OrganizationMembership.objects.create(
            user=self.member,
            organization=self.organization,
            role=OrganizationMembership.Role.LAB_TECHNICIAN,
        )
        self.client = APIClient()
        self.client.force_authenticate(self.admin)
        self.client.defaults["HTTP_X_ORGANIZATION_ID"] = str(self.organization.pk)

    def test_block_crud_is_scoped_unique_case_insensitively_and_audited(self):
        response = self.client.post(
            "/api/location-blocks/",
            {"name": "  ArmoireScypho  "},
            format="json",
        )
        self.assertEqual(response.status_code, 201)
        block_id = response.data["id"]
        block = LocationBlock.objects.get(pk=block_id)
        self.assertEqual(block.name, "ArmoireScypho")

        duplicate = self.client.post(
            "/api/location-blocks/", {"name": "armoirescYpho"}, format="json"
        )
        self.assertEqual(duplicate.status_code, 400)

        renamed = self.client.patch(
            f"/api/location-blocks/{block_id}/",
            {"name": "ArmoireScypho updated"},
            format="json",
        )
        self.assertEqual(renamed.status_code, 200)

        self.assertEqual(
            AuditLog.objects.filter(
                organization=self.organization, object_type="location_block"
            ).count(),
            2,
        )

        self.client.defaults["HTTP_X_ORGANIZATION_ID"] = str(self.other_organization.pk)
        foreign_lookup = self.client.get(f"/api/location-blocks/{block_id}/")
        self.assertEqual(foreign_lookup.status_code, 404)
        scoped_list = self.client.get("/api/location-blocks/")
        self.assertEqual(scoped_list.status_code, 200)
        self.assertEqual(scoped_list.data["results"], [])

    def test_orm_block_names_are_trimmed_and_unique_case_insensitively(self):
        block = LocationBlock.objects.create(
            organization=self.organization, name="\t North rack \n"
        )
        block.refresh_from_db()
        self.assertEqual(block.name, "North rack")
        with self.assertRaises(IntegrityError), transaction.atomic():
            LocationBlock.objects.create(
                organization=self.organization, name=" NORTH RACK "
            )

        block.name = " South rack "
        block.save(update_fields=["name"])
        block.refresh_from_db()
        self.assertEqual(block.name, "South rack")
        # QuerySet updates bypass save() but still cannot store untrimmed names.
        with self.assertRaises(IntegrityError), transaction.atomic():
            LocationBlock.objects.filter(pk=block.pk).update(name="\t north rack ")

    def test_location_assignment_rejects_foreign_block_and_exposes_local_block(self):
        local_block = LocationBlock.objects.create(
            organization=self.organization, name="EtuveHydro"
        )
        foreign_block = LocationBlock.objects.create(
            organization=self.other_organization, name="Foreign"
        )
        zone = ThermalZone.objects.create(
            organization=self.organization, name="Location A"
        )

        foreign_attempt = self.client.patch(
            f"/api/thermal-zones/{zone.pk}/",
            {"block_id": foreign_block.pk},
            format="json",
        )
        self.assertEqual(foreign_attempt.status_code, 400)
        zone.refresh_from_db()
        self.assertIsNone(zone.block_id)

        assigned = self.client.patch(
            f"/api/thermal-zones/{zone.pk}/",
            {"block_id": local_block.pk},
            format="json",
        )
        self.assertEqual(assigned.status_code, 200)
        self.assertEqual(assigned.data["block"]["id"], local_block.pk)
        self.assertEqual(
            AuditLog.objects.filter(
                organization=self.organization,
                object_type="thermal_zone",
                metadata__catalogue_action__code="thermal_zone_block_assigned",
            ).count(),
            1,
        )
        self.assertFalse(
            AuditLog.objects.filter(
                organization=self.organization,
                description="Thermal zone updated: Location A",
            ).exists()
        )

        self.client.defaults["HTTP_X_ORGANIZATION_ID"] = str(self.other_organization.pk)
        foreign_zone = self.client.patch(
            f"/api/thermal-zones/{zone.pk}/", {"block_id": None}, format="json"
        )
        self.assertEqual(foreign_zone.status_code, 404)

    def test_bulk_membership_moves_and_clears_locations_with_one_audit_each(self):
        target = LocationBlock.objects.create(
            organization=self.organization, name="Target"
        )
        source = LocationBlock.objects.create(
            organization=self.organization, name="Source"
        )
        zones = ThermalZone.objects.bulk_create(
            [
                ThermalZone(organization=self.organization, name=name, block=block)
                for name, block in (
                    ("Kept", target),
                    ("Omitted", target),
                    ("Moved", source),
                    ("Unassigned", None),
                    ("Unchanged source", source),
                )
            ]
        )
        kept, omitted, moved, unassigned, unchanged = zones
        url = f"/api/location-blocks/{target.pk}/locations/"
        payload = {"location_ids": [unassigned.pk, moved.pk, kept.pk]}

        response = self.client.put(url, payload, format="json")

        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            response.data, {"location_ids": [kept.pk, moved.pk, unassigned.pk]}
        )
        for zone, block in zip(zones, (target, None, target, target, source)):
            zone.refresh_from_db()
            self.assertEqual(zone.block, block)
        self.assertCountEqual(
            AuditLog.objects.values_list(
                "organization_id",
                "user_id",
                "action",
                "object_type",
                "object_id",
                "metadata__catalogue_action__code",
            ),
            [
                (
                    self.organization.pk,
                    self.admin.pk,
                    AuditLog.Action.UPDATE,
                    "thermal_zone",
                    str(zone.pk),
                    code,
                )
                for zone, code in (
                    (omitted, "thermal_zone_block_cleared"),
                    (moved, "thermal_zone_block_assigned"),
                    (unassigned, "thermal_zone_block_assigned"),
                )
            ],
        )

        replay = self.client.put(url, payload, format="json")
        self.assertEqual(replay.status_code, 200)
        self.assertEqual(replay.data, response.data)
        self.assertEqual(AuditLog.objects.count(), 3)

        cleared = self.client.put(url, {"location_ids": []}, format="json")
        self.assertEqual(cleared.status_code, 200)
        self.assertEqual(cleared.data, {"location_ids": []})
        self.assertFalse(target.thermal_zones.exists())
        self.assertEqual(list(source.thermal_zones.all()), [unchanged])
        self.assertCountEqual(
            AuditLog.objects.filter(
                metadata__catalogue_action__code="thermal_zone_block_cleared"
            ).values_list("object_id", flat=True),
            [str(zone.pk) for zone in (omitted, kept, moved, unassigned)],
        )
        self.assertEqual(AuditLog.objects.count(), 6)
        self.assertEqual(ThermalZone.objects.count(), 5)

    def test_bulk_membership_rolls_back_locations_and_audit_on_partial_failure(self):
        block = LocationBlock.objects.create(
            organization=self.organization, name="Target"
        )
        current = ThermalZone.objects.create(
            organization=self.organization, name="Current", block=block
        )
        candidate = ThermalZone.objects.create(
            organization=self.organization, name="Candidate"
        )

        def fail_on_second_audit(**kwargs):
            if kwargs["object_id"] == candidate.pk:
                self.assertIsNone(ThermalZone.objects.get(pk=current.pk).block_id)
                self.assertEqual(AuditLog.objects.count(), 1)
                raise RuntimeError("Injected membership audit failure")
            return _record_location_block_audit(**kwargs)

        with (
            patch(
                "apps.cultures.api_views._record_location_block_audit",
                side_effect=fail_on_second_audit,
            ),
            self.assertRaisesRegex(RuntimeError, "Injected membership audit failure"),
        ):
            self.client.put(
                f"/api/location-blocks/{block.pk}/locations/",
                {"location_ids": [candidate.pk]},
                format="json",
            )

        current.refresh_from_db()
        candidate.refresh_from_db()
        self.assertEqual(current.block_id, block.pk)
        self.assertIsNone(candidate.block_id)
        self.assertFalse(AuditLog.objects.exists())

    def test_bulk_membership_rejects_invalid_or_foreign_ids_without_changes(self):
        target = LocationBlock.objects.create(
            organization=self.organization, name="Target"
        )
        current = ThermalZone.objects.create(
            organization=self.organization, name="Current", block=target
        )
        candidate = ThermalZone.objects.create(
            organization=self.organization, name="Candidate"
        )
        foreign = ThermalZone.objects.create(
            organization=self.other_organization, name="Foreign"
        )
        url = f"/api/location-blocks/{target.pk}/locations/"

        for payload in (
            {},
            {"location_ids": None},
            {"location_ids": candidate.pk},
            {"location_ids": [True]},
            {"location_ids": [0]},
            {"location_ids": [candidate.pk, candidate.pk]},
            {"location_ids": [candidate.pk, foreign.pk]},
            {"location_ids": [candidate.pk, foreign.pk + 1]},
            {"location_ids": [2**63]},
        ):
            with self.subTest(payload=payload):
                response = self.client.put(url, payload, format="json")
                self.assertEqual(response.status_code, 400)
                self.assertIn("location_ids", response.data)
                self.assertEqual(list(target.thermal_zones.all()), [current])
                candidate.refresh_from_db()
                foreign.refresh_from_db()
                self.assertIsNone(candidate.block_id)
                self.assertIsNone(foreign.block_id)
                self.assertFalse(AuditLog.objects.exists())

    def test_bulk_membership_requires_admin_in_the_active_institution(self):
        block = LocationBlock.objects.create(
            organization=self.organization, name="Target"
        )
        zone = ThermalZone.objects.create(
            organization=self.organization, name="Current", block=block
        )
        url = f"/api/location-blocks/{block.pk}/locations/"
        payload = {"location_ids": []}

        self.client.defaults["HTTP_X_ORGANIZATION_ID"] = str(self.other_organization.pk)
        self.assertEqual(self.client.put(url, payload, format="json").status_code, 404)
        del self.client.defaults["HTTP_X_ORGANIZATION_ID"]
        self.assertEqual(self.client.put(url, payload, format="json").status_code, 403)
        self.client.defaults["HTTP_X_ORGANIZATION_ID"] = str(self.organization.pk)
        self.client.force_authenticate(self.member)
        self.assertEqual(self.client.put(url, payload, format="json").status_code, 403)
        zone.refresh_from_db()
        self.assertEqual(zone.block_id, block.pk)
        self.assertFalse(AuditLog.objects.exists())

    def test_deleting_block_detaches_locations_keeps_them_and_audits_each_change(self):
        block = LocationBlock.objects.create(
            organization=self.organization, name="EtuveScypho"
        )
        zones = [
            ThermalZone.objects.create(
                organization=self.organization,
                name=f"Location {index}",
                block=block,
            )
            for index in range(2)
        ]

        response = self.client.delete(f"/api/location-blocks/{block.pk}/")

        self.assertEqual(response.status_code, 204)
        self.assertFalse(LocationBlock.objects.filter(pk=block.pk).exists())
        for zone in zones:
            zone.refresh_from_db()
            self.assertIsNone(zone.block_id)
        self.assertEqual(
            ThermalZone.objects.filter(pk__in=[zone.pk for zone in zones]).count(), 2
        )
        self.assertEqual(
            AuditLog.objects.filter(
                organization=self.organization,
                object_type="thermal_zone",
                metadata__catalogue_action__code="thermal_zone_block_cleared",
            ).count(),
            2,
        )
        self.assertTrue(
            AuditLog.objects.filter(
                organization=self.organization,
                object_type="location_block",
                metadata__catalogue_action__code="location_block_deleted",
            ).exists()
        )

    def test_non_admin_cannot_create_rename_or_delete_blocks(self):
        block = LocationBlock.objects.create(
            organization=self.organization, name="Admin only"
        )
        self.client.force_authenticate(self.member)
        create = self.client.post(
            "/api/location-blocks/", {"name": "Unauthorized"}, format="json"
        )
        rename = self.client.patch(
            f"/api/location-blocks/{block.pk}/", {"name": "Renamed"}, format="json"
        )
        delete = self.client.delete(f"/api/location-blocks/{block.pk}/")
        self.assertEqual(create.status_code, 403)
        self.assertEqual(rename.status_code, 403)
        self.assertEqual(delete.status_code, 403)
        block.refresh_from_db()
        self.assertEqual(block.name, "Admin only")
        self.assertFalse(LocationBlock.objects.filter(name="Unauthorized").exists())

    def test_cross_institution_rename_and_delete_are_not_found(self):
        block = LocationBlock.objects.create(
            organization=self.organization, name="Private block"
        )
        self.client.defaults["HTTP_X_ORGANIZATION_ID"] = str(self.other_organization.pk)
        rename = self.client.patch(
            f"/api/location-blocks/{block.pk}/", {"name": "Intrusion"}, format="json"
        )
        delete = self.client.delete(f"/api/location-blocks/{block.pk}/")
        self.assertEqual(rename.status_code, 404)
        self.assertEqual(delete.status_code, 404)
        block.refresh_from_db()
        self.assertEqual(block.name, "Private block")
