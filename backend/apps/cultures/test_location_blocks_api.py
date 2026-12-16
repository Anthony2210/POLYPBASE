from django.contrib.auth import get_user_model
from django.test import TestCase
from rest_framework.test import APIClient

from apps.accounts.models import OrganizationMembership
from apps.audit.models import AuditLog
from apps.organizations.models import Organization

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
            {"name": "  ArmoireScypho  ", "display_order": 3},
            format="json",
        )
        self.assertEqual(response.status_code, 201)
        block_id = response.data["id"]
        block = LocationBlock.objects.get(pk=block_id)
        self.assertEqual(block.name, "ArmoireScypho")
        self.assertEqual(response.data["display_order"], 3)

        duplicate = self.client.post(
            "/api/location-blocks/", {"name": "armoirescYpho"}, format="json"
        )
        self.assertEqual(duplicate.status_code, 400)

        renamed = self.client.patch(
            f"/api/location-blocks/{block_id}/",
            {"name": "ArmoireScypho updated", "display_order": 1},
            format="json",
        )
        self.assertEqual(renamed.status_code, 200)
        self.assertEqual(renamed.data["display_order"], 1)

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
