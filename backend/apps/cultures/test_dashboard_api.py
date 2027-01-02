from datetime import timedelta
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.db import connection
from django.test.utils import CaptureQueriesContext
from django.urls import reverse
from django.utils import timezone
from rest_framework.test import APITestCase

from apps.accounts.models import OrganizationMembership
from apps.measurements.models import BiologicalMeasurement
from apps.organizations.models import Organization
from apps.taxonomy.models import Species, Strain

from .models import Box, BoxLocation, ThermalZone


class DashboardApiTests(APITestCase):
    @classmethod
    def setUpTestData(cls):
        cls.now = timezone.now()
        cls.today = timezone.localdate(cls.now)
        cls.user = get_user_model().objects.create_user(
            username="dashboard", email="dashboard@example.org"
        )
        cls.org = Organization.objects.create(name="A Dashboard laboratory")
        cls.other_org = Organization.objects.create(name="B Dashboard laboratory")
        for org in (cls.org, cls.other_org):
            OrganizationMembership.objects.create(
                user=cls.user,
                organization=org,
                role=OrganizationMembership.Role.LAB_TECHNICIAN,
            )
        species = Species.objects.create(
            scientific_name="Aurelia dashboard", genus_species_code="ADB"
        )
        cls.strain = Strain.objects.create(
            organization=cls.org, species=species, code="ADB-DASH-1"
        )
        cls.other_strain = Strain.objects.create(
            organization=cls.other_org, species=species, code="ADB-OTH-1"
        )
        cls.zone = ThermalZone.objects.create(
            organization=cls.org, name="Dashboard zone", is_active=False
        )
        cls.other_zone = ThermalZone.objects.create(
            organization=cls.other_org, name="Other zone"
        )

    def setUp(self):
        self.client.force_authenticate(self.user)
        self.url = reverse("api_dashboard")

    def box(self, number, *, strain=None, status=Box.Status.ACTIVE):
        strain = strain or self.strain
        return Box.objects.create(
            organization=strain.organization,
            strain=strain,
            status=status,
            global_code=f"{strain.code}.{number:03d}",
            box_number=str(number),
        )

    def measurement(self, box, polyp_count, *, days=0, strobila_count=None, **kwargs):
        return BiologicalMeasurement.objects.create(
            box=box,
            measured_on=self.today + timedelta(days=days),
            user=self.user,
            polyp_count=polyp_count,
            ephyrae_count=1,
            strobila_count=strobila_count,
            **kwargs,
        )

    def test_dashboard_query_budget_with_eight_distinct_environment_sources(self):
        entries = []
        for number in range(8):
            box = self.box(number + 1)
            entries.append(
                self.measurement(box, number, days=-number, environment_source_box=box)
            )
            BoxLocation.objects.create(box=box, thermal_zone=self.zone)
        self.box(9)  # Active, but no known current count.
        inactive = self.box(10, status=Box.Status.INACTIVE)
        old = self.measurement(inactive, 20, days=-30, strobila_count=0)
        self.measurement(inactive, 999, days=-30, duplicate_of=old, strobila_count=999)
        self.measurement(
            self.box(1, strain=self.other_strain), 999, days=1, strobila_count=999
        )

        with self.assertNumQueries(12):
            response = self.client.get(
                self.url, HTTP_X_ORGANIZATION_ID=str(self.org.pk)
            )
        self.assertEqual(response.status_code, 200)
        data = response.json()
        self.assertEqual([row["id"] for row in data["organizations"]], [self.org.pk])
        self.assertEqual(
            data["stats"],
            {
                "boxes_total": 10,
                "active_boxes": 9,
                "species_count": 1,
                "thermal_zones": 1,
                "current_polyps": 28,
                "current_polyps_unknown_box_count": 1,
                "measured_polyps": 48,
                "measured_ephyrae": 9,
                "measured_strobilae": 0,
            },
        )
        self.assertEqual(
            [row["id"] for row in data["latest_entries"]],
            [entry.pk for entry in entries],
        )
        for row, entry in zip(data["latest_entries"], entries, strict=True):
            self.assertTrue(row["can_edit"])
            self.assertEqual(row["user"], self.user.username)
            self.assertEqual(row["environment_source_box"], entry.box_id)
            self.assertIsNone(row["strobila_count"])
            self.assertEqual(
                [loc["thermal_zone"]["id"] for loc in row["environment_locations"]],
                [self.zone.pk],
            )
        self.assertEqual(data["latest_entries"][0]["polyp_count"], 0)

    def test_environment_periods_preserve_order_and_distinguish_absent_source(self):
        box = self.box(1)
        source = self.box(2, status=Box.Status.INACTIVE)
        empty_source = self.box(3, status=Box.Status.INACTIVE)
        start = self.now - timedelta(days=40)
        later = BoxLocation.objects.create(
            box=source, thermal_zone=self.zone, starts_at=self.now
        )
        earlier = BoxLocation.objects.create(
            box=source, thermal_zone=self.zone, starts_at=start, ends_at=self.now
        )
        BoxLocation.objects.create(
            box=source, thermal_zone=self.other_zone, starts_at=start
        )

        shared = [
            self.measurement(box, 1, days=-day, environment_source_box=source)
            for day in (0, 7)
        ]
        empty = self.measurement(box, 1, days=-14, environment_source_box=empty_source)
        absent = self.measurement(box, 1, days=-21)

        response = self.client.get(self.url)
        self.assertEqual(response.status_code, 200)
        entries = {row["id"]: row for row in response.json()["latest_entries"]}
        for entry in shared:
            self.assertEqual(entries[entry.pk]["environment_source_box"], source.pk)
            self.assertEqual(
                [row["id"] for row in entries[entry.pk]["environment_locations"]],
                [earlier.pk, later.pk],
            )
        self.assertEqual(entries[empty.pk]["environment_source_box"], empty_source.pk)
        self.assertEqual(entries[empty.pk]["environment_locations"], [])
        self.assertIsNone(entries[absent.pk]["environment_source_box"])
        self.assertIsNone(entries[absent.pk]["environment_locations"])
        self.assertIsNone(response.json()["stats"]["measured_strobilae"])

    def test_foreign_environment_source_is_indistinguishable_from_no_source(self):
        box = self.box(1)
        source = self.box(1, strain=self.other_strain)
        BoxLocation.objects.create(box=source, thermal_zone=self.other_zone)
        entry = self.measurement(box, 0, strobila_count=0, salinity_psu="0.00")
        same_org = self.measurement(box, 1, days=-7, environment_source_box=box)
        period = BoxLocation.objects.create(box=box, thermal_zone=self.zone)
        records = BiologicalMeasurement.objects.filter(pk=entry.pk)
        headers = {"HTTP_X_ORGANIZATION_ID": str(self.org.pk)}

        for label, role, organizations in (
            ("member", OrganizationMembership.Role.LAB_TECHNICIAN, [self.org]),
            ("admin", OrganizationMembership.Role.ADMIN, [self.org]),
            (
                "two-org-admin",
                OrganizationMembership.Role.ADMIN,
                [self.org, self.other_org],
            ),
            ("superuser", None, []),
        ):
            with self.subTest(actor=label):
                actor = get_user_model().objects.create_user(
                    username=label,
                    email=f"{label}@example.org",
                    is_superuser=role is None,
                )
                for organization in organizations:
                    OrganizationMembership.objects.create(
                        user=actor, organization=organization, role=role
                    )
                self.client.force_authenticate(actor)
                records.update(environment_source_box=None)
                with CaptureQueriesContext(connection) as absent_queries:
                    absent = self.client.get(self.url, **headers)
                self.assertEqual(absent.status_code, 200)
                row, local = absent.json()["latest_entries"]
                self.assertEqual(row["id"], entry.pk)
                self.assertIsNone(row["environment_source_box"])
                self.assertIsNone(row["environment_locations"])
                self.assertEqual(row["polyp_count"], 0)
                self.assertEqual(row["strobila_count"], 0)
                self.assertEqual(row["salinity_psu"], "0.00")
                self.assertEqual(local["id"], same_org.pk)
                self.assertEqual(local["environment_source_box"], box.pk)
                self.assertEqual(
                    [location["id"] for location in local["environment_locations"]],
                    [period.pk],
                )

                # Represent an inconsistent legacy link without changing the write API.
                records.update(environment_source_box=source)
                with self.assertNumQueries(len(absent_queries)):
                    inconsistent = self.client.get(self.url, **headers)
                self.assertEqual(inconsistent.status_code, 200)
                self.assertEqual(records.get().environment_source_box_id, source.pk)
                self.assertEqual(inconsistent.json(), absent.json())

    def test_foreign_environment_source_matches_missing_on_box_readers(self):
        OrganizationMembership.objects.filter(user=self.user).update(
            role=OrganizationMembership.Role.ADMIN
        )
        box = self.box(1)
        foreign = self.box(1, strain=self.other_strain)
        BoxLocation.objects.create(box=foreign, thermal_zone=self.other_zone)
        entry = self.measurement(box, 0, strobila_count=0, salinity_psu="0.00")
        local = self.measurement(box, 2, days=-7, environment_source_box=box)
        period = BoxLocation.objects.create(box=box, thermal_zone=self.zone)
        second_local_source = self.box(2)
        second_period = BoxLocation.objects.create(
            box=second_local_source, thermal_zone=self.zone
        )
        records = BiologicalMeasurement.objects.filter(pk=entry.pk)
        headers = {"HTTP_X_ORGANIZATION_ID": str(self.org.pk)}

        for route, args in (
            ("api_box_detail", [box.pk]),
            ("api_box_measurements", [box.pk]),
            ("api_box_list", []),
            ("api_admin_box_inventory", []),
        ):
            with self.subTest(route=route):
                url = reverse(route, args=args)
                records.update(environment_source_box=None)
                with CaptureQueriesContext(connection) as absent_queries:
                    absent = self.client.get(url, **headers)
                self.assertEqual(absent.status_code, 200)
                data = absent.json()
                if route == "api_box_detail":
                    row = data["latest_measurement"]
                    self.assertEqual(data["biological_measurements"][0], row)
                    history = data["biological_measurements"]
                elif route == "api_box_measurements":
                    history = data["results"]
                    row = history[0]
                else:
                    history = []
                    row = next(
                        item for item in data["results"] if item["id"] == box.pk
                    )["latest_measurement"]
                self.assertEqual(row["id"], entry.pk)
                self.assertIsNone(row["environment_source_box"])
                self.assertIsNone(row["environment_locations"])
                self.assertEqual(row["polyp_count"], 0)
                self.assertEqual(row["strobila_count"], 0)
                self.assertEqual(row["salinity_psu"], "0.00")
                if history:
                    self.assertEqual(history[1]["id"], local.pk)
                    self.assertEqual(history[1]["environment_source_box"], box.pk)
                    self.assertEqual(
                        [p["id"] for p in history[1]["environment_locations"]],
                        [period.pk],
                    )

                # Bypass model validation to represent an inconsistent legacy link.
                records.update(environment_source_box=foreign)
                with CaptureQueriesContext(connection) as foreign_queries:
                    masked = self.client.get(url, **headers)
                self.assertEqual(masked.status_code, 200)
                self.assertEqual(masked.json(), data)
                self.assertEqual(len(foreign_queries), len(absent_queries))
                self.assertEqual(records.get().environment_source_box_id, foreign.pk)

                if history:
                    records.update(environment_source_box=second_local_source)
                    with self.assertNumQueries(len(absent_queries)):
                        both_local = self.client.get(url, **headers)
                    self.assertEqual(both_local.status_code, 200)
                    key = (
                        "biological_measurements"
                        if route == "api_box_detail"
                        else "results"
                    )
                    rows = both_local.json()[key]
                    self.assertEqual(
                        rows[0]["environment_source_box"], second_local_source.pk
                    )
                    self.assertEqual(
                        [p["id"] for p in rows[0]["environment_locations"]],
                        [second_period.pk],
                    )

    def test_dashboard_with_no_authorized_organization_is_empty(self):
        self.measurement(self.box(1), 5)
        self.client.force_authenticate(
            get_user_model().objects.create_user(
                username="no-memberships", email="no-memberships@example.org"
            )
        )
        denied = self.client.get(self.url, HTTP_X_ORGANIZATION_ID=str(self.org.pk))
        self.assertEqual(denied.status_code, 403)
        with self.assertNumQueries(1):
            response = self.client.get(self.url)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(
            response.json(),
            {
                "organizations": [],
                "latest_entries": [],
                "recent_accesses": [],
                "stats": {
                    "boxes_total": 0,
                    "active_boxes": 0,
                    "species_count": 0,
                    "thermal_zones": 0,
                    "current_polyps": 0,
                    "current_polyps_unknown_box_count": 0,
                    "measured_polyps": 0,
                    "measured_ephyrae": 0,
                    "measured_strobilae": 0,
                },
            },
        )

    def test_recent_accesses_and_latest_entries_break_timestamp_ties_by_id(self):
        first_box = self.box(1)
        second_box = self.box(2)
        with patch("django.utils.timezone.now", return_value=self.now):
            first_access = self.client.post(
                reverse("api_box_access", args=[first_box.pk]),
                HTTP_X_ORGANIZATION_ID=str(self.org.pk),
            )
            second_access = self.client.post(
                reverse("api_box_access", args=[second_box.pk]),
                HTTP_X_ORGANIZATION_ID=str(self.org.pk),
            )
            first_entry = self.measurement(first_box, 10, days=0)
            second_entry = self.measurement(second_box, 20, days=0)
        self.assertEqual(first_access.status_code, 201)
        self.assertEqual(second_access.status_code, 201)

        with CaptureQueriesContext(connection) as queries:
            response = self.client.get(
                self.url, HTTP_X_ORGANIZATION_ID=str(self.org.pk)
            )
        self.assertEqual(response.status_code, 200)
        data = response.json()
        self.assertEqual(
            [row["object_id"] for row in data["recent_accesses"]],
            [second_box.global_code, first_box.global_code],
        )
        self.assertEqual(
            [row["id"] for row in data["latest_entries"]],
            [second_entry.pk, first_entry.pk],
        )
        access_sql = [
            query["sql"]
            for query in queries
            if "audit_auditlog" in query["sql"] and "ORDER BY" in query["sql"]
        ]
        self.assertEqual(len(access_sql), 1)
        self.assertIn('"audit_auditlog"."id" DESC', access_sql[0])
        entry_sql = [
            query["sql"]
            for query in queries
            if "measurements_biologicalmeasurement" in query["sql"]
            and "ORDER BY" in query["sql"]
        ]
        self.assertTrue(
            any(
                '"measurements_biologicalmeasurement"."id" DESC' in sql
                for sql in entry_sql
            )
        )
