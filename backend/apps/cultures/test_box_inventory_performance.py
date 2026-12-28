from collections import defaultdict
from datetime import date, timedelta
from statistics import median
from time import perf_counter

from django.contrib.auth import get_user_model
from django.db import connection
from django.test import TestCase
from django.test.utils import CaptureQueriesContext
from django.urls import reverse
from django.utils import timezone
from rest_framework.test import APIClient

from apps.accounts.models import OrganizationMembership
from apps.measurements.models import BiologicalMeasurement
from apps.organizations.models import Organization
from apps.taxonomy.models import Species, Strain

from .box_inventory_ordering import ORDERING_FIELDS
from .models import Box, BoxLocation, ThermalZone


class AdminBoxInventoryPerformanceTests(TestCase):
    def setUp(self):
        user_model = get_user_model()
        self.admin = user_model.objects.create_user(
            username="inventory_perf_admin",
            email="inventory_perf_admin@example.org",
            password="secret",
        )
        self.technician = user_model.objects.create_user(
            username="inventory_perf_tech",
            email="inventory_perf_tech@example.org",
            password="secret",
        )
        self.organization = Organization.objects.create(name="Perf inventory lab")
        self.other_organization = Organization.objects.create(name="Other perf lab")
        OrganizationMembership.objects.create(
            user=self.admin,
            organization=self.organization,
            role=OrganizationMembership.Role.ADMIN,
        )
        OrganizationMembership.objects.create(
            user=self.technician,
            organization=self.organization,
            role=OrganizationMembership.Role.LAB_TECHNICIAN,
        )
        self.species = Species.objects.create(
            scientific_name="Aurelia perf",
            genus_species_code="APF",
        )
        self.strain = Strain.objects.create(
            species=self.species,
            code="APF-LAB-1",
            number=1,
            origin_code="LAB",
        )
        self.zone = ThermalZone.objects.create(
            organization=self.organization,
            name="Perf Zone 15.0°C",
            target_temperature_c=15,
        )
        self.second_zone = ThermalZone.objects.create(
            organization=self.organization,
            name="Perf Zone 20.0°C",
            target_temperature_c=20,
        )
        self.api_client = APIClient()
        self.api_client.force_authenticate(user=self.admin)

    def create_box(
        self, number, *, status=Box.Status.ACTIVE, zone=None, organization=None
    ):
        organization = organization or self.organization
        return Box.objects.create(
            organization=organization,
            global_code=f"APF-LAB-1.{number:03d}",
            box_number=f"{number:03d}",
            strain=self.strain,
            status=status,
            thermal_zone=zone,
        )

    def _populate_box_with_history(self, number, *, now):
        source = self.create_box(
            1000 + number,
            status=Box.Status.INACTIVE,
            organization=self.organization,
        )
        BoxLocation.objects.create(
            box=source,
            thermal_zone=self.zone,
            starts_at=now - timedelta(days=90),
            ends_at=now - timedelta(days=60),
        )
        box = self.create_box(
            number,
            status=Box.Status.PENDING_REVIEW,
            zone=self.second_zone,
        )
        Box.objects.filter(pk=box.pk).update(created_on=date(2026, 7, 3))
        BoxLocation.objects.create(
            box=box,
            thermal_zone=self.zone,
            starts_at=now - timedelta(days=50),
            ends_at=now - timedelta(days=20),
        )
        BoxLocation.objects.create(
            box=box,
            thermal_zone=self.second_zone,
            starts_at=now - timedelta(days=19),
        )
        BiologicalMeasurement.objects.create(
            box=box,
            measured_on=date(2025, 1, 6),
            polyp_count=10,
            ephyrae_count=1,
        )
        BiologicalMeasurement.objects.create(
            box=box,
            measured_on=date(2026, 1, 5),
            polyp_count=0,
            ephyrae_count=0,
            environment_source_box=source,
        )
        return box

    def test_inventory_query_count_is_pinned_and_constant_across_page_sizes(self):
        now = timezone.now()
        first_box = self._populate_box_with_history(1, now=now)
        url = reverse("api_admin_box_inventory")
        headers = {"HTTP_X_ORGANIZATION_ID": str(self.organization.id)}

        with CaptureQueriesContext(connection) as small_page_queries:
            small_response = self.api_client.get(url, **headers)
        self.assertEqual(small_response.status_code, 200)

        for number in range(2, 25):
            self._populate_box_with_history(number, now=now)

        # Query budget (constant regardless of page size):
        # 2 org/admin scope checks + 1 institution summary/total
        # + 1 distinct creation years + 1 paginated boxes
        # + 3 current-state prefetches + 1 latest measurements
        # + 1 latest locations + 1 batched inherited environment_locations = 11.
        with self.assertNumQueries(len(small_page_queries)):
            full_response = self.api_client.get(url, **headers)

        self.assertEqual(full_response.status_code, 200)
        self.assertEqual(len(full_response.data["results"]), 24)
        self.assertEqual(len(small_page_queries), 11)

        first_item = next(
            item for item in full_response.data["results"] if item["id"] == first_box.id
        )
        self.assertEqual(first_item["inventory_created_on"], "2025-01-06")
        self.assertEqual(first_item["latest_measurement"]["polyp_count"], 0)
        self.assertEqual(first_item["latest_measurement"]["ephyrae_count"], 0)
        self.assertEqual(
            len(first_item["latest_measurement"]["environment_locations"]), 1
        )
        self.assertEqual(
            first_item["last_location"]["thermal_zone"]["id"], self.second_zone.id
        )

    def test_explicit_orderings_have_a_fixed_query_budget(self):
        now = timezone.now()
        for number in range(1, 25):
            self._populate_box_with_history(number, now=now)
        url = reverse("api_admin_box_inventory")
        headers = {"HTTP_X_ORGANIZATION_ID": str(self.organization.id)}

        for field in sorted(ORDERING_FIELDS):
            # Keep the rows with inherited measurements on the first page.
            ordering = "-location" if field == "location" else field
            for limit in (1, 24):
                with self.subTest(ordering=ordering, limit=limit):
                    # Location reads the scoped zone keys once; no sort adds per-row queries.
                    with self.assertNumQueries(12 if field == "location" else 11):
                        response = self.api_client.get(
                            url,
                            {"ordering": ordering, "limit": limit},
                            **headers,
                        )
                    self.assertEqual(response.status_code, 200)
                    self.assertEqual(len(response.data["results"]), limit)

    def benchmark_inventory_ordering(self):
        """Opt-in timing probe: run by its full test label on an isolated database."""
        now = timezone.now()
        zones = ThermalZone.objects.bulk_create(
            [
                ThermalZone(
                    organization=self.organization,
                    name=f"Étagère {i // 3} {15 + i % 3} °C",
                    target_temperature_c=15 + i % 3,
                )
                for i in range(24)
            ]
        )
        boxes = Box.objects.bulk_create(
            [
                Box(
                    organization=self.organization,
                    strain=self.strain,
                    global_code=f"APF-LAB-{1 + i % 20}.{i}",
                    box_number=str(i),
                    status=Box.Status.ACTIVE if i % 4 else Box.Status.INACTIVE,
                    thermal_zone=zones[i % len(zones)] if i % 4 and i % 10 else None,
                )
                for i in range(1, 3001)
            ],
            batch_size=250,
        )
        BoxLocation.objects.bulk_create(
            [
                BoxLocation(
                    box=box,
                    thermal_zone=zones[(i + j) % len(zones)],
                    starts_at=now - timedelta(days=28 - j * 7),
                    ends_at=now - timedelta(days=22 - j * 7),
                )
                for i, box in enumerate(boxes)
                if i % 12
                for j in range(3)
            ],
            batch_size=500,
        )
        monday = date(2024, 1, 1)
        BiologicalMeasurement.objects.bulk_create(
            [
                BiologicalMeasurement(
                    box=box,
                    week_start=monday + timedelta(weeks=j),
                    measured_on=monday + timedelta(weeks=j, days=i % 7),
                    polyp_count=(i + j) % 161,
                    ephyrae_count=(i + j) % 53,
                )
                for i, box in enumerate(boxes)
                if i % 10
                for j in range(12)
            ],
            batch_size=500,
        )
        with connection.cursor() as cursor:
            cursor.execute("ANALYZE")
        endpoint = reverse("api_admin_box_inventory")
        headers = {"HTTP_X_ORGANIZATION_ID": str(self.organization.id)}
        timings = defaultdict(list)
        orders = (None, *sorted(ORDERING_FIELDS), "-location")
        for offset in (0, 2000):
            for iteration in range(8):
                for order in orders:
                    calls = []

                    def meter(execute, sql, params, many, context):
                        start = perf_counter()
                        result = execute(sql, params, many, context)
                        calls.append((perf_counter() - start) * 1000)
                        return result

                    params = {"limit": 24, "offset": offset}
                    if order:
                        params["ordering"] = order
                    with connection.execute_wrapper(meter):
                        response = self.api_client.get(endpoint, params, **headers)
                    self.assertEqual(response.status_code, 200, response.data)
                    self.assertEqual(response.data["count"], 3000)
                    self.assertEqual(len(response.data["results"]), 24)
                    if iteration:
                        timings[(offset, order)].append((len(calls), sum(calls)))
        for (offset, order), runs in timings.items():
            counts = {count for count, _ in runs}
            self.assertEqual(counts, {11 if order in ("location", "-location") else 10})
            print(
                f"BENCH {connection.vendor} offset={offset:4} {order or 'default':21} "
                f"queries={counts.pop()} total_sql_ms={median(ms for _, ms in runs):.2f}",
                flush=True,
            )

    def test_inventory_include_meta_zero_matches_page_data_with_fewer_queries(self):
        for number in range(1, 6):
            box = self.create_box(
                number,
                status=Box.Status.PENDING_REVIEW if number <= 2 else Box.Status.ACTIVE,
                zone=self.zone,
            )
            BiologicalMeasurement.objects.create(
                box=box,
                measured_on=date(2026, 2, 2),
                polyp_count=0 if number == 1 else number,
                ephyrae_count=0,
            )
        self.create_box(
            99,
            status=Box.Status.PENDING_REVIEW,
            organization=self.other_organization,
        )
        url = reverse("api_admin_box_inventory")
        headers = {"HTTP_X_ORGANIZATION_ID": str(self.organization.id)}
        params = {"limit": 2, "offset": 2, "status": Box.Status.ACTIVE}

        with CaptureQueriesContext(connection) as with_meta_queries:
            with_meta = self.api_client.get(url, params, **headers)
        with CaptureQueriesContext(connection) as without_meta_queries:
            without_meta = self.api_client.get(
                url, {**params, "include_meta": "0"}, **headers
            )

        self.assertEqual(with_meta.status_code, 200)
        self.assertEqual(without_meta.status_code, 200)
        self.assertEqual(without_meta.data["count"], with_meta.data["count"])
        self.assertEqual(without_meta.data["results"], with_meta.data["results"])
        self.assertEqual(without_meta.data["selection"], with_meta.data["selection"])
        self.assertEqual(
            without_meta.data["filter_options"]["reference_date"],
            with_meta.data["filter_options"]["reference_date"],
        )
        self.assertNotIn("summary", without_meta.data)
        self.assertNotIn("creation_years", without_meta.data["filter_options"])
        self.assertEqual(len(without_meta_queries), len(with_meta_queries) - 2)
        self.assertNotIn(
            "APF-LAB-1.099",
            {item["global_code"] for item in without_meta.data["results"]},
        )

        # Unfiltered pagination with include_meta=0 skips the creation-years scan.
        with CaptureQueriesContext(connection) as unfiltered_full:
            self.api_client.get(url, {"limit": 2, "offset": 2}, **headers)
        with CaptureQueriesContext(connection) as unfiltered_slim:
            self.api_client.get(
                url, {"limit": 2, "offset": 2, "include_meta": "0"}, **headers
            )
        self.assertEqual(len(unfiltered_slim), len(unfiltered_full) - 1)

        tech_client = APIClient()
        tech_client.force_authenticate(user=self.technician)
        forbidden = tech_client.get(url, {"include_meta": "0"}, **headers)
        self.assertEqual(forbidden.status_code, 403)
