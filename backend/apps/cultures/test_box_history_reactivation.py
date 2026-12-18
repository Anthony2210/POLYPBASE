"""A reactivation is one history entry; the starting location is the real start."""

from datetime import date, datetime, timezone
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.test import TestCase, override_settings
from django.urls import reverse

from apps.accounts.models import OrganizationMembership
from apps.measurements.historical_temperature_source import SOURCES
from apps.measurements.models import (
    BiologicalMeasurement,
    HistoricalTemperatureEvidence,
    HistoricalTemperatureReading,
)
from apps.organizations.models import Organization
from apps.taxonomy.models import Species, Strain

from .models import Box, BoxLocation, BoxMovement, ThermalZone
from .services import deactivate_box, reactivate_box

SOURCE_FILE = "Suivi_2026_actualisé_v2.xlsx"


@override_settings(SECURE_SSL_REDIRECT=False)
class ReactivationHistoryTests(TestCase):
    """Synthetic boxes with years of history, deactivated then reactivated."""

    @classmethod
    def setUpTestData(cls):
        cls.organization = Organization.objects.create(name="Reactivation lab")
        cls.user = get_user_model().objects.create_user(
            username="reactivation-admin", email="reactivation@example.org"
        )
        OrganizationMembership.objects.create(
            user=cls.user,
            organization=cls.organization,
            role=OrganizationMembership.Role.ADMIN,
        )
        species = Species.objects.create(
            scientific_name="Reactivation species", genus_species_code="REA"
        )
        cls.strain = Strain.objects.create(
            species=species, organization=cls.organization, code="REA-A"
        )
        cls.cool = ThermalZone.objects.create(
            organization=cls.organization, name="Cool", target_temperature_c="15.0"
        )
        cls.warm = ThermalZone.objects.create(
            organization=cls.organization, name="Warm", target_temperature_c="20.0"
        )
        for index, zone in enumerate((cls.cool, cls.warm), start=1):
            mapping_box = Box.objects.create(
                organization=cls.organization,
                strain=cls.strain,
                global_code=f"REA-TST-1.M{index:03d}",
                box_number=f"M{index:03d}",
            )
            BoxLocation.objects.create(
                box=mapping_box,
                thermal_zone=zone,
                starts_at=datetime(2022, 1, 3, tzinfo=timezone.utc),
            )

    def setUp(self):
        self.client.force_login(self.user)
        self.box = Box.objects.create(
            organization=self.organization,
            strain=self.strain,
            global_code="REA-TST-1.001",
            box_number="001",
        )
        rule = patch(
            "apps.cultures.historical_location_transitions.RULE_ORGANIZATION_ID",
            self.organization.pk,
        )
        rule.start()
        self.addCleanup(rule.stop)

    def stored_start(self):
        location = BoxLocation.objects.create(
            box=self.box,
            thermal_zone=self.cool,
            starts_at=datetime(2022, 1, 3, tzinfo=timezone.utc),
        )
        BoxMovement.objects.create(
            box=self.box,
            to_thermal_zone=self.cool,
            user=self.user,
            moved_at=location.starts_at,
            kind=BoxMovement.Kind.INITIAL_LOCATION,
            destination_location=location,
        )
        self.box.thermal_zone = self.cool
        self.box.save(update_fields=["thermal_zone"])

    def weekly_history(self):
        for day, temperature in (
            (date(2022, 1, 5), "15.0"),
            (date(2023, 3, 8), "20.0"),
            (date(2024, 5, 8), "15.0"),
        ):
            measurement = BiologicalMeasurement.objects.create(
                box=self.box, measured_on=day, polyp_count=1, ephyrae_count=0
            )
            iso = day.isocalendar()
            reading = HistoricalTemperatureReading(
                biological_measurement=measurement,
                iso_year=iso.year,
                iso_week=iso.week,
                temperature_c=temperature,
            )
            reading.save()
            HistoricalTemperatureEvidence(
                reading=reading,
                source_file=SOURCE_FILE,
                source_sha256=SOURCES[SOURCE_FILE][1],
                sheet="S",
                temperature_cell="C3",
                temperature_merged_range="C3:C4",
                source_value=temperature,
                source_box=self.box.global_code,
                polyp_cell="F3",
                polyp_value="1",
                ephyrae_cell="F4",
                ephyrae_value="0",
                week_cell="F1",
                week_value=str(iso.week),
                source_iso_year=iso.year,
                source_iso_week=iso.week,
            ).save()

    def stop_and_reactivate(self, deactivate=True):
        with patch("django.utils.timezone.now") as now:
            if deactivate:
                now.return_value = datetime(2026, 9, 1, 10, tzinfo=timezone.utc)
                deactivate_box(box=self.box, user=self.user, reason="Synthetic stop")
            else:
                Box.objects.filter(pk=self.box.pk).update(
                    status=Box.Status.INACTIVE, deactivated_on=date(2025, 7, 1)
                )
            now.return_value = datetime(2026, 10, 1, 10, tzinfo=timezone.utc)
            self.box.refresh_from_db()
            reactivate_box(box=self.box, thermal_zone=self.warm, user=self.user)

    def history(self):
        response = self.client.get(
            reverse("api_box_history", args=[self.box.pk]),
            HTTP_X_ORGANIZATION_ID=str(self.organization.pk),
        )
        self.assertEqual(response.status_code, 200)
        return response.json()

    def assert_one_reactivation_movement(self, data):
        moves = [
            event
            for event in data["events"]
            if event["provenance"] == "box_movement" and event["kind"] == "reactivation"
        ]
        self.assertEqual(len(moves), 1)
        # The lifecycle audit pairs with that movement instead of adding a row.
        audit = next(
            event
            for event in data["events"]
            if event["provenance"] == "lifecycle_audit"
            and event["kind"] == "reactivation"
        )
        self.assertEqual(
            audit["evidence"]["paired_movement_id"], moves[0]["recorded_movement_id"]
        )
        self.assertFalse(
            [
                event
                for event in data["events"]
                if event["kind"] == "initial_location"
                and event["occurred_at"] == moves[0]["occurred_at"]
            ]
        )

    def test_first_record_after_reactivation_is_not_a_starting_location(self):
        self.stored_start()
        self.stop_and_reactivate()
        BiologicalMeasurement.objects.create(
            box=self.box,
            measured_on=date(2026, 10, 7),
            polyp_count=3,
            ephyrae_count=0,
            temporal_precision=BiologicalMeasurement.TemporalPrecision.EXACT_DATE,
        )
        data = self.history()
        self.assert_one_reactivation_movement(data)
        self.assertIsNone(data["starting_location"])

    def test_week_only_start_pairs_with_the_stored_first_location(self):
        self.stored_start()
        self.weekly_history()
        self.stop_and_reactivate()
        data = self.history()
        self.assert_one_reactivation_movement(data)
        initial = BoxMovement.objects.get(
            box=self.box, kind=BoxMovement.Kind.INITIAL_LOCATION
        )
        start = data["starting_location"]
        self.assertEqual((start["iso_year"], start["iso_week"]), (2022, 1))
        # The UI shows the represented stored row once, as the starting location.
        self.assertEqual(start["represented_movement_id"], initial.pk)

    def test_imported_history_keeps_its_real_start_after_reactivation(self):
        self.weekly_history()
        self.stop_and_reactivate(deactivate=False)
        data = self.history()
        self.assert_one_reactivation_movement(data)
        start = data["starting_location"]
        self.assertEqual((start["iso_year"], start["iso_week"]), (2022, 1))
        self.assertEqual(start["thermal_zone"]["id"], self.cool.pk)

    def test_stored_rows_are_never_rewritten(self):
        self.stored_start()
        self.stop_and_reactivate()
        before = list(BoxMovement.objects.order_by("pk").values())
        periods = list(BoxLocation.objects.order_by("pk").values())
        self.history()
        self.assertEqual(list(BoxMovement.objects.order_by("pk").values()), before)
        self.assertEqual(list(BoxLocation.objects.order_by("pk").values()), periods)
