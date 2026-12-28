"""Zone summary query count and data isolation with synthetic fixtures."""

from datetime import datetime, timedelta, timezone as datetime_timezone
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.db import connection
from django.test import TestCase
from django.urls import reverse
from rest_framework.test import APIClient

from apps.accounts.models import OrganizationMembership
from apps.measurements.models import (
    BiologicalMeasurement,
    DailyTemperature,
    Probe,
    ProbeLocationAssignment,
    ProbeTemperatureBucket,
    SalinityMeasurement,
    TemperatureMeasurement,
)
from apps.organizations.models import Organization
from apps.taxonomy.models import Species, Strain

from .models import Box, ThermalZone
from .serializers import ThermalZoneSerializer
from .api_views import thermal_zone_summary_queryset


NOW = datetime(2026, 11, 25, 12, tzinfo=datetime_timezone.utc)


class ThermalZoneSummaryApiTests(TestCase):
    @classmethod
    def setUpTestData(cls):
        cls.organization = Organization.objects.create(name="Summary laboratory")
        cls.other_organization = Organization.objects.create(name="Other laboratory")
        cls.user = get_user_model().objects.create_user(
            username="zone-summary",
            email="zone-summary@example.org",
        )
        for org in (cls.organization, cls.other_organization):
            OrganizationMembership.objects.create(
                user=cls.user,
                organization=org,
                role=OrganizationMembership.Role.LAB_TECHNICIAN,
            )
        cls.strain = Strain.objects.create(
            species=Species.objects.create(
                scientific_name="Summary species", genus_species_code="SSP"
            ),
            code="SUMMARY",
        )

    def setUp(self):
        # Keep SQLite's one-time JSON capability probe outside the query budgets.
        _ = connection.features.has_json_object_function
        self.client = APIClient()
        self.client.force_authenticate(self.user)

    def zones(self):
        return self.client.get(
            reverse("api_thermal_zone_list"),
            HTTP_X_ORGANIZATION_ID=str(self.organization.pk),
        )

    def create_zone(self, index, populated):
        zone = ThermalZone.objects.create(
            organization=self.organization, name=f"Cabinet {index:02}"
        )
        for number in range(3):
            code = f"{index:02}-{number}"
            box = Box.objects.create(
                organization=self.organization,
                thermal_zone=zone,
                strain=self.strain,
                global_code=f"SSP-SUMMARY.{code}",
                box_number=code,
            )
            if number < 2:
                BiologicalMeasurement.objects.create(
                    box=box, measured_on=NOW.date(), polyp_count=0
                )
            probe = Probe.objects.create(
                organization=self.organization,
                thermal_zone=zone,
                code=code,
                probe_type=Probe.ProbeType.IMINILIDE,
                external_serial=f"logger-{index}",
                external_channel=number,
            )
            ProbeLocationAssignment.objects.create(
                probe=probe,
                thermal_zone=zone,
                valid_from=NOW - timedelta(days=1),
            )
            if populated:
                TemperatureMeasurement.objects.create(
                    probe=probe, measured_at=NOW, temperature_c=0
                )
        if populated:
            for day, value in ((NOW.date() - timedelta(days=1), 12), (NOW.date(), 0)):
                DailyTemperature.objects.create(
                    thermal_zone=zone,
                    date=day,
                    min_temperature_c=value,
                    average_temperature_c=value,
                    max_temperature_c=value,
                    measurement_count=1,
                )
                SalinityMeasurement.objects.create(
                    thermal_zone=zone, measured_on=day, salinity_psu=value
                )
        return zone

    @patch("django.utils.timezone.now", return_value=NOW)
    def test_query_count_across_zone_volumes(self, _now):

        for start, end in ((0, 2), (2, 29), (29, 50)):
            for index in range(start, end):
                self.create_zone(index, populated=index == 0 or 2 <= index <= 13)
            with self.subTest(zone_count=end), self.assertNumQueries(13):
                response = self.zones()
                self.assertEqual(response.status_code, 200)
                self.assertEqual(len(response.json()["results"]), end)

    @patch("django.utils.timezone.now", return_value=NOW)
    def test_detail_summary_uses_active_assignments_at_fixed_query_cost(self, _now):
        zone = self.create_zone(0, populated=False)
        assigned_probe = zone.probe_assignments.first().probe
        elsewhere = ThermalZone.objects.create(
            organization=self.organization, name="Physical location"
        )
        assigned_probe.thermal_zone = elsewhere
        assigned_probe.save(update_fields=["thermal_zone"])
        for assignment in zone.probe_assignments.all():
            TemperatureMeasurement.objects.create(
                probe=assignment.probe, measured_at=NOW, temperature_c=0
            )
        unassigned_probe = Probe.objects.create(
            organization=self.organization,
            thermal_zone=zone,
            code="unassigned",
            probe_type=Probe.ProbeType.IMINILIDE,
            external_serial="unassigned",
            external_channel=10,
        )
        TemperatureMeasurement.objects.create(
            probe=unassigned_probe, measured_at=NOW, temperature_c=99
        )

        with self.assertNumQueries(10):
            detail = thermal_zone_summary_queryset(
                ThermalZone.objects.filter(pk=zone.pk)
            ).get()
            payload = ThermalZoneSerializer(detail).data
        self.assertEqual(payload["thermal_control"]["temperature_c"], 0)
        self.assertEqual(payload["thermal_control"]["eligible_probe_count"], 3)
        self.assertEqual(payload["probe_monitoring"]["last_reading_at"], NOW)

    def test_occupancy_projection_preserves_status_and_scope_at_constant_cost(self):
        zone = self.create_zone(0, populated=False)
        foreign_zone = ThermalZone.objects.create(
            organization=self.other_organization, name="Foreign"
        )
        for number, (owner, location, status) in enumerate(
            [
                (self.organization, zone, Box.Status.INACTIVE),
                (self.other_organization, zone, Box.Status.ACTIVE),
                (self.organization, foreign_zone, Box.Status.ACTIVE),
            ]
        ):
            Box.objects.create(
                organization=owner,
                thermal_zone=location,
                strain=self.strain,
                global_code=f"SSP-SUMMARY.extra-{number}",
                box_number=f"extra-{number}",
                status=status,
            )
        expected = {str(zone.pk): {"active": 3, "total": 4}}
        for size in (1, 21):
            for index in range(len(expected), size):
                additional_zone = self.create_zone(index, populated=False)
                expected[str(additional_zone.pk)] = {"active": 3, "total": 3}
            with self.subTest(zones=size), self.assertNumQueries(2):
                response = self.client.get(
                    reverse("api_box_list"),
                    {"view": "occupancy"},
                    HTTP_X_ORGANIZATION_ID=str(self.organization.pk),
                )
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.json(), expected)

    @patch("django.utils.timezone.now", return_value=NOW)
    def test_summary_preserves_zero_missing_readings_and_organization_scope(self, _now):
        populated = self.create_zone(0, populated=True)
        empty = self.create_zone(1, populated=False)
        bucket_only = self.create_zone(2, populated=False)
        for zone, last_at in (
            (populated, NOW + timedelta(seconds=1)),
            (bucket_only, NOW - timedelta(seconds=1)),
        ):
            ProbeTemperatureBucket.objects.create(
                probe=zone.probes.order_by("pk").first(),
                period_start=NOW - timedelta(minutes=15),
                period_minutes=15,
                last_measured_at=last_at,
                last_temperature_c=0,
                min_temperature_c=0,
                max_temperature_c=0,
                average_temperature_c=0,
                temperature_sum_c=0,
                measurement_count=1,
            )
        ThermalZone.objects.create(
            organization=self.other_organization, name="Foreign cabinet"
        )
        # Even an inconsistent legacy relation must not affect the active organization's summary.
        foreign_probe = Probe.objects.create(
            organization=self.other_organization,
            thermal_zone=empty,
            code="Foreign probe",
            probe_type=Probe.ProbeType.IMINILIDE,
            external_serial="foreign",
            external_channel=0,
        )
        TemperatureMeasurement.objects.create(
            probe=foreign_probe, measured_at=NOW, temperature_c=33
        )
        foreign_box = Box.objects.create(
            organization=self.other_organization,
            thermal_zone=populated,
            strain=self.strain,
            global_code="SSP-SUMMARY.foreign",
            box_number="foreign",
        )
        BiologicalMeasurement.objects.create(
            box=foreign_box, measured_on=NOW.date(), polyp_count=33
        )
        Box.objects.create(
            organization=self.organization,
            thermal_zone=populated,
            strain=self.strain,
            global_code="SSP-SUMMARY.inactive",
            box_number="inactive",
            status=Box.Status.INACTIVE,
        )

        response = self.zones()
        self.assertEqual(response.status_code, 200)
        rows = {row["id"]: row for row in response.json()["results"]}
        self.assertEqual(set(rows), {populated.pk, empty.pk, bucket_only.pk})
        zero = rows[populated.pk]
        self.assertEqual(zero["box_count"], 3)
        self.assertEqual(
            zero["current_polyp_totals"], {"polyp_count": 0, "unknown_box_count": 1}
        )
        self.assertEqual(zero["latest_temperature"]["average_temperature_c"], 0)
        self.assertEqual(zero["latest_salinity"]["salinity_psu"], 0)
        self.assertTrue(zero["latest_salinity"]["can_edit"])
        self.assertEqual(zero["thermal_control"]["temperature_c"], 0)
        self.assertEqual(zero["thermal_control"]["future_probe_count"], 1)
        self.assertEqual(
            zero["probe_monitoring"]["last_reading_at"], "2026-11-25T12:00:00Z"
        )
        self.assertFalse(zero["probe_monitoring"]["manual_entry_available"])

        missing = rows[empty.pk]
        self.assertEqual(len(missing["probes"]), 3)
        self.assertIsNone(missing["latest_temperature"])
        self.assertIsNone(missing["latest_salinity"])
        self.assertIsNone(missing["thermal_control"]["temperature_c"])
        self.assertEqual(missing["thermal_control"]["no_reading_probe_count"], 3)
        self.assertTrue(missing["probe_monitoring"]["has_collected_probes"])
        self.assertIsNone(missing["probe_monitoring"]["last_reading_at"])
        self.assertTrue(missing["probe_monitoring"]["manual_entry_available"])

        condensed = rows[bucket_only.pk]
        self.assertEqual(condensed["thermal_control"]["temperature_c"], 0)
        self.assertEqual(
            condensed["probe_monitoring"]["last_reading_at"], "2026-11-25T11:59:59Z"
        )
        self.assertFalse(condensed["probe_monitoring"]["manual_entry_available"])
        self.assertNotIn("thermal_monitoring", zero)
        self.assertNotIn("box_codes", zero)

    @patch("django.utils.timezone.now", return_value=NOW)
    def test_locations_list_monitoring_and_box_codes_query_count_is_constant(
        self, _now
    ):
        for start, end in ((0, 2), (2, 29), (29, 50)):
            for index in range(start, end):
                self.create_zone(index, populated=index == 0 or 2 <= index <= 13)
            with self.subTest(zone_count=end), self.assertNumQueries(15):
                response = self.client.get(
                    reverse("api_thermal_zone_list"),
                    {
                        "include_thermal_monitoring": "1",
                        "include_box_codes": "1",
                    },
                    HTTP_X_ORGANIZATION_ID=str(self.organization.pk),
                )
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response["Cache-Control"], "no-store")
                self.assertEqual(len(response.json()["results"]), end)

    @patch("django.utils.timezone.now", return_value=NOW)
    def test_locations_list_monitoring_and_box_codes_isolation_and_zero(self, _now):
        self.organization.temperature_watch_threshold_c = "0.5"
        self.organization.temperature_out_threshold_c = "1.5"
        self.organization.save(
            update_fields=[
                "temperature_watch_threshold_c",
                "temperature_out_threshold_c",
            ]
        )
        zero_zone = self.create_zone(0, populated=True)
        zero_zone.target_temperature_c = "0.0"
        zero_zone.save(update_fields=["target_temperature_c"])

        watch_zone = self.create_zone(1, populated=False)
        watch_zone.target_temperature_c = "10.0"
        watch_zone.save(update_fields=["target_temperature_c"])
        watch_probe = watch_zone.probe_assignments.first().probe
        TemperatureMeasurement.objects.create(
            probe=watch_probe, measured_at=NOW - timedelta(minutes=10), temperature_c=11
        )

        empty_zone = self.create_zone(2, populated=False)
        empty_zone.target_temperature_c = "18.0"
        empty_zone.save(update_fields=["target_temperature_c"])

        # Inactive and foreign boxes must never appear in box_codes.
        Box.objects.create(
            organization=self.organization,
            thermal_zone=zero_zone,
            strain=self.strain,
            global_code="SSP-SUMMARY.inactive",
            box_number="inactive",
            status=Box.Status.INACTIVE,
        )
        keeper = zero_zone.boxes.filter(status=Box.Status.ACTIVE).first()
        keeper.local_code = "LOC-KEEP-01"
        keeper.save(update_fields=["local_code"])
        Box.objects.create(
            organization=self.other_organization,
            thermal_zone=zero_zone,
            strain=self.strain,
            global_code="SSP-SUMMARY.foreign-box",
            box_number="foreign-box",
            status=Box.Status.ACTIVE,
        )
        # Foreign probe linked to empty_zone must never contribute readings.
        foreign_probe = Probe.objects.create(
            organization=self.other_organization,
            thermal_zone=empty_zone,
            code="FOREIGN-P",
            probe_type=Probe.ProbeType.IMINILIDE,
            external_serial="foreign-mon",
            external_channel=0,
        )
        ProbeLocationAssignment.objects.create(
            probe=foreign_probe,
            thermal_zone=empty_zone,
            valid_from=NOW - timedelta(days=1),
        )
        TemperatureMeasurement.objects.create(
            probe=foreign_probe, measured_at=NOW, temperature_c=25
        )
        ThermalZone.objects.create(
            organization=self.other_organization, name="Other institution zone"
        )

        response = self.client.get(
            reverse("api_thermal_zone_list"),
            {
                "include_thermal_monitoring": "1",
                "include_box_codes": "1",
            },
            HTTP_X_ORGANIZATION_ID=str(self.organization.pk),
        )
        self.assertEqual(response.status_code, 200)
        rows = {row["id"]: row for row in response.json()["results"]}
        self.assertEqual(set(rows), {zero_zone.pk, watch_zone.pk, empty_zone.pk})

        zero_payload = rows[zero_zone.pk]
        self.assertEqual(zero_payload["thermal_monitoring"]["mean_temperature_c"], 0)
        self.assertEqual(
            zero_payload["thermal_monitoring"]["deviation_level"], "normal"
        )
        self.assertEqual(
            zero_payload["thermal_monitoring"]["rounded_deviation_c"], "0.0"
        )
        self.assertTrue(len(zero_payload["thermal_monitoring"]["series"]) >= 1)
        self.assertIn("LOC-KEEP-01", zero_payload["box_codes"])
        self.assertIn("SSP-SUMMARY.00-0", zero_payload["box_codes"])
        self.assertNotIn("SSP-SUMMARY.inactive", zero_payload["box_codes"])
        self.assertNotIn("SSP-SUMMARY.foreign-box", zero_payload["box_codes"])

        watch_payload = rows[watch_zone.pk]
        self.assertEqual(watch_payload["thermal_monitoring"]["mean_temperature_c"], 11)
        self.assertEqual(
            watch_payload["thermal_monitoring"]["deviation_level"], "watch"
        )

        self.assertEqual(
            watch_payload["box_codes"],
            ["SSP-SUMMARY.01-0", "SSP-SUMMARY.01-1", "SSP-SUMMARY.01-2"],
        )
        self.assertNotIn("SSP-SUMMARY.01-0", zero_payload["box_codes"])

        empty_payload = rows[empty_zone.pk]
        self.assertNotIn("LOC-KEEP-01", empty_payload["box_codes"])
        self.assertNotIn("SSP-SUMMARY.00-0", empty_payload["box_codes"])
        self.assertIsNone(empty_payload["thermal_monitoring"]["mean_temperature_c"])
        self.assertIsNone(empty_payload["thermal_monitoring"]["deviation_level"])
        self.assertEqual(empty_payload["thermal_monitoring"]["series"], [])
