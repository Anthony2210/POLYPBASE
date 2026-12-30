"""Zone setpoint fills display between a box's real temperature evidence."""

from datetime import date, datetime, timedelta, timezone
from unittest.mock import patch
from zoneinfo import ZoneInfo

from django.contrib.auth import get_user_model

from django.test import TestCase, override_settings

from django.urls import reverse
from django.utils import timezone as django_timezone

from apps.accounts.models import OrganizationMembership
from apps.measurements.models import (
    BiologicalMeasurement,
    DailyTemperature,
    HistoricalTemperatureEvidence,
    HistoricalTemperatureReading,
)
from apps.organizations.models import Organization
from apps.taxonomy.models import Species, Strain

from .historical_location_transitions import rule_applies
from .models import Box, BoxLocation, ThermalZone
from .services import (
    deactivate_box,
    move_box_to_thermal_zone,
    qualify_pending_box,
    reactivate_box,
)


@override_settings(SECURE_SSL_REDIRECT=False)
class BoxTemperatureSetpointTests(TestCase):
    @classmethod
    def setUpTestData(cls):
        cls.organization = Organization.objects.create(name="Setpoint A")
        cls.other = Organization.objects.create(name="Setpoint B")
        cls.user = get_user_model().objects.create_user(
            username="setpoint-viewer",
            email="setpoint-viewer@example.org",
        )
        OrganizationMembership.objects.create(
            user=cls.user,
            organization=cls.organization,
            role=OrganizationMembership.Role.VIEWER,
        )
        species = Species.objects.create(
            scientific_name="Setpoint species",
            genus_species_code="SEP",
        )
        strain = Strain.objects.create(
            species=species,
            organization=cls.organization,
            code="SEP-A",
        )
        other_strain = Strain.objects.create(
            species=species,
            organization=cls.other,
            code="SEP-B",
        )
        cls.box = Box.objects.create(
            organization=cls.organization,
            strain=strain,
            global_code="SEP-TST-1.001",
            box_number="001",
        )
        cls.other_box = Box.objects.create(
            organization=cls.other,
            strain=other_strain,
            global_code="SEP-TST-2.001",
            box_number="001",
        )
        cls.zone = ThermalZone.objects.create(
            organization=cls.organization,
            name="Cabinet setpoint 15",
            target_temperature_c="15.0",
        )
        cls.warm_zone = ThermalZone.objects.create(
            organization=cls.organization,
            name="Cabinet setpoint 20",
            target_temperature_c="20.0",
        )
        mapping_box = Box.objects.create(
            organization=cls.organization,
            strain=strain,
            global_code="SEP-TST-1.M001",
            box_number="M001",
        )
        BoxLocation.objects.create(
            box=mapping_box,
            thermal_zone=cls.warm_zone,
            starts_at=datetime(2026, 1, 1, tzinfo=timezone.utc),
        )
        cls.zero_zone = ThermalZone.objects.create(
            organization=cls.organization,
            name="Cabinet setpoint zero",
            target_temperature_c="0.0",
        )
        cls.blank_zone = ThermalZone.objects.create(
            organization=cls.organization,
            name="Cabinet without setpoint",
            target_temperature_c=None,
        )
        cls.foreign_zone = ThermalZone.objects.create(
            organization=cls.other,
            name="Foreign cabinet",
            target_temperature_c="25.0",
        )
        cls.today = date(2026, 10, 15)

    def setUp(self):
        self.client.force_login(self.user)
        self.clock = patch("django.utils.timezone.localdate", return_value=self.today)
        self.clock.start()
        self.addCleanup(self.clock.stop)

    def location(self, zone, start, end=None, unknown=False, box=None):
        return BoxLocation.objects.create(
            box=box or self.box,
            thermal_zone=zone,
            starts_at=datetime.fromisoformat(start).replace(tzinfo=timezone.utc),
            ends_at=datetime.fromisoformat(end).replace(tzinfo=timezone.utc)
            if end
            else None,
            end_date_unknown=unknown,
        )

    def reading(self, day, temperature, box=None):
        measurement = BiologicalMeasurement.objects.create(
            box=box or self.box,
            measured_on=day,
            polyp_count=1,
            ephyrae_count=0,
            user=self.user,
        )
        iso = day.isocalendar()
        saved = HistoricalTemperatureReading(
            biological_measurement=measurement,
            iso_year=iso.year,
            iso_week=iso.week,
            temperature_c=temperature,
        )
        saved.save()
        HistoricalTemperatureEvidence(
            reading=saved,
            source_file="synthetic.xlsx",
            source_sha256="b" * 64,
            sheet="S",
            temperature_cell="C3",
            temperature_merged_range="C3:C4",
            source_value=temperature,
            source_box=(box or self.box).global_code,
            polyp_cell="F3",
            polyp_value="1",
            ephyrae_cell="F4",
            ephyrae_value="0",
            week_cell="F1",
            week_value=str(iso.week),
            source_iso_year=iso.year,
            source_iso_week=iso.week,
        ).save()
        return saved

    def daily(self, zone, day, computed_from_probes):
        return DailyTemperature.objects.create(
            thermal_zone=zone,
            date=day,
            average_temperature_c="14.0",
            min_temperature_c="13.0",
            max_temperature_c="15.0",
            measurement_count=2,
            computed_from_probes=computed_from_probes,
        )

    def get(self, box=None, org=None):
        return self.client.get(
            reverse("api_box_temperature_setpoints", args=[(box or self.box).pk]),
            HTTP_X_ORGANIZATION_ID=str((org or self.organization).pk),
        )

    def assert_contiguous(self, points):
        previous = None
        for point in points:
            if previous is not None:
                self.assertEqual(
                    date.fromisoformat(point["interval_start"]),
                    date.fromisoformat(previous["interval_end"]) + timedelta(days=1),
                    "setpoint weeks must tile their fill without holes",
                )
            previous = point

    def test_fill_covers_historical_gaps_and_the_gap_before_probe_data(self):
        self.location(self.zone, "2026-01-01T12:00:00")
        # Historical ISO weeks 2 (01-05 to 01-11) and 6 (02-02 to 02-08).
        self.reading(date(2026, 1, 7), "15.0")
        self.reading(date(2026, 2, 4), "15.0")
        self.daily(self.zone, date(2026, 3, 1), computed_from_probes=True)
        response = self.get()
        self.assertEqual(response.status_code, 200)
        points = response.json()["results"]
        # December 7, 2026: the gap between two historical weeks shows the
        # stay's setpoint; the historical weeks themselves stay untouched.
        self.assertEqual(
            [(point["interval_start"], point["interval_end"]) for point in points],
            [
                ("2026-01-01", "2026-01-04"),
                ("2026-01-12", "2026-01-18"),
                ("2026-01-19", "2026-01-25"),
                ("2026-01-26", "2026-02-01"),
                ("2026-02-09", "2026-02-15"),
                ("2026-02-16", "2026-02-22"),
                ("2026-02-23", "2026-02-28"),
            ],
        )
        self.assert_contiguous(points[4:])
        for point in points:
            self.assertEqual(point["source_kind"], "zone_setpoint")
            self.assertEqual(point["temperature_c"], "15.0")
            self.assertEqual(point["zone_id"], self.zone.pk)
            self.assertEqual(point["zone_name"], self.zone.name)
            self.assertNotIn("evidence_count", point)
        self.assertEqual(
            [(point["iso_year"], point["iso_week"]) for point in points],
            [
                (2026, 1),
                (2026, 3),
                (2026, 4),
                (2026, 5),
                (2026, 7),
                (2026, 8),
                (2026, 9),
            ],
        )

    def test_location_without_probe_data_keeps_its_setpoint_up_to_today(self):
        self.location(self.zone, "2026-03-01T08:00:00")
        self.reading(date(2026, 2, 4), "15.0")
        response = self.get()
        points = response.json()["results"]
        self.assertTrue(points)
        self.assertEqual(points[0]["interval_start"], "2026-03-01")
        self.assertEqual(points[-1]["interval_end"], "2026-10-15")
        self.assert_contiguous(points)
        self.assertTrue(all(point["temperature_c"] == "15.0" for point in points))
        # Nothing is invented after today.
        self.assertEqual(
            self.get(box=self.box).json()["results"][-1]["interval_end"], "2026-10-15"
        )

    def test_probe_outage_after_probe_data_stays_a_gap(self):
        self.location(self.zone, "2026-01-01T12:00:00")
        self.reading(date(2026, 2, 4), "15.0")
        self.daily(self.zone, date(2026, 3, 1), computed_from_probes=True)
        self.daily(self.zone, date(2026, 3, 2), computed_from_probes=True)
        points = self.get().json()["results"]
        self.assertTrue(points)
        self.assertEqual(points[-1]["interval_end"], "2026-02-28")
        # No fill ever starts again after the outage, up to today.
        self.assertLessEqual(
            date.fromisoformat(points[-1]["interval_end"]), date(2026, 2, 28)
        )

    def test_manual_entry_wins_over_the_setpoint_on_its_day(self):
        self.location(self.zone, "2026-03-01T08:00:00")
        self.daily(self.zone, date(2026, 5, 10), computed_from_probes=False)
        points = self.get().json()["results"]
        self.assertTrue(points)
        covered = [
            day
            for point in points
            for day in (
                date.fromisoformat(point["interval_start"]) + timedelta(days=offset)
                for offset in range(
                    (
                        date.fromisoformat(point["interval_end"])
                        - date.fromisoformat(point["interval_start"])
                    ).days
                    + 1
                )
            )
        ]
        self.assertNotIn(date(2026, 5, 10), covered)
        before = [point for point in points if point["interval_end"] < "2026-05-10"]
        after = [point for point in points if point["interval_start"] > "2026-05-10"]
        self.assertEqual(before[-1]["interval_end"], "2026-05-09")
        self.assertEqual(after[0]["interval_start"], "2026-05-11")
        self.assert_contiguous(before)
        self.assert_contiguous(after)

    def test_a_moved_box_uses_each_location_setpoint(self):
        self.location(self.zone, "2026-01-01T12:00:00", "2026-03-31T12:00:00")
        self.location(self.warm_zone, "2026-04-01T12:00:00")
        self.reading(date(2026, 2, 4), "15.0")
        points = self.get().json()["results"]
        cabinet = [point for point in points if point["zone_id"] == self.zone.pk]
        warm = [point for point in points if point["zone_id"] == self.warm_zone.pk]
        self.assertTrue(cabinet)
        self.assertTrue(warm)
        self.assertEqual(cabinet[0]["interval_start"], "2026-01-01")
        self.assertEqual(cabinet[-1]["interval_end"], "2026-03-31")
        # The confirmed week (02-02 to 02-08) keeps its own value.
        self.assertFalse(
            [
                point
                for point in cabinet
                if point["interval_start"] <= "2026-02-08"
                and point["interval_end"] >= "2026-02-02"
            ]
        )
        self.assertTrue(all(point["temperature_c"] == "15.0" for point in cabinet))
        self.assertEqual(warm[0]["interval_start"], "2026-04-01")
        self.assertEqual(warm[-1]["interval_end"], "2026-10-15")
        self.assertTrue(all(point["temperature_c"] == "20.0" for point in warm))

    def test_reconstructed_move_switches_setpoint_on_the_marker_day(self):
        self.location(self.zone, "2026-01-01T00:00:00", "2026-02-23T00:00:00")
        # Weeks 2 (15.0) and 8 (20.0) reconstruct a move 15 -> 20 between them.
        self.reading(date(2026, 1, 7), "15.0")
        self.reading(date(2026, 2, 18), "20.0")
        with patch(
            "apps.cultures.historical_location_transitions.RULE_ORGANIZATION_ID",
            self.organization.pk,
        ):
            points = self.get().json()["results"]
        gap = [
            (point["zone_id"], point["interval_start"], point["interval_end"])
            for point in points
            if "2026-01-12" <= point["interval_start"] <= "2026-02-15"
        ]
        # The chart marker sits on 2026-01-29 (historicalMovementMarkerDate).
        self.assertEqual(
            gap,
            [
                (self.zone.pk, "2026-01-12", "2026-01-18"),
                (self.zone.pk, "2026-01-19", "2026-01-25"),
                (self.zone.pk, "2026-01-26", "2026-01-28"),
                (self.warm_zone.pk, "2026-01-29", "2026-02-01"),
                (self.warm_zone.pk, "2026-02-02", "2026-02-08"),
                (self.warm_zone.pk, "2026-02-09", "2026-02-15"),
            ],
        )
        switch = next(p for p in points if p["zone_id"] == self.warm_zone.pk)
        self.assertEqual(switch["temperature_c"], "20.0")
        self.assertFalse(
            [p for p in points if "2026-02-16" <= p["interval_start"] <= "2026-02-22"]
        )

    def test_reconstructed_destination_holds_until_the_next_recorded_change(self):
        # December 7, 2026: after the destination week, keep the reconstructed
        # location's setpoint, never the recorded stay's, until a recorded change.
        self.location(self.zone, "2026-01-01T00:00:00", "2026-03-16T00:00:00")
        self.location(self.zero_zone, "2026-03-16T00:00:00", "2026-03-30T00:00:00")
        self.reading(date(2026, 1, 7), "15.0")
        self.reading(date(2026, 2, 18), "20.0")
        with patch(
            "apps.cultures.historical_location_transitions.RULE_ORGANIZATION_ID",
            self.organization.pk,
        ):
            points = self.get().json()["results"]
        after = [
            (p["zone_id"], p["interval_start"], p["interval_end"])
            for p in points
            if p["interval_start"] >= "2026-02-23"
        ]
        self.assertEqual(
            after,
            [
                (self.warm_zone.pk, "2026-02-23", "2026-03-01"),
                (self.warm_zone.pk, "2026-03-02", "2026-03-08"),
                (self.warm_zone.pk, "2026-03-09", "2026-03-15"),
                # The next recorded stay keeps its own location's setpoint.
                (self.zero_zone.pk, "2026-03-16", "2026-03-22"),
                (self.zero_zone.pk, "2026-03-23", "2026-03-29"),
            ],
        )
        self.assertEqual(after[0][0], self.warm_zone.pk)

    def test_reconstructed_move_needs_the_institution_rule(self):
        self.location(self.zone, "2026-01-01T00:00:00", "2026-02-23T00:00:00")
        self.reading(date(2026, 1, 7), "15.0")
        self.reading(date(2026, 2, 18), "20.0")
        with patch(
            "apps.cultures.historical_location_transitions.RULE_ORGANIZATION_ID",
            self.other.pk,
        ):
            points = self.get().json()["results"]
        # Without a reconstructed move the gap keeps the stay's own setpoint.
        self.assertEqual({p["zone_id"] for p in points}, {self.zone.pk})

    def test_zero_setpoint_is_displayed_and_a_blank_setpoint_fills_nothing(self):
        # Distinct recorded starts keep both open periods, like the bands.
        self.location(self.zero_zone, "2026-05-01T08:00:00", unknown=True)
        self.location(self.blank_zone, "2026-05-02T08:00:00", unknown=True)
        points = self.get().json()["results"]
        self.assertEqual([point["temperature_c"] for point in points], ["0.0"])
        self.assertEqual([point["zone_id"] for point in points], [self.zero_zone.pk])
        self.assertEqual(points[0]["interval_start"], "2026-05-01")
        self.assertEqual(points[0]["interval_end"], "2026-05-01")

    def test_unknown_end_is_bounded_by_the_next_start(self):
        self.location(self.zone, "2026-01-01T12:00:00", unknown=True)
        self.location(self.warm_zone, "2026-06-01T12:00:00", "2026-06-30T12:00:00")
        for day in (date(2026, 5, 31), date(2026, 6, 6)):
            BiologicalMeasurement.objects.create(
                box=self.box, measured_on=day, polyp_count=0, user=self.user
            )
        points = self.get().json()["results"]
        cabinet = [point for point in points if point["zone_id"] == self.zone.pk]
        warm = [point for point in points if point["zone_id"] == self.warm_zone.pk]
        self.assertEqual(cabinet[-1]["interval_end"], "2026-05-31")
        self.assertEqual(warm[0]["interval_start"], "2026-06-01")
        self.assertEqual(warm[-1]["interval_end"], "2026-06-30")

    def test_final_unknown_end_uses_the_last_canonical_measurement(self):
        self.location(self.zone, "2026-05-01T12:00:00", unknown=True)
        BiologicalMeasurement.objects.create(
            box=self.box, measured_on=date(2026, 5, 6), polyp_count=0, user=self.user
        )
        points = self.get().json()["results"]
        self.assertEqual(points[0]["interval_start"], "2026-05-01")
        self.assertEqual(points[-1]["interval_end"], "2026-05-06")
        self.assert_contiguous(points)

    def test_inactive_box_has_no_fill_for_its_final_location(self):
        self.location(self.zone, "2026-05-01T12:00:00", unknown=True)
        for deactivated_on in (None, date(2026, 6, 1)):
            with self.subTest(deactivated_on=deactivated_on):
                Box.objects.filter(pk=self.box.pk).update(
                    status=Box.Status.INACTIVE, deactivated_on=deactivated_on
                )
                self.assertEqual(self.get().json()["results"], [])

    def test_fill_for_earlier_locations_never_passes_deactivation(self):
        self.location(self.zone, "2026-05-01T12:00:00", "2026-05-31T12:00:00")
        self.location(self.warm_zone, "2026-06-01T12:00:00")
        Box.objects.filter(pk=self.box.pk).update(
            status=Box.Status.INACTIVE, deactivated_on=date(2026, 5, 20)
        )
        points = self.get().json()["results"]
        self.assertEqual({point["zone_id"] for point in points}, {self.zone.pk})
        self.assertEqual(points[-1]["interval_end"], "2026-05-20")

    def test_reactivated_box_keeps_the_gap_between_occupancies(self):
        self.location(self.zone, "2026-05-01T12:00:00")
        self.box.thermal_zone = self.zone
        self.box.save(update_fields=["thermal_zone"])
        with patch(
            "django.utils.timezone.now",
            return_value=datetime(2026, 5, 6, 12, tzinfo=timezone.utc),
        ):
            deactivate_box(box=self.box, user=self.user, reason="Demo stop")
        with patch(
            "django.utils.timezone.now",
            return_value=datetime(2026, 6, 1, 12, tzinfo=timezone.utc),
        ):
            reactivate_box(box=self.box, thermal_zone=self.warm_zone, user=self.user)
        points = self.get().json()["results"]
        self.assertEqual(
            [
                (point["interval_start"], point["interval_end"])
                for point in points
                if point["zone_id"] == self.zone.pk
            ],
            [("2026-05-01", "2026-05-03"), ("2026-05-04", "2026-05-06")],
        )
        resumed = [point for point in points if point["zone_id"] == self.warm_zone.pk]
        self.assertEqual(resumed[0]["interval_start"], "2026-06-01")
        self.assertEqual(resumed[0]["display_starts_at"], "2026-06-01T12:00:00+00:00")
        self.assertEqual(resumed[-1]["interval_end"], "2026-10-15")
        self.assertEqual(points[1]["display_ends_at"], "2026-05-06T12:00:00+00:00")

    def test_reactivation_after_historical_qualification_keeps_stopped_gap(self):
        self.box.status = Box.Status.PENDING_REVIEW
        self.box.save(update_fields=["status"])
        original = self.location(self.zone, "2026-05-01T12:00:00")
        BiologicalMeasurement.objects.create(
            box=self.box, measured_on=date(2026, 5, 6), polyp_count=0, user=self.user
        )
        qualify_pending_box(
            box=self.box,
            target_status=Box.Status.INACTIVE,
            user=self.user,
            reason_missing_from_history=True,
        )
        original.refresh_from_db()
        self.assertTrue(original.end_date_unknown)
        with patch(
            "django.utils.timezone.now",
            return_value=datetime(2026, 6, 1, 12, tzinfo=timezone.utc),
        ):
            reactivate_box(box=self.box, thermal_zone=self.warm_zone, user=self.user)
        BiologicalMeasurement.objects.create(
            box=self.box, measured_on=date(2026, 6, 3), polyp_count=0, user=self.user
        )
        points = self.get().json()["results"]
        original_points = [
            point for point in points if point["zone_id"] == self.zone.pk
        ]
        resumed = [point for point in points if point["zone_id"] == self.warm_zone.pk]
        self.assertEqual(original_points[0]["interval_start"], "2026-05-01")
        self.assertEqual(original_points[-1]["interval_end"], "2026-05-06")
        self.assertEqual(resumed[0]["interval_start"], "2026-06-01")

    def test_move_day_splits_at_the_recorded_instant(self):
        move_box_to_thermal_zone(
            box=self.box,
            thermal_zone=self.zone,
            user=self.user,
            notes="",
            moved_at=datetime(2026, 5, 1, 12, tzinfo=timezone.utc),
        )
        move_box_to_thermal_zone(
            box=self.box,
            thermal_zone=self.warm_zone,
            user=self.user,
            notes="",
            moved_at=datetime(2026, 6, 1, 12, tzinfo=timezone.utc),
        )
        points = self.get().json()["results"]
        origin, destination = [
            point
            for point in points
            if point["interval_start"] <= "2026-06-01" <= point["interval_end"]
        ]
        self.assertEqual(origin["zone_id"], self.zone.pk)
        self.assertEqual(destination["zone_id"], self.warm_zone.pk)
        self.assertEqual(origin["display_ends_at"], "2026-06-01T12:00:00+00:00")
        self.assertEqual(destination["display_starts_at"], origin["display_ends_at"])

    def test_same_day_reading_blocks_only_the_latest_stay(self):
        self.location(self.zone, "2026-01-05T00:00:00")
        self.location(self.warm_zone, "2026-01-07T10:15:00")
        self.location(self.zone, "2026-01-07T15:45:00")
        self.reading(date(2026, 1, 7), "19.0")
        points = self.get().json()["results"]
        origin, intermediate, revisit = points[:3]
        self.assertEqual(
            [
                (p["zone_id"], p["interval_start"], p["interval_end"])
                for p in points[:3]
            ],
            [
                (self.zone.pk, "2026-01-05", "2026-01-07"),
                (self.warm_zone.pk, "2026-01-07", "2026-01-07"),
                (self.zone.pk, "2026-01-12", "2026-01-18"),
            ],
        )
        self.assertIsNone(origin.get("display_starts_at"))
        self.assertEqual(origin["display_ends_at"], "2026-01-07T10:15:00+00:00")
        self.assertEqual(intermediate["display_starts_at"], origin["display_ends_at"])
        self.assertEqual(intermediate["display_ends_at"], "2026-01-07T15:45:00+00:00")
        self.assertIsNone(revisit.get("display_starts_at"))

    def test_origin_week_does_not_block_destination_fill(self):
        self.location(self.zone, "2026-01-05T00:00:00", "2026-01-07T10:15:00")
        self.location(self.warm_zone, "2026-01-07T10:15:00")
        self.reading(date(2026, 1, 6), "19.0")
        first = self.get().json()["results"][0]
        self.assertEqual(first["zone_id"], self.warm_zone.pk)
        self.assertEqual(first["interval_start"], "2026-01-07")
        self.assertEqual(first["display_starts_at"], "2026-01-07T10:15:00+00:00")

    def test_manual_and_probe_days_block_partial_move_day_fill(self):
        self.location(self.zone, "2026-01-05T00:00:00", "2026-01-07T10:15:00")
        self.location(self.warm_zone, "2026-01-07T10:15:00")
        self.daily(self.zone, date(2026, 1, 7), computed_from_probes=False)
        self.daily(self.warm_zone, date(2026, 1, 7), computed_from_probes=True)
        (point,) = self.get().json()["results"]
        self.assertEqual(point["zone_id"], self.zone.pk)
        self.assertEqual(point["interval_end"], "2026-01-06")
        self.assertIsNone(point.get("display_ends_at"))

    def test_same_day_revisit_keeps_distinct_setpoint_ids(self):
        self.location(self.zone, "2026-01-07T08:00:00")
        self.location(self.warm_zone, "2026-01-07T10:15:00")
        self.location(self.zone, "2026-01-07T15:45:00")
        first, middle, last = self.get().json()["results"][:3]
        self.assertEqual(
            [p["zone_id"] for p in (first, middle, last)],
            [self.zone.pk, self.warm_zone.pk, self.zone.pk],
        )
        self.assertNotEqual(first["id"], last["id"])
        self.assertEqual(first["display_ends_at"], middle["display_starts_at"])
        self.assertEqual(middle["display_ends_at"], last["display_starts_at"])

    def test_unattributed_week_does_not_block_fill_in_later_stay(self):
        self.reading(date(2026, 1, 5), "19.0")
        self.location(self.zone, "2026-01-07T08:00:00")
        first = self.get().json()["results"][0]
        self.assertEqual(first["interval_start"], "2026-01-07")
        self.assertEqual(first["display_starts_at"], "2026-01-07T08:00:00+00:00")

    def test_inactive_box_keeps_fill_through_its_recorded_deactivation_day(self):
        move_box_to_thermal_zone(
            box=self.box,
            thermal_zone=self.zone,
            user=self.user,
            notes="",
            moved_at=datetime(2026, 5, 1, 12, tzinfo=timezone.utc),
        )
        with (
            patch(
                "django.utils.timezone.now",
                return_value=datetime(2026, 6, 1, 12, tzinfo=timezone.utc),
            ),
            patch("django.utils.timezone.localdate", return_value=date(2026, 6, 1)),
        ):
            deactivate_box(box=self.box, user=self.user, reason="Demo stop")
        points = self.get().json()["results"]
        self.assertTrue(points)
        self.assertEqual(points[0]["interval_start"], "2026-05-01")
        self.assertEqual(points[-1]["interval_end"], "2026-06-01")
        self.assert_contiguous(points)

    def test_box_arriving_during_a_probe_outage_gets_no_fill(self):
        self.daily(self.zone, date(2026, 3, 1), computed_from_probes=True)
        self.location(self.zone, "2026-04-01T12:00:00")
        self.daily(self.zone, date(2026, 5, 1), computed_from_probes=True)
        self.assertEqual(self.get().json()["results"], [])

    def test_merged_identity_and_canonical_box_return_the_same_fill(self):
        retired = Box.objects.create(
            organization=self.organization,
            strain=self.box.strain,
            global_code="SEP-TST-1.002",
            box_number="002",
            merged_into=self.box,
            status=Box.Status.INACTIVE,
        )
        self.location(
            self.zone, "2026-05-01T12:00:00", "2026-05-10T12:00:00", box=retired
        )
        self.location(self.zone, "2026-05-07T12:00:00", "2026-05-12T12:00:00")
        points = self.get().json()["results"]
        self.assertEqual(self.get(box=retired).json()["results"], points)
        self.assertEqual(
            [(point["interval_start"], point["interval_end"]) for point in points],
            [
                ("2026-05-01", "2026-05-03"),
                ("2026-05-04", "2026-05-10"),
                ("2026-05-11", "2026-05-12"),
            ],
        )

    def test_dst_week_uses_the_daily_series_utc_day_boundaries(self):
        paris = ZoneInfo("Europe/Paris")
        with django_timezone.override(paris):
            BoxLocation.objects.create(
                box=self.box,
                thermal_zone=self.zone,
                starts_at=datetime(2026, 3, 23, 0, 30, tzinfo=paris),
                ends_at=datetime(2026, 3, 30, 0, 30, tzinfo=paris),
            )
            points = self.get().json()["results"]
        self.assertEqual(
            [
                (point["iso_week"], point["interval_start"], point["interval_end"])
                for point in points
            ],
            [(12, "2026-03-22", "2026-03-22"), (13, "2026-03-23", "2026-03-29")],
        )

    def test_no_occupancy_or_history_only_days_never_create_a_fill(self):
        self.assertEqual(self.get().json()["results"], [])
        self.reading(date(2026, 2, 4), "15.0")
        self.daily(self.zone, date(2026, 2, 4), computed_from_probes=True)
        self.assertEqual(self.get().json()["results"], [])

    def test_other_institutions_data_is_never_used(self):
        self.location(self.foreign_zone, "2026-01-01T12:00:00", unknown=True)
        self.reading(date(2026, 2, 4), "15.0")
        self.assertEqual(self.get().json()["results"], [])
        # A box of another institution is not found, not merely empty.
        self.assertEqual(self.get(box=self.other_box).status_code, 404)
        self.assertEqual(self.get(org=self.other).status_code, 403)
        self.client.logout()
        self.assertIn(self.get().status_code, (401, 403))

    def test_foreign_stay_bounds_local_fill_without_contributing_a_setpoint(self):
        self.location(self.zero_zone, "2026-01-01T12:00:00", unknown=True)
        self.location(self.foreign_zone, "2026-01-14T12:00:00", "2026-02-01T12:00:00")
        self.location(self.warm_zone, "2026-02-01T12:00:00", "2026-02-03T12:00:00")
        for day in (13, 20):
            BiologicalMeasurement.objects.create(
                box=self.box, measured_on=date(2026, 1, day), polyp_count=0
            )

        self.get()
        with self.assertNumQueries(14 + int(rule_applies(self.organization.pk))):
            points = self.get().json()["results"]
        local = [point for point in points if point["zone_id"] == self.zero_zone.pk]
        returned = [point for point in points if point["zone_id"] == self.warm_zone.pk]
        self.assertEqual(
            {point["zone_id"] for point in points},
            {self.zero_zone.pk, self.warm_zone.pk},
        )
        self.assertEqual(local[0]["temperature_c"], "0.0")
        self.assertEqual(local[0]["interval_start"], "2026-01-01")
        self.assertEqual(local[-1]["interval_end"], "2026-01-13")
        self.assertEqual(returned[0]["interval_start"], "2026-02-01")
        self.assertEqual(returned[-1]["interval_end"], "2026-02-03")

    def test_overlapping_local_stay_stops_at_open_foreign_stay(self):
        departure = "2026-01-14T12:00:00"
        self.location(self.zero_zone, "2026-01-01T12:00:00", "2026-02-01T12:00:00")
        self.location(self.foreign_zone, departure)
        self.reading(date(2026, 1, 15), "25")

        points = self.get().json()["results"]
        self.assertEqual({point["zone_id"] for point in points}, {self.zero_zone.pk})
        self.assertTrue(all(point["temperature_c"] == "0.0" for point in points))
        self.assertEqual(points[0]["interval_start"], "2026-01-01")
        self.assertEqual(points[-1]["display_ends_at"], departure + "+00:00")

    def test_foreign_weekly_reading_does_not_displace_local_setpoints(self):
        departure = "2026-01-14T12:00:00"
        self.location(self.zone, "2026-01-01T12:00:00", departure)
        self.location(self.foreign_zone, departure)
        self.reading(date(2026, 1, 15), "25")
        points = self.get().json()["results"]
        self.assertTrue(points)
        self.assert_contiguous(points)
        self.assertEqual(points[0]["interval_start"], "2026-01-01")
        self.assertEqual(points[-1]["interval_end"], "2026-01-14")
        self.assertEqual(points[-1]["display_ends_at"], departure + "+00:00")
        self.assertEqual({point["zone_id"] for point in points}, {self.zone.pk})

    def test_query_count_stays_bounded_when_history_grows(self):
        # Pin the institution rule: database ids differ between SQLite and PostgreSQL.
        rule = patch(
            "apps.cultures.historical_location_transitions.RULE_ORGANIZATION_ID",
            self.organization.pk,
        )
        rule.start()
        self.addCleanup(rule.stop)
        self.location(self.zone, "2026-01-01T12:00:00", unknown=True)
        self.location(self.warm_zone, "2026-04-01T12:00:00")
        for index in range(3):
            self.reading(date(2026, 1, 5) + timedelta(weeks=index), "15.0")
        # A first request establishes the session outside the measurement.
        self.get()
        # The reconstructed-move reader adds a fixed number of queries.
        with self.assertNumQueries(21):
            self.assertTrue(self.get().json()["results"])
        for index in range(3, 12):
            self.reading(date(2026, 1, 5) + timedelta(weeks=index), "15.0")
            self.daily(
                self.warm_zone,
                date(2026, 6, 1) + timedelta(days=index - 3),
                computed_from_probes=index % 2 == 0,
            )
        self.location(self.zero_zone, "2026-09-01T12:00:00", unknown=True)
        with self.assertNumQueries(21):
            self.assertTrue(self.get().json()["results"])
