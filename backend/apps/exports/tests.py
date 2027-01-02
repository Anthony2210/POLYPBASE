import csv
from datetime import date, datetime, timedelta
from decimal import Decimal
from io import StringIO
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.db import connection
from django.test import SimpleTestCase, TestCase
from django.test.utils import CaptureQueriesContext
from django.urls import reverse
from django.utils import timezone

from apps.accounts.models import OrganizationMembership
from apps.audit.models import AuditLog
from apps.cultures.models import Box, BoxLocation, ThermalZone
from apps.measurements.models import BiologicalMeasurement, DailyTemperature
from apps.organizations.models import Organization
from apps.taxonomy.models import Species, Strain

from .models import DataExport
from .services import _sanitize_csv_cell, build_weekly_measurement_preview


class CsvCellTests(SimpleTestCase):
    def test_sanitizes_only_leading_prefixes_in_text(self):
        for prefix in ("=", "+", "-", "@", "\t", "\r"):
            with self.subTest(prefix=prefix):
                self.assertEqual(_sanitize_csv_cell(prefix), "'" + prefix)
                self.assertEqual(_sanitize_csv_cell("box" + prefix), "box" + prefix)
        self.assertEqual(_sanitize_csv_cell("'@"), "'@")
        self.assertEqual(_sanitize_csv_cell(0), 0)
        self.assertIsNone(_sanitize_csv_cell(None))


class WeeklyMeasurementPreviewTests(SimpleTestCase):
    def test_only_numeric_cells_contribute_to_each_total(self):
        content = (
            "Date,box_a_polypes,box_a_ephyrules,box_b_polypes,box_b_ephyrules\n"
            "2026_S18,invalid,0,,\n"
            "2026_S19,0,,7,\n"
        )
        with patch(
            "apps.exports.services.build_weekly_measurement_csv",
            return_value=(content, {}),
        ):
            points = build_weekly_measurement_preview(boxes=[])["points"]

        self.assertEqual(
            [
                (
                    point["polyp_count"],
                    point["ephyrae_count"],
                    point["measurement_count"],
                )
                for point in points
            ],
            [(None, 0, 0), (7, None, 2)],
        )


class MeasurementExportApiTests(TestCase):
    def setUp(self):
        user_model = get_user_model()
        self.user = user_model.objects.create_user(
            username="exporter", email="exporter@example.org", password="secret"
        )
        self.organization = Organization.objects.create(
            name="Aquarium de Paris",
            slug="aquarium-de-paris",
        )
        self.other_organization = Organization.objects.create(
            name="Aquarium partenaire",
            slug="aquarium-partenaire",
        )
        OrganizationMembership.objects.create(
            user=self.user,
            organization=self.organization,
            role=OrganizationMembership.Role.VIEWER,
        )

        self.species = Species.objects.create(
            scientific_name="Aurelia labiata",
            genus_species_code="ALA",
        )
        self.strain = Strain.objects.create(
            species=self.species,
            code="1-ATL",
        )
        self.zone = ThermalZone.objects.create(
            organization=self.organization,
            name="Armoire 10 C",
            target_temperature_c=Decimal("10.0"),
        )
        self.box = Box.objects.create(
            organization=self.organization,
            global_code="ALA-1.003-ATL",
            local_code="1.03",
            box_number="003",
            strain=self.strain,
            thermal_zone=self.zone,
        )

        BiologicalMeasurement.objects.create(
            box=self.box,
            measured_on=date(2026, 5, 6),
            polyp_count=100,
            ephyrae_count=5,
            user=self.user,
        )
        BiologicalMeasurement.objects.create(
            box=self.box,
            measured_on=date(2026, 5, 11),
            polyp_count=0,
            ephyrae_count=0,
            user=self.user,
        )
        DailyTemperature.objects.create(
            thermal_zone=self.zone,
            date=date(2026, 5, 6),
            average_temperature_c=Decimal("10.25"),
            measurement_count=1,
        )

    def test_export_options_are_scoped_to_accessible_organizations(self):
        foreign_zone = ThermalZone.objects.create(
            organization=self.other_organization,
            name="Armoire partenaire",
        )
        Box.objects.create(
            organization=self.other_organization,
            global_code="ALA-9.001-PAR",
            box_number="001",
            strain=self.strain,
            thermal_zone=foreign_zone,
        )
        self.client.login(username="exporter", password="secret")

        response = self.client.get(reverse("api_export_options"))

        self.assertEqual(response.status_code, 200)
        payload = response.json()
        self.assertEqual(
            [organization["id"] for organization in payload["organizations"]],
            [self.organization.id],
        )
        self.assertEqual(
            [box["global_code"] for box in payload["boxes"]],
            [self.box.global_code],
        )

    def test_weekly_csv_matches_the_historical_wide_structure(self):
        self.client.login(username="exporter", password="secret")

        response = self.client.get(
            reverse("api_export_measurements_csv"),
            {
                "boxes": str(self.box.id),
                "date_from": "2026-05-01",
                "date_to": "2026-05-17",
            },
        )

        self.assertEqual(response.status_code, 200)
        rows = list(csv.reader(StringIO(response.content.decode("utf-8-sig"))))
        self.assertEqual(
            rows[0],
            [
                "Date",
                "année",
                "semaines cumulées",
                "semaines",
                "numéro de boite",
                "1.03_polypes",
                "1.03_polypes_estime",
                "1.03_ephyrules",
                "1.03_ephyrules_estime",
                "1.03_temperature",
            ],
        )
        self.assertEqual(
            rows[1], ["2026_S18", "2026", "1", "18", "1.03", "", "", "", "", ""]
        )
        self.assertEqual(
            rows[2],
            ["2026_S19", "2026", "2", "19", "1.03", "100", "", "5", "", "10.25"],
        )
        self.assertEqual(
            rows[3], ["2026_S20", "2026", "3", "20", "1.03", "0", "", "0", "", "10"]
        )
        self.assertEqual(DataExport.objects.count(), 1)
        self.assertEqual(
            AuditLog.objects.filter(action=AuditLog.Action.EXPORT).count(),
            1,
        )

    def test_weekly_csv_sanitizes_dynamic_headers_and_data_without_losing_measurements(
        self,
    ):
        # Force the global-code fallback for legacy text labels.
        boxes = Box.objects.filter(pk=self.box.pk)
        boxes.update(local_code="", box_number="box")
        DailyTemperature.objects.filter(thermal_zone=self.zone).update(
            average_temperature_c=Decimal("-1.25")
        )
        ThermalZone.objects.filter(pk=self.zone.pk).update(
            target_temperature_c=Decimal("0")
        )
        self.client.force_login(self.user)
        filters = {
            "boxes": str(self.box.id),
            "date_from": "2026-05-01",
            "date_to": "2026-05-17",
        }

        for code in ('@Box, "sample"\nline', "\rBox"):
            with self.subTest(code=code):
                boxes.update(global_code=code)
                response = self.client.get(
                    reverse("api_export_measurements_csv"), filters
                )

                self.assertEqual(response.status_code, 200)
                content = StringIO(response.content.decode("utf-8-sig"), newline="")
                rows = list(csv.reader(content, strict=True))
                safe_code = "'" + code
                self.assertEqual(len(rows), 4)
                self.assertEqual(
                    rows[0][4:],
                    [
                        "numéro de boite",
                        f"{safe_code}_polypes",
                        f"{safe_code}_polypes_estime",
                        f"{safe_code}_ephyrules",
                        f"{safe_code}_ephyrules_estime",
                        f"{safe_code}_temperature",
                    ],
                )
                self.assertEqual(rows[1][4:], [safe_code, "", "", "", "", ""])
                self.assertEqual(rows[2][4:], [safe_code, "100", "", "5", "", "-1.25"])
                self.assertEqual(rows[3][4:], [safe_code, "0", "", "0", "", "0"])

        preview = self.client.get(reverse("api_export_measurements_preview"), filters)
        self.assertEqual(preview.status_code, 200)
        points = preview.json()["points"]
        self.assertEqual(
            [point["average_temperature_c"] for point in points], [None, -1.25, 0]
        )
        self.assertEqual([point["measurement_count"] for point in points], [0, 1, 1])

    def _weekly_csv_cell(self, box_id, week_label):
        self.client.login(username="exporter", password="secret")
        response = self.client.get(
            reverse("api_export_measurements_csv"),
            {
                "boxes": str(box_id),
                "date_from": "2026-05-01",
                "date_to": "2026-05-17",
            },
        )
        self.assertEqual(response.status_code, 200)
        rows = list(csv.reader(StringIO(response.content.decode("utf-8-sig"))))
        row = next(row for row in rows[1:] if row[0] == week_label)
        return row[5], row[7]

    def _create_bonus(self, box, measured_on, polyp_count):
        return BiologicalMeasurement.objects.create(
            box=box,
            measured_on=measured_on,
            polyp_count=polyp_count,
            ephyrae_count=0,
            user=self.user,
            original_observer=self.user,
            observer_status=BiologicalMeasurement.ObserverStatus.KNOWN,
            origin=BiologicalMeasurement.Origin.BOX_CREATION,
        )

    def _create_second_box(self):
        return Box.objects.create(
            organization=self.organization,
            global_code="ALA-1.004-ATL",
            local_code="1.04",
            box_number="004",
            strain=self.strain,
            thermal_zone=self.zone,
        )

    def test_weekly_csv_and_preview_week_with_only_a_bonus_show_the_bonus(self):
        box = self._create_second_box()
        self._create_bonus(box, date(2026, 5, 6), 42)

        self.assertEqual(self._weekly_csv_cell(box.id, "2026_S19"), ("42", "0"))
        response = self.client.get(
            reverse("api_export_measurements_preview"), {"boxes": str(box.id)}
        )
        self.assertEqual(response.status_code, 200)
        point = response.json()["points"][0]
        self.assertEqual(point["polyp_count"], 42)
        self.assertEqual(point["ephyrae_count"], 0)
        self.assertEqual(point["measurement_count"], 1)

    def test_weekly_csv_localizes_estimate_status_values(self):
        box = self._create_second_box()
        BiologicalMeasurement.objects.create(
            box=box,
            measured_on=date(2026, 5, 6),
            polyp_count=0,
            polyp_count_estimated=True,
            ephyrae_count=8,
            ephyrae_count_estimated=False,
            user=self.user,
        )
        self.client.login(username="exporter", password="secret")
        response = self.client.get(
            reverse("api_export_measurements_csv"),
            {"boxes": str(box.id), "date_from": "2026-05-01", "date_to": "2026-05-17"},
        )
        rows = list(csv.reader(StringIO(response.content.decode("utf-8-sig"))))
        row = next(row for row in rows[1:] if row[0] == "2026_S19")
        self.assertEqual(row[5:9], ["0", "oui", "8", "non"])

    def test_weekly_csv_week_with_only_a_regular_record_shows_the_regular(self):
        box = self._create_second_box()
        BiologicalMeasurement.objects.create(
            box=box,
            measured_on=date(2026, 5, 6),
            polyp_count=7,
            ephyrae_count=1,
            user=self.user,
        )

        self.assertEqual(self._weekly_csv_cell(box.id, "2026_S19"), ("7", "1"))

    def test_weekly_csv_regular_wins_over_a_later_bonus_in_the_same_week(self):
        # The regular record (2026-05-06) is backdated earlier than the bonus
        # (2026-05-08): it still wins the week cell, never last-wins by date.
        self._create_bonus(self.box, date(2026, 5, 8), 42)

        self.assertEqual(self._weekly_csv_cell(self.box.id, "2026_S19"), ("100", "5"))

    def test_weekly_csv_regular_wins_over_an_earlier_bonus_in_the_same_week(self):
        box = self._create_second_box()
        self._create_bonus(box, date(2026, 5, 4), 42)
        BiologicalMeasurement.objects.create(
            box=box,
            measured_on=date(2026, 5, 6),
            polyp_count=7,
            ephyrae_count=1,
            user=self.user,
        )

        self.assertEqual(self._weekly_csv_cell(box.id, "2026_S19"), ("7", "1"))

    def test_box_trend_returns_only_period_chart_data(self):
        BoxLocation.objects.create(
            box=self.box,
            thermal_zone=self.zone,
            starts_at=timezone.make_aware(datetime(2026, 5, 1, 8, 0)),
        )
        self.client.login(username="exporter", password="secret")

        response = self.client.get(
            reverse("api_export_box_trend", args=[self.box.id]),
            {
                "date_from": "2026-05-05",
                "date_to": "2026-05-10",
            },
        )

        self.assertEqual(response.status_code, 200)
        payload = response.json()
        self.assertEqual(
            set(payload),
            {"id", "biological_measurements", "locations", "movements"},
        )
        self.assertEqual(
            [
                measurement["measured_on"]
                for measurement in payload["biological_measurements"]
            ],
            ["2026-05-06"],
        )
        self.assertEqual(payload["locations"][0]["thermal_zone"]["id"], self.zone.id)
        self.assertEqual(payload["movements"], [])

    def test_box_trend_observer_identities_have_constant_query_count(self):
        observer = get_user_model().objects.create_user(
            username="export-observer",
            email="observer@example.org",
            first_name="Alice",
            last_name="Observer",
        )
        importer = get_user_model().objects.create_user(
            username="export-importer",
            email="importer@example.org",
            first_name="Bob",
            last_name="Importer",
        )
        for account in (observer, importer):
            OrganizationMembership.objects.create(
                user=account,
                organization=self.organization,
                role=OrganizationMembership.Role.VIEWER,
            )
        provenance = {
            "observer_status": BiologicalMeasurement.ObserverStatus.KNOWN,
            "original_observer": observer,
            "origin": BiologicalMeasurement.Origin.FILE_IMPORT,
            "import_format": BiologicalMeasurement.ImportFormat.CSV,
            "imported_by": importer,
        }
        self.box.biological_measurements.update(**provenance)
        for index in range(4):
            BiologicalMeasurement.objects.create(
                box=self.box,
                measured_on=date(2026, 5, 18) + timedelta(weeks=index),
                polyp_count=index,
                ephyrae_count=0,
                strobila_count=None if index == 0 else 0,
                salinity_psu=Decimal("0.00"),
                notes=f"Export row {index}",
                user=self.user,
                **provenance,
            )
        foreign_box = Box.objects.create(
            organization=self.other_organization,
            strain=self.strain,
            global_code="ALA-9.002-PAR",
            box_number="002",
        )
        foreign_measurement = BiologicalMeasurement.objects.create(
            box=foreign_box,
            measured_on=date(2026, 5, 6),
            polyp_count=999,
        )
        self.client.force_login(self.user)
        url = reverse("api_export_box_trend", args=[self.box.id])
        # Initialize the active-organization session before measuring requests.
        self.client.get(url, {"date_from": "2026-05-01", "date_to": "2026-05-10"})
        with CaptureQueriesContext(connection) as single_queries:
            single_response = self.client.get(
                url,
                {
                    "date_from": "2026-05-01",
                    "date_to": "2026-05-10",
                },
            )
        single_query_count = len(single_queries)
        with CaptureQueriesContext(connection) as multiple_queries:
            multiple_response = self.client.get(
                url,
                {
                    "date_from": "2026-05-01",
                    "date_to": "2026-06-14",
                },
            )

        multiple_query_count = len(multiple_queries)
        self.assertGreater(single_query_count, 0)
        self.assertEqual(single_response.status_code, 200)
        self.assertEqual(multiple_response.status_code, 200)
        single_rows = single_response.json()["biological_measurements"]
        rows = multiple_response.json()["biological_measurements"]
        self.assertEqual(len(single_rows), 1)
        self.assertEqual(len(rows), 6)
        self.assertEqual(rows[0], single_rows[0])
        self.assertEqual(
            [
                (row["polyp_count"], row["ephyrae_count"], row["strobila_count"])
                for row in rows
            ],
            [(100, 5, 0), (0, 0, 0), (0, 0, None), (1, 0, 0), (2, 0, 0), (3, 0, 0)],
        )
        self.assertEqual(rows[2]["salinity_psu"], "0.00")
        self.assertEqual(rows[2]["notes"], "Export row 0")
        for row in rows:
            self.assertEqual(row["user"], self.user.username)
            self.assertEqual(row["user_identity"]["email"], self.user.email)
            self.assertEqual(row["observer_status"], "known")
            self.assertEqual(row["original_observer_identity"]["email"], observer.email)
            self.assertEqual(row["original_observer_display"], "Alice OBSERVER")
            self.assertEqual(row["origin"], "file_import")
            self.assertEqual(row["import_format"], "csv")
            self.assertEqual(row["imported_by_identity"]["email"], importer.email)
            self.assertEqual(row["imported_by_display"], "Bob IMPORTER")
        self.assertNotIn(foreign_measurement.pk, [row["id"] for row in rows])
        foreign_response = self.client.get(
            reverse("api_export_box_trend", args=[foreign_box.id]),
            {"date_from": "2026-05-01", "date_to": "2026-06-14"},
        )
        self.assertEqual(foreign_response.status_code, 404)
        self.assertEqual(single_query_count, multiple_query_count)

    def test_box_trend_hides_boxes_from_another_organization(self):
        foreign_box = Box.objects.create(
            organization=self.other_organization,
            global_code="ALA-9.001-PAR",
            box_number="001",
            strain=self.strain,
        )
        self.client.login(username="exporter", password="secret")

        response = self.client.get(
            reverse("api_export_box_trend", args=[foreign_box.id]),
            {
                "date_from": "2026-05-01",
                "date_to": "2026-05-31",
            },
        )

        self.assertEqual(response.status_code, 404)

    def test_eligible_boxes_and_csv_exclude_boxes_without_measurements_in_period(self):
        empty_box = Box.objects.create(
            organization=self.organization,
            global_code="ALA-1.004-ATL",
            local_code="1.04",
            box_number="004",
            strain=self.strain,
            thermal_zone=self.zone,
        )
        BiologicalMeasurement.objects.create(
            box=empty_box,
            measured_on=date(2026, 4, 20),
            polyp_count=12,
            ephyrae_count=1,
            user=self.user,
        )
        self.client.login(username="exporter", password="secret")

        filters = {"date_from": "2026-05-01", "date_to": "2026-05-17"}
        eligibility_response = self.client.get(
            reverse("api_export_eligible_boxes"),
            filters,
        )
        csv_response = self.client.get(
            reverse("api_export_measurements_csv"),
            filters,
        )

        self.assertEqual(eligibility_response.status_code, 200)
        self.assertEqual(eligibility_response.json()["box_ids"], [self.box.id])
        self.assertEqual(
            eligibility_response.json()["latest_measurement_on_by_box"],
            {str(self.box.id): "2026-05-11"},
        )
        self.assertEqual(csv_response.status_code, 200)
        header = next(csv.reader(StringIO(csv_response.content.decode("utf-8-sig"))))
        self.assertIn("1.03_polypes", header)
        self.assertNotIn("1.04_polypes", header)

    def test_zone_scope_can_limit_measurements_or_include_other_locations(self):
        second_zone = ThermalZone.objects.create(
            organization=self.organization,
            name="Armoire 15 C",
            target_temperature_c=Decimal("15.0"),
        )
        BoxLocation.objects.create(
            box=self.box,
            thermal_zone=self.zone,
            starts_at=timezone.make_aware(datetime(2026, 5, 1, 8, 0)),
            ends_at=timezone.make_aware(datetime(2026, 5, 7, 18, 0)),
        )
        BoxLocation.objects.create(
            box=self.box,
            thermal_zone=second_zone,
            starts_at=timezone.make_aware(datetime(2026, 5, 8, 8, 0)),
        )
        self.box.thermal_zone = second_zone
        self.box.save(update_fields=["thermal_zone"])
        self.client.login(username="exporter", password="secret")

        filters = {
            "zones": str(self.zone.id),
            "date_from": "2026-05-01",
            "date_to": "2026-05-17",
        }
        strict_response = self.client.get(
            reverse("api_export_box_trend", args=[self.box.id]),
            filters,
        )
        extended_response = self.client.get(
            reverse("api_export_box_trend", args=[self.box.id]),
            {**filters, "include_other_zones": "true"},
        )

        self.assertEqual(strict_response.status_code, 200)
        self.assertEqual(
            [
                item["measured_on"]
                for item in strict_response.json()["biological_measurements"]
            ],
            ["2026-05-06"],
        )
        self.assertEqual(extended_response.status_code, 200)
        self.assertEqual(
            [
                item["measured_on"]
                for item in extended_response.json()["biological_measurements"]
            ],
            ["2026-05-06", "2026-05-11"],
        )

        eligibility_response = self.client.get(
            reverse("api_export_eligible_boxes"),
            filters,
        )
        self.assertEqual(eligibility_response.status_code, 200)
        self.assertEqual(eligibility_response.json()["box_ids"], [self.box.id])
        self.assertEqual(
            eligibility_response.json()["latest_measurement_on_by_box"],
            {str(self.box.id): "2026-05-06"},
        )

        strict_csv_response = self.client.get(
            reverse("api_export_measurements_csv"),
            filters,
        )
        extended_csv_response = self.client.get(
            reverse("api_export_measurements_csv"),
            {**filters, "include_other_zones": "true"},
        )
        strict_rows = list(
            csv.reader(StringIO(strict_csv_response.content.decode("utf-8-sig")))
        )
        extended_rows = list(
            csv.reader(StringIO(extended_csv_response.content.decode("utf-8-sig")))
        )
        polyp_column = strict_rows[0].index("1.03_polypes")
        strict_week_20 = next(row for row in strict_rows if row[0] == "2026_S20")
        extended_week_20 = next(row for row in extended_rows if row[0] == "2026_S20")
        self.assertEqual(strict_week_20[polyp_column], "")
        self.assertEqual(extended_week_20[polyp_column], "0")

    def test_preview_returns_aggregated_values_without_recording_an_export(self):
        self.client.login(username="exporter", password="secret")

        response = self.client.get(
            reverse("api_export_measurements_preview"),
            {
                "boxes": str(self.box.id),
                "date_from": "2026-05-01",
                "date_to": "2026-05-17",
            },
        )

        self.assertEqual(response.status_code, 200)
        payload = response.json()
        self.assertEqual(payload["metadata"]["box_count"], 1)
        self.assertEqual(payload["metadata"]["measurement_count"], 2)
        self.assertEqual(
            payload["points"],
            [
                {
                    "label": "2026_S18",
                    "polyp_count": None,
                    "ephyrae_count": None,
                    "average_temperature_c": None,
                    "measurement_count": 0,
                },
                {
                    "label": "2026_S19",
                    "polyp_count": 100,
                    "ephyrae_count": 5,
                    "average_temperature_c": 10.25,
                    "measurement_count": 1,
                },
                {
                    "label": "2026_S20",
                    "polyp_count": 0,
                    "ephyrae_count": 0,
                    "average_temperature_c": 10.0,
                    "measurement_count": 1,
                },
            ],
        )
        self.assertEqual(DataExport.objects.count(), 0)
        self.assertEqual(
            AuditLog.objects.filter(action=AuditLog.Action.EXPORT).count(), 0
        )

    def test_csv_filters_are_cumulative(self):
        other_species = Species.objects.create(scientific_name="Cassiopea andromeda")
        other_strain = Strain.objects.create(species=other_species, code="2-MED")
        other_box = Box.objects.create(
            organization=self.organization,
            global_code="CAN-2.001-MED",
            local_code="2.01",
            box_number="001",
            strain=other_strain,
            thermal_zone=self.zone,
        )
        BiologicalMeasurement.objects.create(
            box=other_box,
            measured_on=date(2026, 5, 6),
            polyp_count=40,
            ephyrae_count=1,
            user=self.user,
        )
        self.client.login(username="exporter", password="secret")

        response = self.client.get(
            reverse("api_export_measurements_csv"),
            {
                "species": f"{self.species.id},{other_species.id}",
                "strains": str(self.strain.id),
                "date_from": "2026-05-01",
                "date_to": "2026-05-10",
            },
        )

        self.assertEqual(response.status_code, 200)
        header = next(csv.reader(StringIO(response.content.decode("utf-8-sig"))))
        self.assertIn("1.03_polypes", header)
        self.assertNotIn("2.01_polypes", header)

    def test_csv_derives_short_box_number_when_local_code_is_missing(self):
        box = Box.objects.create(
            organization=self.organization,
            global_code="AFL-TAI-1.001",
            local_code="AFL-TAI-1.01",
            box_number="001",
            strain=self.strain,
            thermal_zone=self.zone,
        )
        BiologicalMeasurement.objects.create(
            box=box,
            measured_on=date(2026, 5, 6),
            polyp_count=12,
            ephyrae_count=3,
            user=self.user,
        )
        self.client.login(username="exporter", password="secret")

        response = self.client.get(
            reverse("api_export_measurements_csv"),
            {
                "boxes": str(box.id),
                "date_from": "2026-05-01",
                "date_to": "2026-05-10",
            },
        )

        self.assertEqual(response.status_code, 200)
        rows = list(csv.reader(StringIO(response.content.decode("utf-8-sig"))))
        self.assertIn("1.01_polypes", rows[0])
        self.assertNotIn("AFL-TAI-1.001_polypes", rows[0])
        self.assertNotIn("AFL-TAI-1.01_polypes", rows[0])
        self.assertEqual(rows[1][4], "1.01")

    def test_explicit_empty_export_scope_does_not_use_the_active_organization(self):
        users = get_user_model().objects
        admin = users.create_user(
            username="empty-export-admin", email="empty-export-admin@example.org"
        )
        dual_admin = users.create_user(
            username="empty-export-dual-admin",
            email="empty-export-dual-admin@example.org",
        )
        superuser = users.create_superuser(
            username="empty-export-root", email="empty-export-root@example.org"
        )
        for user, organization in (
            (admin, self.organization),
            (dual_admin, self.organization),
            (dual_admin, self.other_organization),
        ):
            OrganizationMembership.objects.create(
                user=user,
                organization=organization,
                role=OrganizationMembership.Role.ADMIN,
            )
        url = reverse("api_export_measurements_preview")
        headers = {"HTTP_X_ORGANIZATION_ID": str(self.organization.pk)}
        empty_response = {
            "points": [],
            "metadata": {
                "box_count": 0,
                "measurement_count": 0,
                "week_count": 0,
                "date_from": None,
                "date_to": None,
            },
        }
        for actor in (self.user, admin, dual_admin, superuser):
            self.client.force_login(actor)
            with self.subTest(actor=actor.username):
                default = self.client.get(url, **headers)
                self.assertEqual(default.status_code, 200)
                self.assertEqual(default.json()["metadata"]["box_count"], 1)
                empty = self.client.get(url, {"organizations": ""}, **headers)
                self.assertEqual(empty.status_code, 200)
                self.assertEqual(empty.json(), empty_response)

    def test_csv_rejects_an_unauthorized_organization(self):
        self.client.login(username="exporter", password="secret")

        response = self.client.get(
            reverse("api_export_measurements_csv"),
            {"organizations": str(self.other_organization.id)},
        )

        self.assertEqual(response.status_code, 403)
