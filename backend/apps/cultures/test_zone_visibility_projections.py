from datetime import date, datetime, timedelta
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.test import TestCase
from django.urls import reverse
from django.utils import timezone
from rest_framework.test import APIClient

from apps.accounts.models import OrganizationMembership
from apps.organizations.models import Organization
from apps.taxonomy.models import Species, Strain

from .api_views import (
    box_inventory_queryset_for_user,
    box_list_queryset_for_user,
    box_queryset_for_user,
)
from .models import (
    Box,
    BoxLineage,
    BoxLocation,
    BoxMovement,
    SubcultureEvent,
    ThermalZone,
)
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

    def test_both_foreign_endpoints_keep_the_instant_on_active_and_inactive_boxes(self):
        other_zone = ThermalZone.objects.create(
            organization=self.partner, name="Second partner cabinet"
        )
        instant = datetime.fromisoformat("2026-09-09T06:12:34+00:00")
        movement = BoxMovement.objects.create(
            box=self.foreign,
            from_thermal_zone=self.foreign_zone,
            to_thermal_zone=other_zone,
            moved_at=instant,
            kind=BoxMovement.Kind.ORDINARY,
        )
        client = APIClient()
        client.force_authenticate(self.admin)
        headers = {"HTTP_X_ORGANIZATION_ID": str(self.organization.pk)}

        for status in (Box.Status.ACTIVE, Box.Status.INACTIVE):
            with self.subTest(status=status):
                Box.objects.filter(pk=self.foreign.pk).update(
                    status=status,
                    thermal_zone=other_zone if status == Box.Status.ACTIVE else None,
                )
                with patch(
                    "apps.cultures.api_views.timezone.localdate",
                    return_value=date(2026, 10, 3),
                ):
                    overview = client.get(
                        reverse("api_overview_active_boxes"), **headers
                    )
                self.assertEqual(overview.status_code, 200)
                boxes = {row["id"]: row for row in overview.json()["results"]}
                rows = []
                if status == Box.Status.ACTIVE:
                    rows.append((boxes[self.foreign.pk]["movements"], "id", "moved_at"))
                else:
                    self.assertNotIn(self.foreign.pk, boxes)

                for endpoint, key, id_field, instant_field in (
                    ("api_box_detail", "movements", "id", "moved_at"),
                    (
                        "api_box_history",
                        "events",
                        "recorded_movement_id",
                        "occurred_at",
                    ),
                    ("api_export_box_trend", "movements", "id", "moved_at"),
                ):
                    response = client.get(
                        reverse(endpoint, args=[self.foreign.pk]),
                        {"date_from": "2026-07-03", "date_to": "2026-10-03"}
                        if endpoint == "api_export_box_trend"
                        else {},
                        **headers,
                    )
                    self.assertEqual(response.status_code, 200, response.data)
                    rows.append((response.json()[key], id_field, instant_field))
                for events, id_field, instant_field in rows:
                    matches = [
                        row for row in events if row.get(id_field) == movement.pk
                    ]
                    self.assertEqual(len(matches), 1)
                    row = matches[0]
                    self.assertEqual(row["kind"], "ordinary")
                    self.assertEqual(
                        datetime.fromisoformat(row[instant_field]), instant
                    )
                    self.assertIsNone(row["from_thermal_zone"])
                    self.assertIsNone(row["to_thermal_zone"])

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

    def test_explicit_empty_scope_never_loads_authorized_boxes(self):
        users = get_user_model().objects
        member = users.create_user(
            username="scope-member", email="scope-member@example.org"
        )
        admin = users.create_user(
            username="scope-admin", email="scope-admin@example.org"
        )
        superuser = users.create_superuser(
            username="scope-root", email="scope-root@example.org"
        )
        for user, role in (
            (member, OrganizationMembership.Role.VIEWER),
            (admin, OrganizationMembership.Role.ADMIN),
        ):
            OrganizationMembership.objects.create(
                user=user, organization=self.organization, role=role
            )
        for helper in (
            box_queryset_for_user,
            box_list_queryset_for_user,
            box_inventory_queryset_for_user,
        ):
            for actor in (member, admin, self.admin, superuser):
                with self.subTest(helper=helper.__name__, actor=actor.username):
                    self.assertTrue(
                        helper(actor, None).filter(pk=self.local.pk).exists()
                    )
                    self.assertEqual(list(helper(actor, [])), [])
                    with self.assertNumQueries(0):
                        self.assertEqual(list(helper(actor, ())), [])

    def test_list_and_inventory_zone_projections_keep_fixed_query_budgets(self):
        for get_queryset, serializer, budget in (
            (box_list_queryset_for_user, BoxListSerializer, 6),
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
