import csv
from datetime import date, datetime, timezone
from io import StringIO

from django.contrib.auth import get_user_model
from django.test import TestCase
from django.urls import reverse

from apps.accounts.models import OrganizationMembership
from apps.cultures.models import Box, BoxLocation, ThermalZone
from apps.measurements.models import BiologicalMeasurement, DailyTemperature
from apps.organizations.models import Organization
from apps.taxonomy.models import Species, Strain

from .services import build_weekly_measurement_csv


class ExportZoneVisibilityTests(TestCase):
    @classmethod
    def setUpTestData(cls):
        cls.organization = Organization.objects.create(name="Synthetic export lab")
        partner = Organization.objects.create(name="Synthetic partner lab")
        cls.user = get_user_model().objects.create_user(
            username="zone-exporter", email="zone-exporter@example.org"
        )
        for organization in (cls.organization, partner):
            OrganizationMembership.objects.create(
                user=cls.user,
                organization=organization,
                role=OrganizationMembership.Role.VIEWER,
            )
        cls.local_zone = ThermalZone.objects.create(
            organization=cls.organization, name="Local zone", target_temperature_c=12
        )
        cls.foreign_zone = ThermalZone.objects.create(
            organization=partner, name="Partner zone", target_temperature_c=26
        )
        species = Species.objects.create(
            scientific_name="Aurelia synthetic", genus_species_code="ASY"
        )
        strain = Strain.objects.create(
            organization=cls.organization, species=species, code="ASY-1"
        )
        cls.historical, cls.local, cls.current_foreign = (
            Box.objects.create(
                organization=cls.organization,
                strain=strain,
                global_code=f"ASY-1.{number:03}",
                local_code=f"1.{number:02}",
                box_number=f"{number:03}",
                thermal_zone=zone,
            )
            for number, zone in enumerate(
                (cls.local_zone, cls.local_zone, cls.foreign_zone), start=1
            )
        )
        foreign_start = datetime(2026, 6, 1, 8, tzinfo=timezone.utc)
        local_return = datetime(2026, 6, 10, 8, tzinfo=timezone.utc)
        BoxLocation.objects.create(
            box=cls.historical,
            thermal_zone=cls.foreign_zone,
            starts_at=foreign_start,
            ends_at=local_return,
        )
        BoxLocation.objects.create(
            box=cls.historical, thermal_zone=cls.local_zone, starts_at=local_return
        )
        for box, day, polyps, ephyrae in (
            (cls.historical, 2, 0, 0),
            (cls.local, 2, 3, 1),
            (cls.historical, 9, 5, 2),
            (cls.current_foreign, 9, 7, 0),
            (cls.historical, 16, 8, 1),
        ):
            BiologicalMeasurement.objects.create(
                box=box,
                measured_on=date(2026, 6, day),
                polyp_count=polyps,
                ephyrae_count=ephyrae,
            )
        for zone, temperature in ((cls.foreign_zone, 23), (cls.local_zone, 0)):
            DailyTemperature.objects.create(
                thermal_zone=zone,
                date=date(2026, 6, 2),
                average_temperature_c=temperature,
                measurement_count=1,
            )

    def setUp(self):
        self.client.force_login(self.user)

    def get_export(self, route, **filters):
        response = self.client.get(
            reverse(route), filters, HTTP_X_ORGANIZATION_ID=str(self.organization.pk)
        )
        self.assertEqual(response.status_code, 200)
        return response

    def test_options_keeps_owned_box_but_masks_foreign_current_zone(self):
        payload = self.get_export("api_export_options").json()
        self.assertEqual(
            [zone["id"] for zone in payload["zones"]], [self.local_zone.pk]
        )
        self.assertEqual(
            {box["id"]: box["thermal_zone_id"] for box in payload["boxes"]},
            {
                self.historical.pk: self.local_zone.pk,
                self.local.pk: self.local_zone.pk,
                self.current_foreign.pk: None,
            },
        )

    def test_csv_keeps_columns_and_counts_but_blanks_foreign_temperatures(self):
        response = self.get_export("api_export_measurements_csv")
        rows = list(csv.reader(StringIO(response.content.decode("utf-8-sig"))))
        header = ["Date", "année", "semaines cumulées", "semaines"]
        for code in ("1.01", "1.02", "1.03"):
            header.extend(
                [
                    "numéro de boite",
                    f"{code}_polypes",
                    f"{code}_polypes_estime",
                    f"{code}_ephyrules",
                    f"{code}_ephyrules_estime",
                    f"{code}_temperature",
                ]
            )
        self.assertEqual(rows[0], header)
        self.assertEqual(
            rows[1],
            [
                "2026_S23",
                "2026",
                "1",
                "23",
                "1.01",
                "0",
                "",
                "0",
                "",
                "",
                "1.02",
                "3",
                "",
                "1",
                "",
                "0",
                "1.03",
                "",
                "",
                "",
                "",
                "",
            ],
        )
        self.assertEqual(
            rows[2],
            [
                "2026_S24",
                "2026",
                "2",
                "24",
                "1.01",
                "5",
                "",
                "2",
                "",
                "",
                "1.02",
                "",
                "",
                "",
                "",
                "",
                "1.03",
                "7",
                "",
                "0",
                "",
                "",
            ],
        )
        self.assertEqual(rows[3][4:10], ["1.01", "8", "", "1", "", "12"])

    def test_preview_ignores_masked_temperatures_but_not_counts(self):
        points = self.get_export("api_export_measurements_preview").json()["points"]
        self.assertEqual(
            [
                (
                    point["polyp_count"],
                    point["ephyrae_count"],
                    point["measurement_count"],
                    point["average_temperature_c"],
                )
                for point in points
            ],
            [(3, 1, 2, 0), (12, 2, 2, None), (8, 1, 1, 12)],
        )

    def test_include_other_zones_keeps_foreign_stay_counts_without_temperature(self):
        points = self.get_export(
            "api_export_measurements_preview",
            zones=self.local_zone.pk,
            include_other_zones="true",
        ).json()["points"]
        self.assertEqual(points[1]["polyp_count"], 5)
        self.assertEqual(points[1]["measurement_count"], 1)
        self.assertIsNone(points[1]["average_temperature_c"])

    def test_weekly_csv_uses_a_fixed_query_budget(self):
        boxes = Box.objects.filter(organization=self.organization)
        for selection in (boxes.filter(pk=self.historical.pk), boxes):
            with self.assertNumQueries(4):
                build_weekly_measurement_csv(boxes=selection)
