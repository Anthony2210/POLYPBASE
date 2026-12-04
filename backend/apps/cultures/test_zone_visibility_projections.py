from datetime import timedelta

from django.contrib.auth import get_user_model
from django.test import TestCase
from django.urls import reverse
from django.utils import timezone
from rest_framework.test import APIClient

from apps.accounts.models import OrganizationMembership
from apps.organizations.models import Organization
from apps.taxonomy.models import Species, Strain

from .api_views import box_inventory_queryset_for_user, box_list_queryset_for_user
from .models import Box, BoxLineage, BoxLocation, SubcultureEvent, ThermalZone
from .serializers import (
    BoxInventorySerializer,
    BoxListSerializer,
    BoxLocationSerializer,
    SubcultureEventSerializer,
    ThermalZoneSummarySerializer,
)


class ZoneVisibilityProjectionTests(TestCase):
    @classmethod
    def setUpTestData(cls):
        cls.organization = Organization.objects.create(name="Box laboratory")
        cls.partner = Organization.objects.create(name="Partner laboratory")
        cls.admin = get_user_model().objects.create_user(
            username="projection-admin", email="projection@example.org"
        )
        for organization in (cls.organization, cls.partner):
            OrganizationMembership.objects.create(
                user=cls.admin,
                organization=organization,
                role=OrganizationMembership.Role.ADMIN,
            )
        cls.local_zone = ThermalZone.objects.create(
            organization=cls.organization, name="Local cabinet", target_temperature_c=0
        )
        cls.foreign_zone = ThermalZone.objects.create(
            organization=cls.partner, name="Partner cabinet", target_temperature_c=25
        )
        species = Species.objects.create(
            scientific_name="Aurelia projection", genus_species_code="APR"
        )
        strain = Strain.objects.create(
            organization=cls.organization, species=species, code="APR-LAB-1", number=1
        )
        cls.foreign, cls.local, cls.unlocated = [
            Box.objects.create(
                organization=cls.organization,
                strain=strain,
                global_code=f"APR-LAB-1.{number:03d}",
                box_number=f"{number:03d}",
                thermal_zone=zone,
            )
            for number, zone in enumerate((cls.foreign_zone, cls.local_zone, None), 1)
        ]
        now = timezone.now()
        cls.local_period = BoxLocation.objects.create(
            box=cls.local,
            thermal_zone=cls.local_zone,
            starts_at=now - timedelta(days=3),
            ends_at=now - timedelta(days=2),
            notes="Recorded local period",
        )
        cls.foreign_period = BoxLocation.objects.create(
            box=cls.local,
            thermal_zone=cls.foreign_zone,
            starts_at=now - timedelta(days=1),
        )
        BoxLocation.objects.create(
            box=cls.foreign, thermal_zone=cls.foreign_zone, starts_at=now
        )
        cls.event = SubcultureEvent.objects.create(parent_box=cls.unlocated)
        for child in (cls.foreign, cls.local):
            BoxLineage.objects.create(
                parent_box=cls.unlocated, child_box=child, subculture_event=cls.event
            )

    def assert_current_zones(self, rows):
        self.assertIsNone(rows[self.foreign.pk]["thermal_zone"])
        self.assertEqual(rows[self.foreign.pk]["global_code"], self.foreign.global_code)
        self.assertEqual(
            rows[self.local.pk]["thermal_zone"],
            ThermalZoneSummarySerializer(self.local_zone).data,
        )
        self.assertEqual(
            rows[self.local.pk]["thermal_zone"]["target_temperature_c"], "0.0"
        )

    def get_page(self, url_name):
        client = APIClient()
        client.force_authenticate(self.admin)
        response = client.get(
            reverse(url_name), HTTP_X_ORGANIZATION_ID=str(self.organization.pk)
        )
        self.assertEqual(response.status_code, 200)
        return {row["id"]: row for row in response.data["results"]}

    def test_box_list_masks_foreign_current_zone(self):
        rows = self.get_page("api_box_list")
        self.assert_current_zones(rows)
        self.assertIsNone(rows[self.unlocated.pk]["thermal_zone"])

    def test_inventory_masks_foreign_current_zone_and_keeps_last_local_period(self):
        rows = self.get_page("api_admin_box_inventory")
        self.assert_current_zones(rows)
        self.assertIsNone(rows[self.unlocated.pk]["thermal_zone"])
        self.assertIsNone(rows[self.foreign.pk]["last_location"])
        self.assertEqual(
            rows[self.local.pk]["last_location"],
            BoxLocationSerializer(self.local_period).data,
        )
        self.assertIsNone(rows[self.unlocated.pk]["last_location"])

    def test_inventory_fallback_masks_foreign_periods(self):
        serializer = BoxInventorySerializer()
        with self.assertNumQueries(2):
            foreign_only = serializer.get_last_location(self.foreign)
            with_local = serializer.get_last_location(self.local)
        self.assertIsNone(foreign_only)
        self.assertEqual(with_local, BoxLocationSerializer(self.local_period).data)

    def test_inventory_does_not_trust_a_prefetched_foreign_period(self):
        self.local.inventory_last_locations = [self.foreign_period]
        with self.assertNumQueries(0):
            self.assertIsNone(BoxInventorySerializer().get_last_location(self.local))

    def test_lineage_children_mask_foreign_zones_with_or_without_supplied_boxes(self):
        with self.subTest(source="lineage relation"):
            rows = {
                row["id"]: row
                for row in SubcultureEventSerializer(self.event).data["children"]
            }
            self.assert_current_zones(rows)

        child_boxes = list(
            box_list_queryset_for_user(self.admin, [self.organization.pk]).filter(
                pk__in=[self.foreign.pk, self.local.pk]
            )
        )
        with self.subTest(source="preloaded children"), self.assertNumQueries(0):
            children = SubcultureEventSerializer(
                context={"child_boxes": child_boxes}
            ).get_children(self.event)
            rows = {row["id"]: row for row in children}
            self.assert_current_zones(rows)

    def test_list_and_inventory_zone_projections_keep_fixed_query_budgets(self):
        for get_queryset, serializer, budget in (
            (box_list_queryset_for_user, BoxListSerializer, 5),
            (box_inventory_queryset_for_user, BoxInventorySerializer, 6),
        ):
            for limit in (1, 3):
                with self.subTest(serializer=serializer.__name__, limit=limit):
                    queryset = get_queryset(
                        self.admin, [self.organization.pk, self.partner.pk]
                    ).order_by("pk")[:limit]
                    with self.assertNumQueries(budget):
                        boxes = list(queryset)
                    with self.assertNumQueries(0):
                        rows = serializer(boxes, many=True).data
                    self.assertEqual(len(rows), limit)
                    self.assertIsNone(rows[0]["thermal_zone"])
                    if serializer is BoxInventorySerializer and limit == 3:
                        self.assertEqual(
                            rows[1]["last_location"]["id"], self.local_period.pk
                        )
