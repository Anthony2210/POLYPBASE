"""Server-side record period temperatures: contract, scoping, query bounds.

The period rules are the November 30, 2026 product decision: from the day
after the previous record to the record day, inclusive; the first record from
the box creation date, else the seven days before; the mean of the daily means
with the minimum of the minima and maximum of the maxima; weekly values only
without daily data. Zero is a real value; a period without data is null.
"""

import json
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.db import connection
from django.test import TestCase, override_settings
from django.test.utils import CaptureQueriesContext
from django.urls import reverse

from apps.accounts.models import OrganizationMembership
from apps.measurements.models import (
    BiologicalMeasurement,
    DailyTemperature,
    HistoricalTemperatureEvidence,
    HistoricalTemperatureReading,
)
from apps.organizations.models import Organization
from apps.taxonomy.models import Species, Strain

from .models import Box, BoxLocation, ThermalZone
from .record_period_temperature import (
    annotate_record_period_temperatures,
    page_record_period_payloads,
)


@override_settings(SECURE_SSL_REDIRECT=False)
class RecordPeriodTemperatureTests(TestCase):
    @classmethod
    def setUpTestData(cls):
        cls.organization = Organization.objects.create(name="Period laboratory")
        cls.other = Organization.objects.create(name="Other period laboratory")
        cls.viewer = get_user_model().objects.create_user(
            username="period-viewer", email="period-viewer@example.org"
        )
        cls.lab_user = get_user_model().objects.create_user(
            username="period-lab", email="period-lab@example.org"
        )
        for organization in (cls.organization, cls.other):
            OrganizationMembership.objects.create(
                user=cls.viewer,
                organization=organization,
                role=OrganizationMembership.Role.VIEWER,
            )
        OrganizationMembership.objects.create(
            user=cls.lab_user,
            organization=cls.organization,
            role=OrganizationMembership.Role.ADMIN,
        )
        species = Species.objects.create(
            scientific_name="Period Aurelia", genus_species_code="PDT"
        )
        cls.strain = Strain.objects.create(
            species=species, organization=cls.organization, code="PDT-A"
        )
        cls.other_strain = Strain.objects.create(
            species=species, organization=cls.other, code="PDT-B"
        )
        cls.zone = ThermalZone.objects.create(
            organization=cls.organization, name="Period north"
        )
        cls.next_zone = ThermalZone.objects.create(
            organization=cls.organization, name="Period south"
        )
        cls.other_zone = ThermalZone.objects.create(
            organization=cls.other, name="Period foreign"
        )
        cls.box = Box.objects.create(
            organization=cls.organization,
            strain=cls.strain,
            global_code="PDT-ABC-1.001",
            box_number="001",
            entered_on=date(2024, 1, 1),
        )
        cls.other_box = Box.objects.create(
            organization=cls.other,
            strain=cls.other_strain,
            global_code="PDT-ABC-2.001",
            box_number="001",
        )
        cls.today = date(2026, 11, 30)

    def setUp(self):
        self.client.force_login(self.viewer)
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

    def reading(self, zone, day, average, minimum=None, maximum=None):
        return DailyTemperature.objects.create(
            thermal_zone=zone,
            date=day,
            average_temperature_c=average,
            min_temperature_c=minimum,
            max_temperature_c=maximum,
        )

    def record(self, measured_on, box=None, polyp_count=10, **overrides):
        return BiologicalMeasurement.objects.create(
            box=box or self.box,
            measured_on=measured_on,
            polyp_count=polyp_count,
            ephyrae_count=overrides.pop("ephyrae_count", 0),
            **overrides,
        )

    def set_created_on(self, box, created_on):
        # auto_now_add ignores direct assignment; the update keeps test control.
        Box.objects.filter(pk=box.pk).update(created_on=created_on)

    def get_detail(self, box=None):
        box = box or self.box
        response = self.client.get(
            reverse("api_box_detail", args=[box.pk]),
            HTTP_X_ORGANIZATION_ID=str(box.organization_id),
        )
        self.assertEqual(response.status_code, 200)
        return response.json()

    def detail_periods(self, box=None):
        return {
            measurement["measured_on"]: measurement["period_temperature"]
            for measurement in self.get_detail(box)["biological_measurements"]
        }

    def history_periods(self, box=None):
        box = box or self.box
        response = self.client.get(
            reverse("api_box_measurements", args=[box.pk]),
            HTTP_X_ORGANIZATION_ID=str(box.organization_id),
        )
        self.assertEqual(response.status_code, 200)
        return {
            measurement["measured_on"]: measurement["period_temperature"]
            for measurement in response.json()["results"]
        }

    def overview_periods(self, box=None):
        target = box or self.box
        with patch(
            "apps.cultures.api_views.timezone.localdate", return_value=self.today
        ):
            response = self.client.get(
                reverse("api_overview_active_boxes"),
                {"months": 3},
                HTTP_X_ORGANIZATION_ID=str(target.organization_id),
            )
        self.assertEqual(response.status_code, 200)
        for entry in response.json()["results"]:
            if entry["id"] == target.pk:
                return {
                    point["date"]: point["period_temperature"]
                    for point in entry["measurements"]
                }
        self.fail("box missing from the overview page")

    def test_normal_period_mean_and_bounds_use_daily_series(self):
        self.set_created_on(self.box, date(2023, 12, 1))
        self.location(self.zone, "2024-01-01T00:00:00", "2024-01-31T00:00:00")
        self.record(date(2024, 1, 5))
        self.record(date(2024, 1, 15))
        for day in range(2, 16):
            self.reading(
                self.zone,
                date(2024, 1, day),
                Decimal(f"{14 + day / 100:.2f}"),
                Decimal(f"{13 + day / 100:.2f}"),
                Decimal(f"{15 + day / 100:.2f}"),
            )
        periods = self.detail_periods()
        self.assertEqual(
            periods["2024-01-05"],
            {
                "mean_c": str(
                    sum(
                        (Decimal(f"{14 + day / 100:.2f}") for day in (2, 3, 4, 5)),
                        Decimal(0),
                    )
                    / 4
                ),
                "min_c": "13.02",
                "max_c": "15.05",
                "start": "2023-12-01",
                "end": "2024-01-05",
            },
        )
        second = periods["2024-01-15"]
        self.assertEqual(second["start"], "2024-01-06")
        self.assertEqual(second["end"], "2024-01-15")
        self.assertEqual(
            Decimal(second["mean_c"]),
            sum((Decimal(f"{14 + day / 100:.2f}") for day in range(6, 16)), Decimal(0))
            / 10,
        )
        self.assertEqual(second["min_c"], "13.06")
        self.assertEqual(second["max_c"], "15.15")

    def test_first_record_falls_back_to_seven_days_before_the_record(self):
        # created_on stays at the test run date: later than the records.
        self.location(self.zone, "2024-01-01T00:00:00", "2024-01-31T00:00:00")
        self.record(date(2024, 1, 15))
        for day in range(8, 16):
            self.reading(self.zone, date(2024, 1, day), Decimal("15.00"))
        self.assertEqual(self.detail_periods()["2024-01-15"]["start"], "2024-01-08")

    def test_move_inside_period_counts_each_zone_day_once(self):
        self.location(self.zone, "2024-01-01T00:00:00", "2024-01-10T12:00:00")
        self.location(self.next_zone, "2024-01-10T12:00:00", "2024-01-31T00:00:00")
        self.record(date(2024, 1, 5))
        self.record(date(2024, 1, 20))
        for day in range(6, 11):
            self.reading(
                self.zone,
                date(2024, 1, day),
                Decimal("10.00"),
                Decimal("9.00"),
                Decimal("11.00"),
            )
        for day in range(10, 21):
            self.reading(
                self.next_zone,
                date(2024, 1, day),
                Decimal("20.00"),
                Decimal("19.00"),
                Decimal("21.00"),
            )
        period = self.detail_periods()["2024-01-20"]
        # Both zones cover January 10; each recorded zone's row is one sample.
        expected = (Decimal("10.00") * 5 + Decimal("20.00") * 11) / 16
        self.assertEqual(Decimal(period["mean_c"]), expected)
        self.assertEqual(period["min_c"], "9.00")
        self.assertEqual(period["max_c"], "21.00")
        self.assertEqual(period["start"], "2024-01-06")

    def test_overlapping_same_zone_occupancy_counts_the_zone_day_once(self):
        self.set_created_on(self.box, date(2026, 1, 1))
        self.record(date(2026, 11, 1))
        self.record(date(2026, 11, 20))
        self.location(self.zone, "2026-11-01T00:00:00", "2026-11-30T00:00:00")
        self.location(self.zone, "2026-11-10T00:00:00", "2026-11-18T00:00:00")
        self.reading(
            self.zone,
            date(2026, 11, 18),
            Decimal("10.00"),
            Decimal("9.00"),
            Decimal("11.00"),
        )
        self.reading(
            self.zone,
            date(2026, 11, 19),
            Decimal("20.00"),
            Decimal("19.00"),
            Decimal("21.00"),
        )
        expected = {
            "mean_c": "15.00",
            "min_c": "9.00",
            "max_c": "21.00",
            "start": "2026-11-02",
            "end": "2026-11-20",
        }
        # The detail and history series keep one sample per covered zone-day.
        self.assertEqual(self.detail_periods()["2026-11-20"], expected)
        self.assertEqual(self.history_periods()["2026-11-20"], expected)
        # The Overview page attribution counts the same zone-day once too:
        # a second occupancy period in the same zone never re-counts it.
        self.assertEqual(self.overview_periods()["2026-11-20"], expected)

    def test_same_day_in_two_zones_keeps_one_sample_per_zone(self):
        self.set_created_on(self.box, date(2026, 1, 1))
        self.record(date(2026, 11, 10))
        self.record(date(2026, 11, 20))
        self.location(self.zone, "2026-11-01T00:00:00", "2026-11-18T12:00:00")
        self.location(self.next_zone, "2026-11-18T12:00:00", "2026-11-30T00:00:00")
        for day in range(11, 19):
            self.reading(
                self.zone,
                date(2026, 11, day),
                Decimal("10.00"),
                Decimal("9.00"),
                Decimal("11.00"),
            )
        for day in range(18, 21):
            self.reading(
                self.next_zone,
                date(2026, 11, day),
                Decimal("20.00"),
                Decimal("19.00"),
                Decimal("21.00"),
            )
        # November 18 is covered by both zones; each zone keeps its sample,
        # on the Overview page exactly like the detail series.
        expected = {
            "mean_c": str((Decimal("10.00") * 8 + Decimal("20.00") * 3) / 11),
            "min_c": "9.00",
            "max_c": "21.00",
            "start": "2026-11-11",
            "end": "2026-11-20",
        }
        self.assertEqual(self.detail_periods()["2026-11-20"], expected)
        self.assertEqual(self.overview_periods()["2026-11-20"], expected)

    def weekly_reading(self, measurement, temperature):
        iso = measurement.measured_on.isocalendar()
        weekly = HistoricalTemperatureReading.objects.create(
            biological_measurement=measurement,
            iso_year=iso.year,
            iso_week=iso.week,
            temperature_c=temperature,
        )
        # The PostgreSQL guards require source evidence for every reading.
        HistoricalTemperatureEvidence.objects.create(
            reading=weekly,
            source_file="synthetic.xlsx",
            source_sha256="a" * 64,
            sheet="S",
            temperature_cell="C3",
            temperature_merged_range="C3:C4",
            source_value=temperature,
            source_box=measurement.box.global_code,
            polyp_cell="F3",
            polyp_value=str(measurement.polyp_count),
            ephyrae_cell="F4",
            ephyrae_value=str(measurement.ephyrae_count),
            week_cell="F1",
            week_value=str(iso.week),
            source_iso_year=iso.year,
            source_iso_week=iso.week,
        )

    def test_weekly_only_period_keeps_exact_reading_text(self):
        self.set_created_on(self.box, date(2026, 2, 20))
        self.location(self.zone, "2026-02-20T00:00:00", "2026-04-01T00:00:00")
        self.record(date(2026, 3, 2))
        self.weekly_reading(self.record(date(2026, 3, 16)), "16.30")
        periods = self.detail_periods()
        self.assertIsNone(periods["2026-03-02"])
        self.assertEqual(
            periods["2026-03-16"],
            {
                "mean_c": "16.30",
                "min_c": "16.30",
                "max_c": "16.30",
                "start": "2026-03-03",
                "end": "2026-03-16",
            },
        )
        # A single daily value in the period replaces the weekly estimate.
        self.reading(self.zone, date(2026, 3, 10), Decimal("15.00"))
        period = self.detail_periods()["2026-03-16"]
        self.assertEqual(period["mean_c"], "15.00")
        self.assertIsNone(period["min_c"])
        self.assertIsNone(period["max_c"])

    def test_foreign_weekly_readings_are_excluded_from_both_period_paths(self):
        self.set_created_on(self.box, date(2026, 9, 20))
        self.location(self.zone, "2026-09-20T00:00:00", "2026-10-01T12:00:00")
        self.location(self.other_zone, "2026-10-01T12:00:00", "2026-10-15T12:00:00")
        self.location(self.next_zone, "2026-10-15T12:00:00")
        self.reading(self.other_zone, date(2026, 10, 7), Decimal("25.00"))
        self.weekly_reading(self.record(date(2026, 9, 28)), "0")
        self.weekly_reading(self.record(date(2026, 10, 5)), "25")
        self.weekly_reading(self.record(date(2026, 10, 12)), "26")
        self.weekly_reading(self.record(date(2026, 10, 19)), "17")
        box = Box.objects.get(pk=self.box.pk)
        measurements = list(box.biological_measurements.canonical())
        days = [measurement.measured_on for measurement in measurements]
        with self.assertNumQueries(2):
            annotate_record_period_temperatures(box, measurements)
        with self.assertNumQueries(3):
            page = page_record_period_payloads(
                [box],
                {box.pk: days},
                [self.organization.pk, self.other.pk],
                today=self.today,
            )[box.pk]
        single = {
            measurement.measured_on: measurement.period_temperature
            for measurement in measurements
            if measurement.period_temperature is not None
        }
        self.assertEqual(page, single)
        self.assertEqual(
            {day.isoformat(): payload["mean_c"] for day, payload in page.items()},
            {"2026-09-28": "0", "2026-10-05": "0", "2026-10-19": "17"},
        )

    def test_overview_weekly_fallback_masks_merged_foreign_stays_at_fixed_query_cost(
        self,
    ):
        def add_box(number, **kwargs):
            return Box.objects.create(
                organization=self.organization,
                strain=self.strain,
                global_code=f"PDT-ABC-1.{number:03}",
                box_number=f"{number:03}",
                **kwargs,
            )

        def add_local_reading(box):
            self.set_created_on(box, date(2026, 11, 1))
            self.location(self.zone, "2026-11-01T00:00:00", box=box)
            self.weekly_reading(self.record(self.today, box=box, polyp_count=0), "0")

        local = self.box
        Box.objects.filter(pk=local.pk).update(thermal_zone=self.zone)
        masked = add_box(2, thermal_zone=self.zone)
        retired = add_box(3, status=Box.Status.INACTIVE, merged_into=masked)
        self.location(self.other_zone, "2026-11-20T00:00:00", box=retired)
        for box in (local, masked):
            add_local_reading(box)

        def get_overview():
            return self.client.get(
                reverse("api_overview_active_boxes"),
                {"months": 3, "history": "full"},
                HTTP_X_ORGANIZATION_ID=str(self.organization.pk),
            )

        # Establish the selected organization in the session before budgeting reads.
        self.assertEqual(get_overview().status_code, 200)
        for size in (2, 52):
            with self.subTest(boxes=size):
                if size > 2:
                    for number in range(4, size + 2):
                        add_local_reading(add_box(number, thermal_zone=self.zone))
                with self.assertNumQueries(20):
                    response = get_overview()
                self.assertEqual(response.status_code, 200)
                payload = response.json()
                rows = {row["id"]: row for row in payload["results"]}
                self.assertEqual(len(rows), size)
                self.assertNotIn(retired.pk, rows)
                self.assertNotIn(self.other_box.pk, rows)
                self.assertEqual(payload["planning"]["counters"]["done"], size)
                self.assertTrue(rows[masked.pk]["recorded_current_week"])
                self.assertTrue(rows[local.pk]["recorded_current_week"])
                point = rows[local.pk]["measurements"][0]
                self.assertEqual(point["polyp_count"], 0)
                self.assertEqual(point["period_temperature"]["mean_c"], "0")
                self.assertIsNone(
                    rows[masked.pk]["measurements"][0]["period_temperature"]
                )

    def test_period_without_data_is_null_never_zero(self):
        self.record(date(2024, 1, 5))
        self.record(date(2024, 1, 15))
        periods = self.detail_periods()
        self.assertIsNone(periods["2024-01-05"])
        self.assertIsNone(periods["2024-01-15"])

    def test_zero_is_a_real_period_value(self):
        self.location(self.zone, "2024-01-01T00:00:00", "2024-01-31T00:00:00")
        self.record(date(2024, 1, 5))
        self.record(date(2024, 1, 15))
        for day in range(6, 16):
            self.reading(
                self.zone,
                date(2024, 1, day),
                Decimal("0.00"),
                Decimal("0.00"),
                Decimal("0.00"),
            )
        period = self.detail_periods()["2024-01-15"]
        self.assertEqual(period["mean_c"], "0.00")
        self.assertEqual(period["min_c"], "0.00")
        self.assertEqual(period["max_c"], "0.00")

    def test_dst_changeover_keeps_utc_period_days(self):
        # Europe leaves DST on 2026-10-25; period days stay UTC calendar days.
        self.location(self.zone, "2026-10-25T01:30:00", "2026-10-26T12:00:00")
        self.record(date(2026, 10, 24))
        self.record(date(2026, 10, 27))
        for day in (25, 26, 27):
            self.reading(
                self.zone,
                date(2026, 10, day),
                Decimal(f"{day}.00"),
                Decimal(f"{day - 1}.00"),
                Decimal(f"{day + 1}.00"),
            )
        period = self.detail_periods()["2026-10-27"]
        self.assertEqual(period["start"], "2026-10-25")
        self.assertEqual(period["end"], "2026-10-27")
        # Only the covered UTC days 25 and 26 count; the 27th is outside the
        # recorded occupancy.
        self.assertEqual(period["mean_c"], "25.50")
        self.assertEqual(period["min_c"], "24.00")
        self.assertEqual(period["max_c"], "27.00")

    def test_detail_timeline_and_duplicates_share_the_record_contract(self):
        self.location(self.zone, "2024-01-01T00:00:00", "2024-01-31T00:00:00")
        first = self.record(date(2024, 1, 5))
        self.record(date(2024, 1, 15))
        self.record(date(2024, 1, 6), duplicate_of=first, polyp_count=99)
        for day in range(6, 16):
            self.reading(self.zone, date(2024, 1, day), Decimal("15.00"))
        payload = self.get_detail()
        self.assertEqual(len(payload["biological_measurements"]), 2)
        measurements_by_id = {
            measurement["id"]: measurement
            for measurement in payload["biological_measurements"]
        }
        timeline_measurements = [
            entry
            for entry in payload["biological_timeline"]
            if entry["kind"] == "measurement"
        ]
        self.assertEqual(
            {entry["id"] for entry in timeline_measurements},
            set(measurements_by_id),
        )
        self.assertTrue(
            all("measurement" not in entry for entry in timeline_measurements)
        )
        self.assertTrue(
            all(entry["can_edit"] is False for entry in timeline_measurements)
        )
        self.assertTrue(
            all(
                duplicate["period_temperature"] is None
                for duplicate in payload["duplicate_measurements"]
            )
        )

    def test_detail_payload_does_not_duplicate_measurements_in_timeline(self):
        self.record(date(2024, 1, 1))
        with CaptureQueriesContext(connection) as single_record_queries:
            self.client.get(
                reverse("api_box_detail", args=[self.box.pk]),
                HTTP_X_ORGANIZATION_ID=str(self.organization.pk),
            )
        for week in range(1, 30):
            self.record(date(2024, 1, 1) + timedelta(weeks=week))

        with CaptureQueriesContext(connection) as queries:
            response = self.client.get(
                reverse("api_box_detail", args=[self.box.pk]),
                HTTP_X_ORGANIZATION_ID=str(self.organization.pk),
            )
        self.assertEqual(response.status_code, 200)
        payload = response.json()
        by_id = {
            measurement["id"]: measurement
            for measurement in payload["biological_measurements"]
        }
        entries = [
            entry
            for entry in payload["biological_timeline"]
            if entry["kind"] == "measurement"
        ]
        self.assertEqual(len(by_id), 30)
        self.assertEqual({entry["id"] for entry in entries}, set(by_id))
        self.assertTrue(all("measurement" not in entry for entry in entries))

        duplicated_payload = dict(payload)
        duplicated_payload["biological_timeline"] = [
            {**entry, "measurement": by_id[entry["id"]]}
            if entry["kind"] == "measurement"
            else entry
            for entry in payload["biological_timeline"]
        ]
        before_bytes = len(
            json.dumps(duplicated_payload, separators=(",", ":")).encode("utf-8")
        )
        after_bytes = len(response.content)

        self.assertLess(after_bytes, before_bytes)
        self.assertGreater(before_bytes - after_bytes, 0)
        self.assertGreater(len(queries), 0)
        self.assertLessEqual(len(queries), len(single_record_queries))

    def test_records_history_page_resolves_the_chain_across_pages(self):
        self.location(self.zone, "2024-01-01T00:00:00", "2024-03-31T00:00:00")
        for day in range(1, 29):
            self.reading(self.zone, date(2024, 1, day), Decimal("15.00"))
        for day in (5, 12, 19, 26):
            self.record(date(2024, 1, day))
        response = self.client.get(
            reverse("api_box_measurements", args=[self.box.pk]),
            {"limit": 2},
            HTTP_X_ORGANIZATION_ID=str(self.organization.pk),
        )
        self.assertEqual(response.status_code, 200)
        results = response.json()["results"]
        self.assertEqual(len(results), 2)
        # Newest page: the older record of the page still starts after the
        # record that sits on the previous page.
        by_date = {measurement["measured_on"]: measurement for measurement in results}
        self.assertEqual(
            by_date["2024-01-19"]["period_temperature"]["start"], "2024-01-13"
        )
        self.assertEqual(
            by_date["2024-01-26"]["period_temperature"]["start"], "2024-01-20"
        )

    def test_create_and_correction_responses_carry_the_recomputed_period(self):
        self.client.force_login(self.lab_user)
        self.location(self.zone, "2026-01-01T00:00:00", "2026-12-31T00:00:00")
        self.record(date(2026, 1, 5))
        for day in range(1, 20):
            self.reading(self.zone, date(2026, 2, day), Decimal("14.00"))
        created = self.client.post(
            reverse("api_box_measurements", args=[self.box.pk]),
            data=json.dumps(
                {"measured_on": "2026-02-10", "polyp_count": 20, "ephyrae_count": 0}
            ),
            content_type="application/json",
            HTTP_X_ORGANIZATION_ID=str(self.organization.pk),
        )
        self.assertEqual(created.status_code, 201)
        self.assertEqual(
            created.json()["period_temperature"],
            {
                "mean_c": "14.00",
                "min_c": None,
                "max_c": None,
                "start": "2026-01-06",
                "end": "2026-02-10",
            },
        )
        corrected = self.client.patch(
            reverse(
                "api_box_measurement_detail", args=[self.box.pk, created.json()["id"]]
            ),
            data=json.dumps({"measured_on": "2026-02-15"}),
            content_type="application/json",
            HTTP_X_ORGANIZATION_ID=str(self.organization.pk),
        )
        self.assertEqual(corrected.status_code, 200, corrected.content[:200])
        corrected_period = corrected.json()["period_temperature"]
        self.assertEqual(corrected_period["start"], "2026-01-06")
        self.assertEqual(corrected_period["end"], "2026-02-15")

    def test_overview_serves_periods_in_both_history_modes(self):
        self.set_created_on(self.box, date(2025, 1, 1))
        self.location(self.zone, "2025-01-01T00:00:00", "2026-12-31T00:00:00")
        self.record(date(2025, 2, 1))
        self.record(date(2026, 11, 20))
        for day in range(6, 21):
            self.reading(self.zone, date(2026, 11, day), Decimal("16.00"))
        with patch(
            "apps.cultures.api_views.timezone.localdate", return_value=self.today
        ):
            response = self.client.get(
                reverse("api_overview_active_boxes"),
                {"months": 3},
                HTTP_X_ORGANIZATION_ID=str(self.organization.pk),
            )
        self.assertEqual(response.status_code, 200)
        points = {box["id"]: box["measurements"] for box in response.json()["results"]}[
            self.box.pk
        ]
        self.assertEqual(len(points), 1)
        # The window holds only the November record; its period still starts
        # after the February record, which sits outside the window.
        self.assertEqual(points[0]["period_temperature"]["start"], "2025-02-02")
        self.assertEqual(points[0]["period_temperature"]["end"], "2026-11-20")
        self.assertEqual(points[0]["period_temperature"]["mean_c"], "16.00")

    def test_merged_identity_same_zone_overlap_counts_one_sample_per_zone_day(self):
        retired = Box.objects.create(
            organization=self.organization,
            strain=self.strain,
            global_code="PDT-ABC-1.002",
            box_number="002",
            status=Box.Status.INACTIVE,
            merged_into=self.box,
        )
        self.set_created_on(self.box, date(2026, 1, 1))
        self.record(date(2026, 11, 1))
        self.record(date(2026, 11, 20))
        self.location(self.zone, "2026-11-01T00:00:00", "2026-11-30T00:00:00")
        self.location(
            self.zone, "2026-11-10T00:00:00", "2026-11-18T00:00:00", box=retired
        )
        self.reading(
            self.zone,
            date(2026, 11, 18),
            Decimal("10.00"),
            Decimal("9.00"),
            Decimal("11.00"),
        )
        self.reading(
            self.zone,
            date(2026, 11, 19),
            Decimal("20.00"),
            Decimal("19.00"),
            Decimal("21.00"),
        )
        expected = {
            "mean_c": "15.00",
            "min_c": "9.00",
            "max_c": "21.00",
            "start": "2026-11-02",
            "end": "2026-11-20",
        }
        # The merged identity's overlapping period attributes to the same
        # canonical box, so its zone-day still counts once on every surface.
        self.assertEqual(self.detail_periods()["2026-11-20"], expected)
        self.assertEqual(self.overview_periods()["2026-11-20"], expected)

    def test_export_trend_window_resolves_the_chain_before_the_window(self):
        self.set_created_on(self.box, date(2023, 12, 1))
        self.location(self.zone, "2024-01-01T00:00:00", "2024-12-31T00:00:00")
        self.record(date(2024, 1, 5))
        self.record(date(2024, 2, 1))
        self.record(date(2024, 3, 1))
        for day in range(1, 31):
            self.reading(self.zone, date(2024, 1, day), Decimal("15.00"))
        for day in range(1, 32):
            self.reading(self.zone, date(2024, 3, day), Decimal("15.00"))
        response = self.client.get(
            reverse("api_export_box_trend", args=[self.box.pk]),
            {
                "date_from": "2024-02-01",
                "date_to": "2024-12-31",
            },
            HTTP_X_ORGANIZATION_ID=str(self.organization.pk),
        )
        self.assertEqual(response.status_code, 200, response.content[:200])
        measurements = response.json()["biological_measurements"]
        self.assertEqual(len(measurements), 2)
        periods = {m["measured_on"]: m["period_temperature"] for m in measurements}
        # The March record starts after the February record, which the window
        # does not serve.
        self.assertEqual(periods["2024-03-01"]["start"], "2024-02-02")

    def test_other_institution_data_never_leaks_into_periods(self):
        self.set_created_on(self.box, date(2025, 1, 1))
        self.location(self.zone, "2025-06-01T00:00:00", "2025-06-30T00:00:00")
        self.record(date(2025, 6, 15))
        self.reading(self.zone, date(2025, 6, 10), Decimal("15.00"))
        # The foreign laboratory has data for its own box only.
        self.location(
            self.other_zone,
            "2025-06-01T00:00:00",
            "2025-06-30T00:00:00",
            box=self.other_box,
        )
        self.record(date(2025, 6, 15), box=self.other_box)
        self.reading(self.other_zone, date(2025, 6, 10), Decimal("25.00"))
        period = self.detail_periods()["2025-06-15"]
        self.assertEqual(period["mean_c"], "15.00")
        foreign_period = self.detail_periods(box=self.other_box)["2025-06-15"]
        self.assertEqual(foreign_period["mean_c"], "25.00")
        # The active organization decides which box is even reachable.
        response = self.client.get(
            reverse("api_box_detail", args=[self.other_box.pk]),
            HTTP_X_ORGANIZATION_ID=str(self.organization.pk),
        )
        self.assertEqual(response.status_code, 404)

    def test_annotation_uses_two_queries_whatever_the_record_count(self):
        self.location(self.zone, "2024-01-01T00:00:00", "2024-12-31T00:00:00")
        for week in range(30):
            self.record(date(2024, 1, 1) + timedelta(weeks=week))
            self.reading(
                self.zone,
                date(2024, 1, 1) + timedelta(weeks=week),
                Decimal("15.00"),
            )
        box = Box.objects.get(pk=self.box.pk)
        readings = list(box.biological_measurements.canonical())
        with self.assertNumQueries(2):
            annotate_record_period_temperatures(box, readings)
        self.assertEqual(len(readings), 30)
        self.assertTrue(
            all(reading.period_temperature is not None for reading in readings)
        )
        # A single-record annotation stays within the same budget.
        with self.assertNumQueries(2):
            annotate_record_period_temperatures(box, readings[:1])
