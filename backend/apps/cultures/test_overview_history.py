"""Overview history uses calendar cutoffs and authorized full-history metadata."""

from datetime import date, datetime, timedelta, timezone
import json
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.db import connection
from django.test import TestCase, override_settings
from django.test.utils import CaptureQueriesContext
from django.urls import reverse
from django.utils import timezone as django_timezone

from apps.accounts.models import OrganizationMembership
from apps.measurements.models import (
    BiologicalMeasurement,
    DailyTemperature,
    HistoricalTemperatureEvidence,
    HistoricalTemperatureReading,
)
from apps.organizations.calendar import institution_zone
from apps.organizations.models import Organization
from apps.taxonomy.models import Species, Strain

from .historical_location_transitions import project_historical_transitions
from .management.commands.benchmark_overview import _measure_progressive
from .services import deactivate_box, reactivate_box
from .models import Box, BoxLocation, BoxMovement, HistoricalBoxMovement, ThermalZone
from .serializers import BoxLocationSerializer


@override_settings(SECURE_SSL_REDIRECT=False)
class OverviewHistoryTests(TestCase):
    @classmethod
    def setUpTestData(cls):
        cls.organization = Organization.objects.create(name="Overview laboratory")
        cls.foreign_organization = Organization.objects.create(
            name="Other overview laboratory"
        )
        cls.user = get_user_model().objects.create_user(
            username="overview_history_viewer",
            email="overview_history_viewer@example.org",
        )
        for organization in (cls.organization, cls.foreign_organization):
            OrganizationMembership.objects.create(
                user=cls.user,
                organization=organization,
                role=OrganizationMembership.Role.VIEWER,
                is_active=True,
            )
        species = Species.objects.create(
            scientific_name="Aurelia overview", genus_species_code="AOV"
        )
        cls.strain = Strain.objects.create(
            species=species, organization=cls.organization, code="AOV-1"
        )
        foreign_strain = Strain.objects.create(
            species=species, organization=cls.foreign_organization, code="AOV-2"
        )
        cls.zone = ThermalZone.objects.create(
            organization=cls.organization,
            name="Overview zone",
            zone_type=ThermalZone.ZoneType.CABINET,
        )
        cls.box = Box.objects.create(
            organization=cls.organization,
            strain=cls.strain,
            global_code="AOV-1.001",
            box_number="001",
            thermal_zone=cls.zone,
        )
        cls.empty_box = Box.objects.create(
            organization=cls.organization,
            strain=cls.strain,
            global_code="AOV-1.002",
            box_number="002",
        )
        cls.foreign_box = Box.objects.create(
            organization=cls.foreign_organization,
            strain=foreign_strain,
            global_code="AOV-2.001",
            box_number="001",
        )

    def setUp(self):
        self.client.force_login(self.user)

    def get_overview(self, today=date(2026, 10, 3), params=None):
        with patch(
            "apps.cultures.api_views.timezone.localdate", return_value=today
        ) as localdate:
            response = self.client.get(
                reverse("api_overview_active_boxes"),
                data=params or {},
                HTTP_X_ORGANIZATION_ID=str(self.organization.pk),
            )
        self.assertEqual(response.status_code, 200)
        localdate.assert_called_once_with(None, institution_zone(self.organization))
        return response.json()

    def test_default_three_calendar_months_includes_exact_boundary_and_both_counts(
        self,
    ):
        BiologicalMeasurement.objects.create(
            box=self.box, measured_on=date(2026, 7, 3), polyp_count=0, ephyrae_count=0
        )
        BiologicalMeasurement.objects.create(
            box=self.box, measured_on=date(2026, 7, 10), polyp_count=12, ephyrae_count=7
        )
        BiologicalMeasurement.objects.create(
            box=self.empty_box,
            measured_on=date(2026, 7, 2),
            polyp_count=99,
            ephyrae_count=88,
        )
        for measured_on in (date(2026, 7, 2), date(2026, 7, 3)):
            DailyTemperature.objects.create(
                thermal_zone=self.zone, date=measured_on, average_temperature_c=15
            )

        payload = self.get_overview()
        self.assertEqual(payload["months"], 3)
        self.assertEqual(payload["history_start_date"], "2026-07-03")
        self.assertEqual(payload["history_end_date"], "2026-10-03")
        boxes = {box["id"]: box for box in payload["results"]}
        self.assertEqual(
            boxes[self.box.pk]["measurements"],
            [
                {
                    "date": "2026-07-03",
                    "polyp_count": 0,
                    "polyp_count_estimated": None,
                    "ephyrae_count": 0,
                    "ephyrae_count_estimated": None,
                    "salinity_psu": None,
                    "period_temperature": None,
                },
                {
                    "date": "2026-07-10",
                    "polyp_count": 12,
                    "polyp_count_estimated": None,
                    "ephyrae_count": 7,
                    "ephyrae_count_estimated": None,
                    "salinity_psu": None,
                    "period_temperature": None,
                },
            ],
        )
        self.assertEqual(boxes[self.empty_box.pk]["measurements"], [])
        self.assertEqual(
            boxes[self.box.pk]["temperatures"],
            [{"date": "2026-07-03", "average_temperature_c": 15.0}],
        )
        explicit_payload = self.get_overview(params={"months": 3})
        self.assertEqual(explicit_payload, payload)

    def test_shared_temperature_wire_format_matches_legacy_and_masks_foreign_zone(
        self,
    ):
        history_start = date(2026, 9, 3)
        history_end = date(2026, 10, 3)
        middle = date(2026, 9, 16)
        visible_zones = [
            self.zone,
            ThermalZone.objects.create(
                organization=self.organization,
                name="Second visible overview zone",
            ),
            ThermalZone.objects.create(
                organization=self.organization,
                name="Third visible overview zone",
            ),
        ]
        foreign_zone = ThermalZone.objects.create(
            pk=987654,
            organization=self.foreign_organization,
            name="FOREIGN-OVERVIEW-ZONE-SECRET",
            target_temperature_c="37.2",
        )
        boxes = [self.box]
        for number, zone in enumerate(visible_zones[1:], start=3):
            boxes.append(
                Box.objects.create(
                    organization=self.organization,
                    strain=self.strain,
                    global_code=f"AOV-1.{number:03d}",
                    box_number=f"{number:03d}",
                    thermal_zone=zone,
                )
            )
        boxes.append(
            Box.objects.create(
                organization=self.organization,
                strain=self.strain,
                global_code="AOV-1.005",
                box_number="005",
                thermal_zone=self.zone,
            )
        )

        BoxLocation.objects.create(
            box=self.box,
            thermal_zone=self.zone,
            starts_at=datetime(2026, 8, 1, tzinfo=timezone.utc),
            ends_at=datetime(2026, 9, 10, tzinfo=timezone.utc),
        )
        BoxLocation.objects.create(
            box=self.box,
            thermal_zone=foreign_zone,
            starts_at=datetime(2026, 9, 10, tzinfo=timezone.utc),
            ends_at=datetime(2026, 9, 20, tzinfo=timezone.utc),
        )
        BoxLocation.objects.create(
            box=self.box,
            thermal_zone=self.zone,
            starts_at=datetime(2026, 9, 20, tzinfo=timezone.utc),
        )

        sample_dates = (
            history_start - timedelta(days=1),
            history_start,
            middle,
            history_end,
            history_end + timedelta(days=1),
        )
        for zone_index, zone in enumerate(visible_zones):
            if zone_index:
                BoxLocation.objects.create(
                    box=boxes[zone_index],
                    thermal_zone=zone,
                    starts_at=datetime(2026, 8, 1, tzinfo=timezone.utc),
                )
            for day_index, sample_date in enumerate(sample_dates):
                DailyTemperature.objects.create(
                    thermal_zone=zone,
                    date=sample_date,
                    average_temperature_c=(
                        0 if day_index == 1 else 12 + zone_index + day_index
                    ),
                )
        DailyTemperature.objects.create(
            thermal_zone=foreign_zone,
            date=middle,
            average_temperature_c="38.29",
        )

        params = {"months": 1}
        legacy = self.get_overview(params=params)
        shared = self.get_overview(params={**params, "temperature_format": "shared"})
        self.assertEqual(shared["history_start_date"], history_start.isoformat())
        self.assertEqual(shared["history_end_date"], history_end.isoformat())
        self.assertNotIn("temperatures", shared["results"][0])
        self.assertEqual(
            set(shared["temperatures_by_zone"]),
            {str(zone.pk) for zone in visible_zones},
        )

        legacy_boxes = {box["id"]: box for box in legacy["results"]}
        shared_series = shared["temperatures_by_zone"]
        expected_dates = [
            history_start.isoformat(),
            middle.isoformat(),
            history_end.isoformat(),
        ]
        for box in shared["results"]:
            zone_id = box["thermal_zone"]["id"] if box["thermal_zone"] else None
            decoded_temperatures = shared_series.get(str(zone_id), [])
            self.assertEqual(
                decoded_temperatures, legacy_boxes[box["id"]]["temperatures"]
            )
            if zone_id is not None:
                self.assertEqual(
                    [point["date"] for point in decoded_temperatures], expected_dates
                )
                self.assertEqual(decoded_temperatures[0]["average_temperature_c"], 0.0)

        self.assertNotIn(str(foreign_zone.pk), str(shared))
        for private_value in (foreign_zone.name, "37.2", "38.29"):
            self.assertNotIn(private_value, str(shared))

    def test_progressive_chart_batches_reassemble_the_single_chart_projection(self):
        history_start = date(2026, 7, 3)
        history_end = date(2026, 10, 3)
        middle = date(2026, 8, 14)
        foreign_zone = ThermalZone.objects.create(
            organization=self.foreign_organization,
            name="Hidden progressive zone",
            target_temperature_c="37.2",
        )
        second_zone = ThermalZone.objects.create(
            organization=self.organization,
            name="Second progressive zone",
        )
        self.empty_box.thermal_zone = second_zone
        self.empty_box.save(update_fields=("thermal_zone",))
        BoxLocation.objects.create(
            box=self.box,
            thermal_zone=self.zone,
            starts_at=datetime(2026, 6, 1, tzinfo=timezone.utc),
            ends_at=datetime(2026, 8, 15, tzinfo=timezone.utc),
        )
        BoxLocation.objects.create(
            box=self.box,
            thermal_zone=foreign_zone,
            starts_at=datetime(2026, 8, 15, tzinfo=timezone.utc),
            ends_at=datetime(2026, 9, 15, tzinfo=timezone.utc),
        )
        BoxLocation.objects.create(
            box=self.box,
            thermal_zone=self.zone,
            starts_at=datetime(2026, 9, 15, tzinfo=timezone.utc),
        )
        for measured_on, count in (
            (date(2022, 1, 3), 0),
            (history_start, 0),
            (date(2026, 8, 10), 4),
            (history_end, 9),
        ):
            BiologicalMeasurement.objects.create(
                box=self.box,
                measured_on=measured_on,
                polyp_count=count,
                ephyrae_count=0,
                salinity_psu=0,
            )
        for sample_date, value in (
            (history_start - timedelta(days=1), 11),
            (history_start, 0),
            (middle, 14),
            (history_end, 15),
            (history_end + timedelta(days=1), 16),
        ):
            DailyTemperature.objects.create(
                thermal_zone=self.zone,
                date=sample_date,
                average_temperature_c=value,
                min_temperature_c=value - 1 if sample_date >= middle else None,
                max_temperature_c=value + 1 if sample_date >= middle else None,
                computed_from_probes=sample_date >= middle,
            )
        DailyTemperature.objects.create(
            thermal_zone=foreign_zone,
            date=middle,
            average_temperature_c="38.29",
        )

        params = {"months": 3, "history": "full"}
        single = self.get_overview(
            params={
                **params,
                "temperature_format": "shared_chart",
                "projection": "charts",
            }
        )
        page = self.get_overview(
            params={**params, "planning_only": 1, "projection": "page"}
        )
        params["reference_date"] = page["history_end_date"]
        first = self.get_overview(
            params={
                **params,
                "temperature_format": "shared",
                "projection": "charts",
                "chart_batch": 1,
                "box_ids": str(self.box.pk),
            }
        )
        second = self.get_overview(
            params={
                **params,
                "temperature_format": "shared",
                "projection": "charts",
                "chart_batch": 1,
                "box_ids": str(self.empty_box.pk),
                "known_zone_ids": str(self.zone.pk),
            }
        )
        repeated_zone = self.get_overview(
            params={
                **params,
                "temperature_format": "shared",
                "projection": "charts",
                "chart_batch": 1,
                "box_ids": str(self.box.pk),
                "known_zone_ids": str(self.zone.pk),
            }
        )

        self.assertEqual(page["history_start_date"], history_start.isoformat())
        page_by_id = {box["id"]: box for box in page["results"]}
        chart_by_id = {
            box["id"]: box for batch in (first, second) for box in batch["results"]
        }
        self.assertEqual(set(chart_by_id), set(page_by_id))
        first_series = first["temperatures_by_zone"][str(self.zone.pk)]
        self.assertEqual(
            first_series, single["temperatures_by_zone"][str(self.zone.pk)]
        )
        self.assertEqual(second["temperatures_by_zone"], {str(second_zone.pk): []})
        self.assertEqual(single["temperatures_by_zone"][str(second_zone.pk)], [])
        by_day = {point["date"]: point for point in first_series}
        self.assertEqual(by_day[history_start.isoformat()]["average_temperature_c"], 0)
        self.assertFalse(by_day[history_start.isoformat()]["probe_started"])
        middle_point = by_day[middle.isoformat()]
        self.assertTrue(middle_point["probe_started"])
        self.assertTrue(middle_point["computed_from_probes"])
        self.assertEqual(middle_point["min_temperature_c"], 13.0)
        self.assertEqual(middle_point["max_temperature_c"], 15.0)
        self.assertIsNone(by_day[history_start.isoformat()]["min_temperature_c"])
        self.assertEqual(repeated_zone["temperatures_by_zone"], {})
        merged_temperatures = {
            **first["temperatures_by_zone"],
            **second["temperatures_by_zone"],
        }
        self.assertEqual(
            merged_temperatures[str(self.zone.pk)],
            single["temperatures_by_zone"][str(self.zone.pk)],
        )
        self.assertEqual(merged_temperatures[str(second_zone.pk)], [])
        single_by_id = {box["id"]: box for box in single["results"]}
        for box_id, planning_box in page_by_id.items():
            expected = {
                **planning_box,
                **chart_by_id[box_id],
            }
            expected.pop("latest_biological_measurement_on")
            actual = single_by_id[box_id]
            self.assertEqual(expected, actual)
        self.assertNotIn(foreign_zone.name, str(single))
        self.assertNotIn("38.29", str(single))
        self.assertNotIn(str(foreign_zone.pk), single["temperatures_by_zone"])
        self.assertNotIn(foreign_zone.name, str(first))
        self.assertNotIn("38.29", str(first))
        self.assertNotIn(str(foreign_zone.pk), first["temperatures_by_zone"])
        self.assertNotIn(foreign_zone.name, str(second))
        self.assertNotIn("38.29", str(second))
        self.assertNotIn(str(foreign_zone.pk), second["temperatures_by_zone"])
        self.assertEqual(first["results"][0]["measurements"][0]["polyp_count"], 0)

    def test_batch_temperature_inputs_match_box_endpoints_across_local_stays(self):
        today = date(2026, 10, 3)
        start = date(2026, 1, 1)
        box = Box.objects.create(
            organization=self.organization,
            strain=self.strain,
            global_code="AOV-TST-1.010",
            box_number="010",
            thermal_zone=self.zone,
        )
        old_zone = ThermalZone.objects.create(
            organization=self.organization, name="Old zone", target_temperature_c=0
        )
        BoxLocation.objects.create(
            box=box,
            thermal_zone=old_zone,
            starts_at=datetime(2026, 1, 1, tzinfo=timezone.utc),
            ends_at=datetime(2026, 8, 1, tzinfo=timezone.utc),
        )
        BoxLocation.objects.create(
            box=box,
            thermal_zone=self.zone,
            starts_at=datetime(2026, 8, 1, tzinfo=timezone.utc),
        )
        for day in (start, date(2026, 1, 22)):
            self.historical_week(box, day, "0")
        for zone, day, value, probe in (
            (old_zone, date(2026, 1, 16), 0, False),
            (old_zone, date(2026, 2, 1), 14, True),
            (old_zone, date(2026, 2, 3), 15, True),
            (self.zone, today, 17, True),
        ):
            DailyTemperature.objects.create(
                thermal_zone=zone,
                date=day,
                average_temperature_c=value,
                computed_from_probes=probe,
            )
        batch = self.get_overview(
            today=today,
            params={
                "history": "full",
                "projection": "charts",
                "temperature_format": "shared",
                "chart_batch": 1,
                "reference_date": today.isoformat(),
                "box_ids": box.pk,
            },
        )
        chart = batch["results"][0]

        def box_points(route, **params):
            with patch.object(django_timezone, "localdate", return_value=today):
                response = self.client.get(
                    reverse(route, args=[box.pk]),
                    params,
                    HTTP_X_ORGANIZATION_ID=str(self.organization.pk),
                )
            self.assertEqual(response.status_code, 200)
            return response.json()["results"]

        bounds = {"start": start.isoformat(), "end": today.isoformat()}
        daily = {}
        for period in chart["temperature_periods"]:
            zone_id = period["zone_id"]
            for point in batch["temperatures_by_zone"][str(zone_id)]:
                if period["start"] <= point["date"] <= period["end"]:
                    daily[point["date"], zone_id] = {
                        **point,
                        "zone_id": zone_id,
                        "zone_name": period["zone_name"],
                    }
        self.assertEqual(
            [daily[key] for key in sorted(daily)],
            box_points("api_box_temperatures", **bounds),
        )
        self.assertEqual(
            chart["historical_temperatures"],
            box_points("api_box_historical_temperatures", **bounds),
        )
        self.assertEqual(
            chart["temperature_setpoints"], box_points("api_box_temperature_setpoints")
        )
        self.assertEqual(len(chart["historical_temperatures"]), 2)
        self.assertEqual(
            {point["temperature_c"] for point in chart["temperature_setpoints"]},
            {"0.0"},
        )
        self.assertTrue(
            any(
                point["interval_start"] == "2026-01-17"
                for point in chart["temperature_setpoints"]
            )
        )
        self.assertTrue(
            all(
                point["interval_end"] < "2026-02-01"
                for point in chart["temperature_setpoints"]
            )
        )
        self.assertNotIn(("2026-02-02", old_zone.pk), daily)

    def test_chart_batch_keeps_planning_window_after_month_rollover(self):
        planning_day = date(2026, 9, 30)
        batch_day = date(2026, 10, 1)
        for day in (date(2026, 6, 30), planning_day, batch_day):
            DailyTemperature.objects.create(
                thermal_zone=self.zone, date=day, average_temperature_c=0
            )
        page = self.get_overview(
            today=planning_day, params={"planning_only": 1, "projection": "page"}
        )
        batch = self.get_overview(
            today=batch_day,
            params={
                "chart_batch": 1,
                "projection": "charts",
                "temperature_format": "shared",
                "box_ids": str(self.box.pk),
                "reference_date": page["history_end_date"],
            },
        )
        self.assertEqual(batch["history_start_date"], page["history_start_date"])
        self.assertEqual(batch["history_end_date"], page["history_end_date"])
        self.assertEqual(
            [
                point["date"]
                for point in batch["temperatures_by_zone"][str(self.zone.pk)]
            ],
            ["2026-06-30", "2026-09-30"],
        )

    def test_chart_batch_reference_date_uses_today_or_yesterday_in_paris(self):
        url = reverse("api_overview_active_boxes")
        # Still September 30 in UTC, but already October 1 in Paris.
        now = datetime(2026, 9, 30, 22, 30, tzinfo=timezone.utc)
        params = {
            "chart_batch": 1,
            "projection": "charts",
            "temperature_format": "shared",
            "box_ids": str(self.box.pk),
        }
        with (
            django_timezone.override("UTC"),
            patch.object(django_timezone, "now", return_value=now),
        ):
            for raw_date, status in (
                (None, 400),
                ("", 400),
                ("20260930", 400),
                ("2026-09-31", 400),
                ("2026-09-29", 400),
                ("2026-09-30", 200),
                ("2026-10-01", 200),
                ("2026-10-02", 400),
            ):
                with self.subTest(reference_date=raw_date):
                    response = self.client.get(
                        url,
                        data=params
                        if raw_date is None
                        else {**params, "reference_date": raw_date},
                        HTTP_X_ORGANIZATION_ID=str(self.organization.pk),
                    )
                    self.assertEqual(response.status_code, status)
                    if status == 400:
                        self.assertIn("reference_date", response.json())
                    else:
                        self.assertEqual(response.json()["history_end_date"], raw_date)

    def test_progressive_management_benchmark_matches_rich_chart_inputs(self):
        planning_day = date(2026, 9, 30)
        next_day = planning_day + timedelta(days=1)
        DailyTemperature.objects.create(
            thermal_zone=self.zone,
            date=planning_day,
            average_temperature_c=0,
            min_temperature_c=-1,
            max_temperature_c=1,
            computed_from_probes=True,
        )
        with patch(
            "apps.cultures.api_views.timezone.localdate",
            side_effect=(planning_day, planning_day, next_day, next_day),
        ):
            result = json.loads(
                _measure_progressive(connection, self.user.pk, self.organization.pk, 1)
            )
        self.assertTrue(result["chart_digest_match"])
        self.assertEqual(result["progressive_request_count"], 3)

    def test_chart_batch_filters_untrusted_ids_and_rejects_oversized_batches(self):
        params = {
            "reference_date": django_timezone.localdate(
                timezone=django_timezone.get_default_timezone()
            ).isoformat(),
            "months": 3,
            "history": "full",
            "temperature_format": "shared",
            "projection": "charts",
            "chart_batch": 1,
            "box_ids": str(self.foreign_box.pk),
        }
        response = self.client.get(
            reverse("api_overview_active_boxes"),
            data=params,
            HTTP_X_ORGANIZATION_ID=str(self.organization.pk),
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["results"], [])
        self.assertNotIn("AOV-2.001", response.content.decode())

        max_batch_ids = ",".join(str(value) for value in range(1, 49))
        max_batch = self.client.get(
            reverse("api_overview_active_boxes"),
            data={**params, "box_ids": max_batch_ids},
            HTTP_X_ORGANIZATION_ID=str(self.organization.pk),
        )
        self.assertEqual(max_batch.status_code, 200)
        self.assertNotIn(
            self.foreign_box.pk, {box["id"] for box in max_batch.json()["results"]}
        )

        invalid_ids = (
            f"{max_batch_ids},49",
            f"{self.box.pk},0{self.box.pk}",
            str(2**63),
        )
        for box_ids in invalid_ids:
            with self.subTest(box_ids=box_ids):
                response = self.client.get(
                    reverse("api_overview_active_boxes"),
                    data={**params, "box_ids": box_ids},
                    HTTP_X_ORGANIZATION_ID=str(self.organization.pk),
                )
                self.assertEqual(response.status_code, 400)

    def test_chart_projection_preserves_the_shared_chart_payload(self):
        BiologicalMeasurement.objects.create(
            box=self.box,
            measured_on=date(2022, 1, 3),
            polyp_count=0,
            ephyrae_count=0,
            salinity_psu=0,
            user=self.user,
        )
        BiologicalMeasurement.objects.create(
            box=self.box,
            measured_on=date(2026, 9, 28),
            polyp_count=1,
        )
        for history in ("full", "windowed"):
            with self.subTest(history=history):
                params = {"history": history, "temperature_format": "shared"}
                with CaptureQueriesContext(connection) as legacy_queries:
                    expected = self.get_overview(params=params)
                with CaptureQueriesContext(connection) as chart_queries:
                    chart = self.get_overview(params={**params, "projection": "charts"})
                for box in expected["results"]:
                    del box["current_polyp_state"]
                    del box["tracked_in_app"]
                self.assertEqual(chart, expected)
                self.assertLessEqual(len(chart_queries), len(legacy_queries) - 3)

    def test_complete_scoped_location_succession_matches_detail_in_initial_window(self):
        previous_zone = ThermalZone.objects.create(
            organization=self.organization,
            name="Previous overview zone",
            zone_type=ThermalZone.ZoneType.CABINET,
        )
        foreign_zone = ThermalZone.objects.create(
            organization=self.foreign_organization,
            name="Foreign overview zone",
            zone_type=ThermalZone.ZoneType.CABINET,
        )
        for measured_on, polyps, ephyrae in (
            (date(2026, 1, 1), 99, 88),
            (date(2026, 7, 3), 0, 0),
            (date(2026, 8, 10), 12, 7),
        ):
            BiologicalMeasurement.objects.create(
                box=self.box,
                measured_on=measured_on,
                polyp_count=polyps,
                ephyrae_count=ephyrae,
            )
        # Initialize the active-organization session before comparing query counts.
        self.get_overview()

        current_start = datetime(2026, 8, 3, 14, 25, tzinfo=timezone.utc)
        cases = (
            ((datetime(2026, 6, 1, 9, 15, tzinfo=timezone.utc), None, True),),
            (
                (datetime(2026, 1, 1, 9, 15, tzinfo=timezone.utc), None, True),
                (
                    datetime(2026, 5, 1, 11, 20, tzinfo=timezone.utc),
                    datetime(2026, 6, 1, 16, 30, tzinfo=timezone.utc),
                    False,
                ),
            ),
        )
        baseline_query_count = None
        for predecessors in cases:
            with self.subTest(chained=len(predecessors) > 1):
                periods = [
                    (previous_zone, starts_at, ends_at, unknown)
                    for starts_at, ends_at, unknown in predecessors
                ] + [(self.zone, current_start, None, False)]
                locations = [
                    BoxLocation.objects.create(
                        box=self.box,
                        thermal_zone=zone,
                        starts_at=starts_at,
                        ends_at=ends_at,
                        end_date_unknown=unknown,
                        notes="Historical location context",
                    )
                    for zone, starts_at, ends_at, unknown in reversed(periods)
                ][::-1]
                foreign_location = BoxLocation.objects.create(
                    box=self.box,
                    thermal_zone=foreign_zone,
                    starts_at=datetime(2026, 7, 15, 10, 5, tzinfo=timezone.utc),
                )
                with CaptureQueriesContext(connection) as overview_queries:
                    payload = self.get_overview()
                # The budget stays flat as recorded locations are added.
                if baseline_query_count is None:
                    baseline_query_count = len(overview_queries)
                self.assertEqual(len(overview_queries), baseline_query_count)
                self.assertEqual(payload["history_start_date"], "2026-07-03")
                self.assertEqual(payload["history_end_date"], "2026-10-03")
                box = next(
                    box for box in payload["results"] if box["id"] == self.box.pk
                )
                expected_locations = [
                    {
                        **period,
                        "thermal_zone": {
                            key: period["thermal_zone"][key] for key in ("id", "name")
                        },
                    }
                    for period in BoxLocationSerializer(locations, many=True).data
                ]
                self.assertEqual(box["locations"], expected_locations)
                self.assertNotIn(
                    foreign_location.pk, [period["id"] for period in box["locations"]]
                )
                self.assertEqual(
                    box["measurements"],
                    [
                        {
                            "date": "2026-07-03",
                            "polyp_count": 0,
                            "polyp_count_estimated": None,
                            "ephyrae_count": 0,
                            "ephyrae_count_estimated": None,
                            "salinity_psu": None,
                            "period_temperature": None,
                        },
                        {
                            "date": "2026-08-10",
                            "polyp_count": 12,
                            "polyp_count_estimated": None,
                            "ephyrae_count": 7,
                            "ephyrae_count_estimated": None,
                            "salinity_psu": None,
                            "period_temperature": None,
                        },
                    ],
                )
                response = self.client.get(
                    reverse("api_box_detail", args=[self.box.pk]),
                    HTTP_X_ORGANIZATION_ID=str(self.organization.pk),
                )
                self.assertEqual(response.status_code, 200)
                detail_locations = [
                    {
                        **period,
                        "thermal_zone": {
                            key: period["thermal_zone"][key] for key in ("id", "name")
                        },
                    }
                    for period in reversed(response.json()["locations"])
                ]
                self.assertEqual(box["locations"], detail_locations)
                BoxLocation.objects.filter(box=self.box).delete()

    @override_settings(TIME_ZONE="Europe/Paris")
    def test_overnight_location_dates_match_detail_in_paris(self):
        self.assert_overnight_location_dates_match_detail(
            "2026-07-03T01:30:00+02:00", "2026-08-03T01:45:00+02:00"
        )

    @override_settings(TIME_ZONE="Asia/Tokyo")
    def test_overnight_location_dates_match_detail_in_tokyo(self):
        self.assert_overnight_location_dates_match_detail(
            "2026-07-03T08:30:00+09:00", "2026-08-03T08:45:00+09:00"
        )

    def assert_overnight_location_dates_match_detail(
        self, expected_start, expected_end
    ):
        previous_zone = ThermalZone.objects.create(
            organization=self.organization,
            name="Overnight previous zone",
            zone_type=ThermalZone.ZoneType.CABINET,
        )
        transition = datetime(2026, 8, 2, 23, 45, tzinfo=timezone.utc)
        previous = BoxLocation.objects.create(
            box=self.box,
            thermal_zone=previous_zone,
            starts_at=datetime(2026, 7, 2, 23, 30, tzinfo=timezone.utc),
            ends_at=transition,
        )
        current = BoxLocation.objects.create(
            box=self.box, thermal_zone=self.zone, starts_at=transition
        )
        payload = self.get_overview()
        self.assertEqual(payload["months"], 3)
        self.assertEqual(payload["history_start_date"], "2026-07-03")
        self.assertEqual(payload["history_end_date"], "2026-10-03")
        overview = next(box for box in payload["results"] if box["id"] == self.box.pk)
        response = self.client.get(
            reverse("api_box_detail", args=[self.box.pk]),
            HTTP_X_ORGANIZATION_ID=str(self.organization.pk),
        )
        self.assertEqual(response.status_code, 200)
        detail = {period["id"]: period for period in response.json()["locations"]}
        self.assertEqual(detail[previous.pk]["starts_at"], expected_start)
        self.assertEqual(detail[previous.pk]["ends_at"], expected_end)
        self.assertEqual(detail[current.pk]["starts_at"], expected_end)
        self.assertEqual(
            overview["locations"],
            [
                {
                    **detail[location.pk],
                    "thermal_zone": {
                        key: detail[location.pk]["thermal_zone"][key]
                        for key in ("id", "name")
                    },
                }
                for location in (previous, current)
            ],
        )
        self.assertEqual(overview["locations"][0]["starts_at"][:10], "2026-07-03")
        self.assertEqual(overview["locations"][0]["ends_at"][:10], "2026-08-03")
        self.assertEqual(overview["locations"][1]["starts_at"][:10], "2026-08-03")
        self.assertIsNone(overview["locations"][1]["ends_at"])

    def test_calendar_cutoff_clamps_month_end_and_crosses_year_boundary(self):
        cases = (
            (date(2026, 5, 31), date(2026, 2, 28)),
            (date(2024, 5, 31), date(2024, 2, 29)),
            (date(2026, 1, 31), date(2025, 10, 31)),
        )
        for today, cutoff in cases:
            with self.subTest(today=today):
                at_boundary = BiologicalMeasurement.objects.create(
                    box=self.box, measured_on=cutoff, polyp_count=0, ephyrae_count=5
                )
                before_boundary = BiologicalMeasurement.objects.create(
                    box=self.empty_box,
                    measured_on=cutoff - timedelta(days=1),
                    polyp_count=6,
                )
                payload = self.get_overview(today=today)
                self.assertEqual(payload["history_start_date"], cutoff.isoformat())
                self.assertEqual(payload["history_end_date"], today.isoformat())
                boxes = {box["id"]: box for box in payload["results"]}
                self.assertEqual(
                    boxes[self.box.pk]["measurements"][0]["date"], cutoff.isoformat()
                )
                self.assertEqual(
                    boxes[self.box.pk]["measurements"][0]["polyp_count"], 0
                )
                self.assertEqual(
                    boxes[self.box.pk]["measurements"][0]["ephyrae_count"], 5
                )
                self.assertEqual(boxes[self.empty_box.pk]["measurements"], [])
                at_boundary.delete()
                before_boundary.delete()

    def test_earliest_metadata_includes_old_imported_zero_measurement(self):
        BiologicalMeasurement.objects.create(
            box=self.box, measured_on=date(2025, 1, 1), polyp_count=0, ephyrae_count=0
        )
        BiologicalMeasurement.objects.create(
            box=self.box,
            measured_on=date(2026, 7, 3),
            polyp_count=2,
            ephyrae_count=3,
            user=self.user,
        )
        payload = self.get_overview()
        boxes = {box["id"]: box for box in payload["results"]}
        self.assertEqual(
            boxes[self.box.pk]["earliest_biological_measurement_on"], "2025-01-01"
        )
        self.assertEqual(
            [point["date"] for point in boxes[self.box.pk]["measurements"]],
            ["2026-07-03"],
        )
        self.assertTrue(boxes[self.box.pk]["tracked_in_app"])
        self.assertIsNone(
            boxes[self.empty_box.pk]["earliest_biological_measurement_on"]
        )
        self.assertEqual(boxes[self.empty_box.pk]["measurements"], [])

    def test_old_only_box_keeps_earliest_metadata_without_loading_old_history(self):
        BiologicalMeasurement.objects.create(
            box=self.box, measured_on=date(2025, 1, 1), polyp_count=0, ephyrae_count=0
        )
        boxes = {box["id"]: box for box in self.get_overview()["results"]}
        self.assertEqual(
            boxes[self.box.pk]["earliest_biological_measurement_on"], "2025-01-01"
        )
        self.assertEqual(boxes[self.box.pk]["measurements"], [])
        self.assertFalse(boxes[self.box.pk]["tracked_in_app"])

    def test_full_history_returns_multi_year_measurements_with_zeros_in_order(self):
        for measured_on, polyps, ephyrae in (
            (date(2026, 7, 3), 4, 1),
            (date(2023, 2, 1), 0, 0),
            (date(2024, 5, 6), 9, 0),
        ):
            BiologicalMeasurement.objects.create(
                box=self.box,
                measured_on=measured_on,
                polyp_count=polyps,
                ephyrae_count=ephyrae,
            )
        BiologicalMeasurement.objects.create(
            box=self.empty_box, measured_on=date(2022, 1, 3), polyp_count=1
        )
        DailyTemperature.objects.create(
            thermal_zone=self.zone, date=date(2023, 2, 1), average_temperature_c=15
        )

        payload = self.get_overview(params={"history": "full"})
        self.assertTrue(payload["complete_history"])
        self.assertEqual(payload["months"], 3)
        boxes = {box["id"]: box for box in payload["results"]}
        self.assertEqual(
            [
                (p["date"], p["polyp_count"], p["ephyrae_count"])
                for p in boxes[self.box.pk]["measurements"]
            ],
            [("2023-02-01", 0, 0), ("2024-05-06", 9, 0), ("2026-07-03", 4, 1)],
        )
        self.assertEqual(
            boxes[self.box.pk]["earliest_biological_measurement_on"], "2023-02-01"
        )
        self.assertEqual(
            boxes[self.empty_box.pk]["measurements"][0]["date"], "2022-01-03"
        )
        self.assertEqual(boxes[self.box.pk]["temperatures"], [])

    def test_recorded_movements_are_windowed_and_mask_foreign_endpoints_in_every_view(
        self,
    ):
        destination = ThermalZone.objects.create(
            organization=self.organization,
            name="Movement destination",
            zone_type=ThermalZone.ZoneType.CABINET,
        )
        foreign_zone = ThermalZone.objects.create(
            organization=self.foreign_organization,
            name="Foreign movement zone",
            zone_type=ThermalZone.ZoneType.CABINET,
            target_temperature_c="37.2",
        )
        Box.objects.filter(pk=self.box.pk).update(thermal_zone=foreign_zone)
        start = datetime(2026, 7, 2, 22, tzinfo=timezone.utc)
        end = datetime(2026, 10, 3, 22, tzinfo=timezone.utc)
        tick = timedelta(microseconds=1)
        origin = BoxLocation.objects.create(
            box=self.box,
            thermal_zone=self.zone,
            starts_at=start - timedelta(weeks=1),
            ends_at=start,
        )
        arrival = BoxLocation.objects.create(
            box=self.box, thermal_zone=destination, starts_at=start
        )
        first = BoxMovement.objects.create(
            box=self.box,
            moved_at=start,
            from_thermal_zone=self.zone,
            to_thermal_zone=destination,
            kind=BoxMovement.Kind.ORDINARY,
            origin_location=origin,
            destination_location=arrival,
            user=self.user,
            notes="Recorded transfer",
            revision=2,
        )
        same_day = BoxMovement.objects.create(
            box=self.box,
            moved_at=start + timedelta(hours=12),
            to_thermal_zone=destination,
            kind=BoxMovement.Kind.REACTIVATION,
        )
        last = BoxMovement.objects.create(
            box=self.box, moved_at=end - tick, to_thermal_zone=destination
        )
        for moved_at in (start - tick, end):
            BoxMovement.objects.create(
                box=self.box, moved_at=moved_at, to_thermal_zone=destination
            )
        away_at = start + timedelta(days=14)
        back_at = start + timedelta(days=28)
        foreign_stay = BoxLocation.objects.create(
            box=self.box, thermal_zone=foreign_zone, starts_at=away_at, ends_at=back_at
        )
        DailyTemperature.objects.create(
            thermal_zone=foreign_zone,
            date=away_at.date(),
            average_temperature_c="38.29",
        )
        departure = BoxMovement.objects.create(
            box=self.box,
            moved_at=away_at,
            from_thermal_zone=destination,
            to_thermal_zone=foreign_zone,
            destination_location=foreign_stay,
            kind=BoxMovement.Kind.ORDINARY,
        )
        returning = BoxMovement.objects.create(
            box=self.box,
            moved_at=back_at,
            from_thermal_zone=foreign_zone,
            to_thermal_zone=destination,
            origin_location=foreign_stay,
            kind=BoxMovement.Kind.ORDINARY,
        )
        BoxMovement.objects.create(
            box=self.foreign_box, moved_at=start, to_thermal_zone=foreign_zone
        )

        # A separate box has period evidence and a stored reconstruction, but no recorded event.
        boundary = datetime(2026, 7, 12, 22, tzinfo=timezone.utc)
        historical_origin = BoxLocation.objects.create(
            box=self.empty_box,
            thermal_zone=self.zone,
            starts_at=boundary - timedelta(weeks=1),
            ends_at=boundary,
        )
        historical_destination = BoxLocation.objects.create(
            box=self.empty_box, thermal_zone=destination, starts_at=boundary
        )
        HistoricalBoxMovement.objects.create(
            box=self.empty_box,
            iso_year=2026,
            iso_week=28,
            from_thermal_zone=self.zone,
            to_thermal_zone=destination,
            origin_location=historical_origin,
            destination_location=historical_destination,
            candidate_key="synthetic-overview-candidate",
            plan_fingerprint="synthetic-overview-plan",
        )
        headers = {"HTTP_X_ORGANIZATION_ID": str(self.organization.pk)}
        detail_url = reverse("api_box_detail", args=[self.box.pk])
        self.client.get(detail_url, **headers)  # Initialize preferences.
        with self.assertNumQueries(28):
            detail = self.client.get(detail_url, **headers)
        history = self.client.get(
            reverse("api_box_history", args=[self.box.pk]), **headers
        )
        preview = self.client.get(
            reverse("api_export_box_trend", args=[self.box.pk]),
            {"date_from": "2026-07-03", "date_to": "2026-10-03"},
            **headers,
        )
        for response in (detail, history, preview):
            self.assertEqual(response.status_code, 200)
        detail_movements = {row["id"]: row for row in detail.json()["movements"]}
        preview_movements = {row["id"]: row for row in preview.json()["movements"]}
        history_movements = {
            row["recorded_movement_id"]: row
            for row in history.json()["events"]
            if row["provenance"] == "box_movement"
        }
        for params, expected in (
            ({}, [last, returning, departure, same_day, first]),
            ({"history": "full"}, [last, returning, departure, same_day, first]),
            ({"months": 1, "history": "full"}, [last]),
        ):
            with self.subTest(params=params):
                overview = self.get_overview(params=params)
                boxes = {box["id"]: box for box in overview["results"]}
                self.assertEqual(set(boxes), {self.box.pk, self.empty_box.pk})
                self.assertEqual(boxes[self.empty_box.pk]["movements"], [])
                self.assertEqual(
                    boxes[self.box.pk]["movements"],
                    [detail_movements[movement.pk] for movement in expected],
                )
                self.assertIsNone(boxes[self.box.pk]["thermal_zone"])
                self.assertEqual(boxes[self.box.pk]["temperatures"], [])
                self.assertNotIn(foreign_zone.name, str(overview))
        for response in (detail, history, preview):
            for private_value in (foreign_zone.name, "37.2", "38.29"):
                self.assertNotContains(response, private_value)
        self.assertIsNone(detail.json()["thermal_zone"])
        for surface in (detail.json(), preview.json()):
            self.assertNotIn(
                foreign_stay.pk, {row["id"] for row in surface["locations"]}
            )
        for moves, date_field in (
            (detail_movements, "moved_at"),
            (preview_movements, "moved_at"),
            (history_movements, "occurred_at"),
        ):
            for movement, source, target in (
                (first, self.zone, destination),
                (departure, destination, None),
                (returning, None, destination),
            ):
                with self.subTest(surface=date_field, movement=movement.pk):
                    row = moves[movement.pk]
                    self.assertEqual(
                        datetime.fromisoformat(row[date_field]), movement.moved_at
                    )
                    for field, local_zone in (
                        ("from_thermal_zone", source),
                        ("to_thermal_zone", target),
                    ):
                        if local_zone is None:
                            self.assertIsNone(row[field])
                        else:
                            self.assertEqual(row[field]["id"], local_zone.pk)
                            self.assertEqual(row[field]["name"], local_zone.name)

    def test_full_history_extends_movements_to_each_box_first_canonical_day(self):
        first_measurement = BiologicalMeasurement.objects.create(
            box=self.box, measured_on=date(2026, 1, 15), polyp_count=0
        )
        BiologicalMeasurement.objects.create(
            box=self.box,
            measured_on=date(2026, 1, 14),
            duplicate_of=first_measurement,
        )
        # January 15 midnight in Paris is still January 14 in UTC.
        first_day = datetime(2026, 1, 14, 23, tzinfo=timezone.utc)
        recent_day = datetime(2026, 8, 1, tzinfo=timezone.utc)

        def record(box, moved_at):
            return BoxMovement.objects.create(
                box=box, moved_at=moved_at, to_thermal_zone=self.zone
            ).pk

        record(self.box, first_day - timedelta(microseconds=1))
        at_first_measurement = record(self.box, first_day)
        after_first_measurement = record(self.box, first_day + timedelta(weeks=1))
        recent = record(self.box, recent_day)
        record(self.empty_box, first_day + timedelta(weeks=1))
        recent_without_measurements = record(self.empty_box, recent_day)

        for params, expected in (
            ({}, [recent]),
            (
                {"history": "full"},
                [recent, after_first_measurement, at_first_measurement],
            ),
        ):
            with self.subTest(params=params):
                overview = self.get_overview(params=params)
                boxes = {box["id"]: box for box in overview["results"]}
                self.assertEqual(overview["history_start_date"], "2026-07-03")
                self.assertEqual(
                    [row["id"] for row in boxes[self.box.pk]["movements"]], expected
                )
                self.assertEqual(
                    [row["id"] for row in boxes[self.empty_box.pk]["movements"]],
                    [recent_without_measurements],
                )

    def test_query_budget_is_constant_as_boxes_and_history_grow(self):
        # Pin the institution rule: ids differ between SQLite and PostgreSQL.
        # The historical transition projection adds one read per institution;
        # the deactivation marker lookup adds one read, whatever the box count.
        rule = patch(
            "apps.cultures.historical_location_transitions.RULE_ORGANIZATION_ID",
            self.organization.pk,
        )
        rule.start()
        self.addCleanup(rule.stop)
        BiologicalMeasurement.objects.create(
            box=self.box, measured_on=date(2024, 1, 1), polyp_count=1
        )
        # A recorded location keeps the small page in the same shape as the
        # grown one: the daily period read only runs when a zone is recorded.
        BoxLocation.objects.create(
            box=self.box,
            thermal_zone=self.zone,
            starts_at=datetime(2023, 6, 1, tzinfo=timezone.utc),
        )
        movement_day = datetime(2026, 8, 1, tzinfo=timezone.utc)
        BoxMovement.objects.create(
            box=self.box,
            to_thermal_zone=self.zone,
            user=self.user,
            moved_at=movement_day,
        )
        BoxMovement.objects.create(
            box=self.box,
            to_thermal_zone=self.zone,
            user=self.user,
            moved_at=datetime(2024, 1, 1, tzinfo=timezone.utc),
        )
        params = {"history": "full"}
        self.get_overview(
            params=params
        )  # Initialize user preferences outside the budget.
        with self.assertNumQueries(20):
            small = self.get_overview(params=params)
        self.assertEqual(len(small["results"]), 2)
        self.assertEqual(sum(len(box["movements"]) for box in small["results"]), 2)
        # No records fall inside either recent window; period reads are skipped.
        with self.assertNumQueries(18):
            small_windowed = self.get_overview()
        self.assertEqual(
            sum(len(box["movements"]) for box in small_windowed["results"]), 1
        )

        start = datetime(2023, 6, 1, tzinfo=timezone.utc)
        for number in range(3, 9):
            box = Box.objects.create(
                organization=self.organization,
                strain=self.strain,
                global_code=f"AOV-1.{number:03d}",
                box_number=f"{number:03d}",
                thermal_zone=self.zone,
            )
            BoxLocation.objects.create(box=box, thermal_zone=self.zone, starts_at=start)
            for hours in (0, 12):
                BoxMovement.objects.create(
                    box=box,
                    to_thermal_zone=self.zone,
                    user=self.user,
                    moved_at=movement_day + timedelta(hours=hours),
                )
            BoxMovement.objects.create(
                box=box, to_thermal_zone=self.zone, user=self.user, moved_at=start
            )
            for week in range(12):
                BiologicalMeasurement.objects.create(
                    box=box,
                    measured_on=start.date() + timedelta(weeks=week),
                    polyp_count=week,
                )

        with self.assertNumQueries(20):
            large = self.get_overview(params=params)
        self.assertEqual(len(large["results"]), 8)
        self.assertEqual(sum(len(box["movements"]) for box in large["results"]), 20)
        with self.assertNumQueries(18):
            large_windowed = self.get_overview()
        self.assertEqual(
            sum(len(box["movements"]) for box in large_windowed["results"]), 13
        )
        for box in large["results"][2:]:
            self.assertEqual(len(box["measurements"]), 12)
            self.assertEqual(len(box["locations"]), 1)
            self.assertEqual(box["current_polyp_state"]["polyp_count"], 11)

    def test_history_metadata_and_state_use_canonical_evidence_in_both_modes(self):
        first = BiologicalMeasurement.objects.create(
            box=self.box, measured_on=date(2023, 2, 1), polyp_count=8
        )
        BiologicalMeasurement.objects.create(
            box=self.box,
            measured_on=date(2023, 1, 30),
            polyp_count=99,
            user=self.user,
            duplicate_of=first,
        )
        latest = BiologicalMeasurement.objects.create(
            box=self.box,
            measured_on=date(2026, 7, 3),
            polyp_count=0,
            ephyrae_count=0,
            salinity_psu="0.00",
        )
        BiologicalMeasurement.objects.create(
            box=self.empty_box,
            measured_on=date(2023, 3, 1),
            polyp_count=7,
            user=self.user,
        )
        self.box.refresh_from_db()
        windowed = self.get_overview()
        full = self.get_overview(params={"history": "full"})
        for payload in (windowed, full):
            self.assertEqual(
                [box["id"] for box in payload["results"]],
                [self.box.pk, self.empty_box.pk],
            )
            first_box, second_box = payload["results"]
            self.assertEqual(
                first_box["earliest_biological_measurement_on"], "2023-02-01"
            )
            self.assertFalse(first_box["tracked_in_app"])
            self.assertEqual(
                first_box["current_polyp_state"],
                {
                    "polyp_count": 0,
                    "source": {
                        "kind": "measurement",
                        "id": latest.pk,
                        "timestamp": latest.created_at.isoformat(),
                        "measured_on": "2026-07-03",
                    },
                    "revision": f"box:{self.box.pk}:{self.box.polyp_state_revision}",
                },
            )
            self.assertTrue(second_box["tracked_in_app"])
            self.assertEqual(
                second_box["earliest_biological_measurement_on"], "2023-03-01"
            )

        zero = {
            "date": "2026-07-03",
            "polyp_count": 0,
            "polyp_count_estimated": None,
            "ephyrae_count": 0,
            "ephyrae_count_estimated": None,
            "salinity_psu": "0.00",
            "period_temperature": None,
        }
        self.assertEqual(windowed["results"][0]["measurements"], [zero])
        self.assertEqual(windowed["results"][1]["measurements"], [])
        self.assertEqual(
            full["results"][0]["measurements"],
            [
                {
                    "date": "2023-02-01",
                    "polyp_count": 8,
                    "polyp_count_estimated": None,
                    "ephyrae_count": 0,
                    "ephyrae_count_estimated": None,
                    "salinity_psu": None,
                    "period_temperature": None,
                },
                zero,
            ],
        )
        self.assertEqual(len(full["results"][1]["measurements"]), 1)

    def test_full_history_handles_empty_and_old_only_boxes(self):
        BiologicalMeasurement.objects.create(
            box=self.box, measured_on=date(2020, 1, 6), polyp_count=0, ephyrae_count=0
        )
        boxes = {
            box["id"]: box
            for box in self.get_overview(params={"history": "full"})["results"]
        }
        self.assertEqual(len(boxes[self.box.pk]["measurements"]), 1)
        self.assertEqual(boxes[self.box.pk]["measurements"][0]["polyp_count"], 0)
        self.assertEqual(boxes[self.empty_box.pk]["measurements"], [])

    def test_default_request_is_not_complete_history(self):
        self.assertFalse(self.get_overview()["complete_history"])

    def test_full_history_never_includes_foreign_organization(self):
        BiologicalMeasurement.objects.create(
            box=self.foreign_box, measured_on=date(2000, 1, 3), polyp_count=88
        )
        payload = self.get_overview(params={"history": "full"})
        self.assertEqual(
            {box["id"] for box in payload["results"]}, {self.box.pk, self.empty_box.pk}
        )
        self.assertTrue(all(box["measurements"] == [] for box in payload["results"]))

    def test_foreign_organization_history_is_absent_even_with_membership(self):
        BiologicalMeasurement.objects.create(
            box=self.foreign_box, measured_on=date(2000, 1, 1), polyp_count=88
        )
        BiologicalMeasurement.objects.create(
            box=self.foreign_box, measured_on=date(2026, 7, 3), ephyrae_count=99
        )
        payload = self.get_overview()
        self.assertEqual(
            {box["id"] for box in payload["results"]}, {self.box.pk, self.empty_box.pk}
        )
        self.assertTrue(
            all(
                box["earliest_biological_measurement_on"] is None
                for box in payload["results"]
            )
        )
        self.assertTrue(all(box["measurements"] == [] for box in payload["results"]))
        self.assertNotIn(self.foreign_box.global_code, str(payload))
        response = self.client.get(
            reverse("api_box_detail", args=[self.foreign_box.pk]),
            HTTP_X_ORGANIZATION_ID=str(self.organization.pk),
        )
        self.assertEqual(response.status_code, 404)

    def test_months_clamp_and_invalid_fallback_are_preserved(self):
        cases = (
            ("0", 1, "2026-09-03"),
            ("-5", 1, "2026-09-03"),
            ("13", 12, "2025-10-03"),
            ("invalid", 3, "2026-07-03"),
            ("", 3, "2026-07-03"),
        )
        for raw_months, months, cutoff in cases:
            with self.subTest(months=raw_months):
                payload = self.get_overview(params={"months": raw_months})
                self.assertEqual(payload["months"], months)
                self.assertEqual(payload["history_start_date"], cutoff)
                self.assertEqual(payload["history_end_date"], "2026-10-03")

    def test_existing_authorized_detail_returns_full_history_on_demand(self):
        BiologicalMeasurement.objects.create(
            box=self.box, measured_on=date(2025, 1, 1), polyp_count=0, ephyrae_count=0
        )
        BiologicalMeasurement.objects.create(
            box=self.box, measured_on=date(2026, 7, 3), polyp_count=2, ephyrae_count=3
        )
        response = self.client.get(
            reverse("api_box_detail", args=[self.box.pk]),
            HTTP_X_ORGANIZATION_ID=str(self.organization.pk),
        )
        self.assertEqual(response.status_code, 200)
        measurements = {
            point["measured_on"]: point
            for point in response.json()["biological_measurements"]
        }
        self.assertEqual(set(measurements), {"2025-01-01", "2026-07-03"})
        self.assertEqual(measurements["2025-01-01"]["polyp_count"], 0)
        self.assertEqual(measurements["2025-01-01"]["ephyrae_count"], 0)

    def historical_week(self, box, day, temperature):
        measurement = BiologicalMeasurement.objects.create(
            box=box, measured_on=day, polyp_count=1, ephyrae_count=0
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
            source_file="synthetic.xlsx",
            source_sha256="c" * 64,
            sheet="S",
            temperature_cell="C3",
            temperature_merged_range="C3:C4",
            source_value=temperature,
            source_box=box.global_code,
            polyp_cell="F3",
            polyp_value="1",
            ephyrae_cell="F4",
            ephyrae_value="0",
            week_cell="F1",
            week_value=str(iso.week),
            source_iso_year=iso.year,
            source_iso_week=iso.week,
        ).save()

    def test_overview_returns_the_same_historical_transitions_as_box_history(self):
        # December 7, 2026: the Overview draws the box page's movement markers.
        for name, setpoint in (("Cool", "15.0"), ("Warm", "20.0")):
            ThermalZone.objects.create(
                organization=self.organization,
                name=name,
                target_temperature_c=setpoint,
            )
        box = Box.objects.create(
            organization=self.organization,
            strain=self.strain,
            global_code="AOV-TST-1.010",
            box_number="010",
        )
        self.historical_week(box, date(2026, 1, 7), "15.0")
        self.historical_week(box, date(2026, 2, 18), "20.0")
        with patch(
            "apps.cultures.historical_location_transitions.RULE_ORGANIZATION_ID",
            self.organization.pk,
        ):
            payload = self.get_overview()
            expected = project_historical_transitions(
                organization_id=self.organization.pk, box_ids=[box.pk]
            )
        rows = {row["id"]: row for row in payload["results"]}
        self.assertTrue(expected)
        self.assertEqual(
            [t["id"] for t in rows[box.pk]["historical_transitions"]],
            [t["id"] for t in expected],
        )
        self.assertEqual(rows[self.empty_box.pk]["historical_transitions"], [])

    def test_overview_has_no_historical_transitions_outside_the_rule(self):
        box = Box.objects.create(
            organization=self.organization,
            strain=self.strain,
            global_code="AOV-TST-1.010",
            box_number="010",
        )
        self.historical_week(box, date(2026, 1, 7), "15.0")
        self.historical_week(box, date(2026, 2, 18), "20.0")
        with patch(
            "apps.cultures.historical_location_transitions.RULE_ORGANIZATION_ID",
            self.foreign_organization.pk,
        ):
            payload = self.get_overview()
        for row in payload["results"]:
            self.assertEqual(row["historical_transitions"], [])

    def test_overview_returns_the_box_page_deactivation_events(self):
        # December 7, 2026: same markers as the box page, deactivation included.
        BoxLocation.objects.create(
            box=self.box,
            thermal_zone=self.zone,
            starts_at=datetime(2026, 5, 1, tzinfo=timezone.utc),
        )
        warm = ThermalZone.objects.create(
            organization=self.organization,
            name="Overview reactivation zone",
            zone_type=ThermalZone.ZoneType.CABINET,
        )
        with patch("django.utils.timezone.now") as now:
            now.return_value = datetime(2026, 8, 3, 9, tzinfo=timezone.utc)
            deactivate_box(box=self.box, user=self.user, reason="Synthetic stop")
            now.return_value = datetime(2026, 9, 1, 9, tzinfo=timezone.utc)
            self.box.refresh_from_db()
            reactivate_box(box=self.box, thermal_zone=warm, user=self.user)
        rows = {row["id"]: row for row in self.get_overview()["results"]}
        history = self.client.get(
            reverse("api_box_history", args=[self.box.pk]),
            HTTP_X_ORGANIZATION_ID=str(self.organization.pk),
        ).json()
        expected = [
            event
            for event in history["events"]
            if event["kind"] == "deactivation"
            and event["provenance"] == "lifecycle_audit"
        ]
        self.assertEqual(len(expected), 1)
        self.assertEqual(rows[self.box.pk]["lifecycle_events"], expected)
        self.assertEqual(expected[0]["occurred_at"], "2026-08-03T09:00:00+00:00")
        self.assertEqual(rows[self.empty_box.pk]["lifecycle_events"], [])
