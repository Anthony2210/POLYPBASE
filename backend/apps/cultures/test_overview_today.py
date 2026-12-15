from datetime import date, datetime, timedelta, timezone as utc_timezone
from unittest.mock import patch

from django.urls import reverse
from django.utils import timezone

from apps.accounts.models import OrganizationMembership, UserPreference
from apps.measurements.models import BiologicalMeasurement
from apps.taxonomy.models import Strain

from .models import Box, ThermalZone
from .services import set_box_planned_weekday
from .test_overview_weekly_planning import OverviewPlanningTestBase


class OverviewTodayTests(OverviewPlanningTestBase):
    today = date(2025, 12, 31)  # Wednesday
    now = datetime(2025, 12, 30, 23, 30, tzinfo=utc_timezone.utc)  # Wednesday in Paris
    tuesday = datetime(2025, 12, 30, 12, tzinfo=utc_timezone.utc)

    def get_today(self, organization=None):
        with patch.object(timezone, "now", return_value=self.now):
            return self.client.get(
                reverse("api_overview_active_boxes"),
                {"today_only": "1"},
                HTTP_X_ORGANIZATION_ID=str((organization or self.org).pk),
            )

    def assert_today(self, *expected, organization=None):
        response = self.get_today(organization)
        self.assertEqual(response.status_code, 200)
        payload = response.json()
        self.assertEqual(
            set(payload), {"reference_date", "results", "next_planned_day"}
        )
        self.assertEqual(payload["reference_date"], self.today.isoformat())
        self.assertIsNone(payload["next_planned_day"])
        self.assertCountEqual(payload["results"], expected)

    def row(self, box, status, *, zone=None):
        return {
            "id": box.pk,
            "local_code": box.local_code,
            "global_code": box.global_code,
            "thermal_zone": {"id": zone.pk, "name": zone.name} if zone else None,
            "status": status,
        }

    def change_weekday(self, box, weekday):
        with patch.object(timezone, "now", return_value=self.tuesday):
            set_box_planned_weekday(
                box=box, organization=self.org, planned_weekday=weekday, user=self.admin
            )

    def test_all_institution_roles_can_read_the_compact_payload(self):
        self.configure(self.box, weekday=3)
        Box.objects.filter(pk=self.box.pk).update(local_code="TODAY-001")
        self.box.refresh_from_db()
        for user in (self.viewer, self.technician, self.admin):
            with self.subTest(user=user.username):
                self.client.force_login(user)
                self.assert_today(self.row(self.box, "due_today", zone=self.zone))

    def test_empty_payload_uses_the_paris_date_even_with_utc_active(self):
        self.configure(self.box, weekday=None)
        with timezone.override(utc_timezone.utc):
            self.assert_today()

    def test_empty_payload_includes_the_next_scheduled_day_and_active_count(self):
        self.configure(self.box, weekday=None)
        next_day = self.planned_box(2, 4)
        self.planned_box(3, 4)
        self.planned_box(4, 5)
        self.planned_box(5, 4, status=Box.Status.INACTIVE)
        merged = self.planned_box(6, 4, status=Box.Status.INACTIVE)
        Box.objects.filter(pk=merged.pk).update(merged_into=next_day, thermal_zone=None)

        response = self.get_today()

        self.assertEqual(response.status_code, 200, response.content)
        self.assertEqual(
            response.json()["next_planned_day"],
            {"date": "2026-01-01", "count": 2},
        )

    def test_next_planned_day_wraps_to_the_following_iso_week(self):
        self.configure(self.box, weekday=None)
        self.planned_box(2, 1)

        response = self.get_today()

        self.assertEqual(response.status_code, 200, response.content)
        self.assertEqual(
            response.json()["next_planned_day"],
            {"date": "2026-01-05", "count": 1},
        )

    def test_next_planned_day_count_is_scoped_to_the_selected_institution(self):
        self.configure(self.box, weekday=None)
        self.planned_box(2, 4)
        OrganizationMembership.objects.create(
            user=self.viewer,
            organization=self.other_org,
            role=OrganizationMembership.Role.VIEWER,
        )
        foreign_strain = Strain.objects.create(
            organization=self.other_org,
            species=self.strain.species,
            code="AWD-QA-OTHER",
        )
        for number in (3, 4):
            foreign_box = Box.objects.create(
                organization=self.other_org,
                strain=foreign_strain,
                global_code=f"AWD-QA-OTHER.{number:03d}",
                box_number=f"{number:03d}",
            )
            self.configure(foreign_box, weekday=4)

        own_response = self.get_today(self.org)
        foreign_response = self.get_today(self.other_org)

        self.assertEqual(own_response.status_code, 200, own_response.content)
        self.assertEqual(foreign_response.status_code, 200, foreign_response.content)
        self.assertEqual(
            own_response.json()["next_planned_day"],
            {"date": "2026-01-01", "count": 1},
        )
        self.assertEqual(
            foreign_response.json()["next_planned_day"],
            {"date": "2026-01-01", "count": 2},
        )

    def test_empty_next_day_query_budget_is_constant_as_boxes_grow(self):
        UserPreference.objects.create(user=self.viewer)
        self.configure(self.box, weekday=None)
        self.planned_box(2, 4)
        # Initialize session activity using the same clock as the measured requests.
        self.assertEqual(self.get_today().status_code, 200)
        with self.assertNumQueries(9):
            response = self.get_today()
        self.assertEqual(response.status_code, 200, response.content)

        for number in range(3, 10):
            self.planned_box(number, 4)
        with self.assertNumQueries(9):
            response = self.get_today()
        self.assertEqual(response.status_code, 200, response.content)

    def test_anonymous_and_nonmember_cannot_read_the_institution(self):
        self.configure(self.box, weekday=3)
        self.client.logout()
        self.assertEqual(self.get_today().status_code, 403)
        self.client.force_login(self.other_admin)
        self.assertEqual(self.get_today().status_code, 403)

    def test_scopes_boxes_to_selected_institution_and_masks_foreign_zone(self):
        OrganizationMembership.objects.create(
            user=self.viewer,
            organization=self.other_org,
            role=OrganizationMembership.Role.VIEWER,
        )
        foreign_zone = ThermalZone.objects.create(
            organization=self.other_org, name="Foreign cabinet"
        )
        foreign_strain = Strain.objects.create(
            organization=self.other_org, species=self.strain.species, code="AWD-QB-1"
        )
        foreign_box = Box.objects.create(
            organization=self.other_org,
            strain=foreign_strain,
            global_code="AWD-QB-1.001",
            box_number="001",
            thermal_zone=foreign_zone,
        )
        self.configure(foreign_box, weekday=3)
        self.configure(self.box, weekday=3)
        Box.objects.filter(pk=self.box.pk).update(thermal_zone=foreign_zone)

        self.assert_today(self.row(self.box, "due_today"))
        self.assert_today(
            self.row(foreign_box, "due_today", zone=foreign_zone),
            organization=self.other_org,
        )

    def test_location_denominator_only_includes_boxes_currently_planned_today(self):
        recorded = self.planned_box(2, 3)
        missed_other_day = self.planned_box(3, 1)
        moved_later = self.planned_box(4, 1)
        cleared = self.planned_box(5, 1)
        unscheduled = self.planned_box(6, None)
        self.planned_box(7, 5)  # Upcoming with no current-week miss.
        self.planned_box(8, 3, status=Box.Status.INACTIVE)
        self.planned_box(9, 3, status=Box.Status.PENDING_REVIEW)
        merged = self.planned_box(10, 3, status=Box.Status.INACTIVE)
        Box.objects.filter(pk=merged.pk).update(merged_into=self.box, thermal_zone=None)
        recorded_other_day = self.planned_box(11, 1)
        self.change_weekday(self.box, 3)
        self.change_weekday(moved_later, 5)
        self.change_weekday(cleared, None)
        for box in (recorded, unscheduled, recorded_other_day):
            BiologicalMeasurement.objects.create(
                box=box, measured_on=self.tuesday.date(), polyp_count=0
            )

        planning, rows = self.overview(self.now, planning_only=1)
        for box in (self.box, missed_other_day, moved_later, cleared):
            self.assertIn(planning["current_week"], rows[box.pk]["missed_weeks"])

        # The location's Today count is 1 recorded out of 2 scheduled.
        self.assert_today(
            self.row(self.box, "due_today", zone=self.zone),
            self.row(recorded, "recorded", zone=self.zone),
        )

    def test_previous_week_miss_does_not_promote_or_include_a_box(self):
        self.configure(self.box, weekday=3)
        self.planned_box(2, 5)

        self.assert_today(self.row(self.box, "due_today", zone=self.zone))

    def test_future_and_creation_records_do_not_complete_today(self):
        self.configure(self.box, weekday=3)
        bonus_only = self.planned_box(2, 3)
        BiologicalMeasurement.objects.create(
            box=self.box, measured_on=date(2026, 1, 1), polyp_count=1
        )
        BiologicalMeasurement.objects.create(
            box=bonus_only,
            measured_on=self.today,
            polyp_count=1,
            origin=BiologicalMeasurement.Origin.BOX_CREATION,
            observer_status=BiologicalMeasurement.ObserverStatus.KNOWN,
            original_observer=self.admin,
        )

        self.assert_today(
            self.row(self.box, "due_today", zone=self.zone),
            self.row(bonus_only, "due_today", zone=self.zone),
        )

    def test_query_budget_is_constant_without_historical_planning_reads(self):
        UserPreference.objects.create(user=self.viewer)
        self.change_weekday(self.box, 3)
        expected = [self.row(self.box, "due_today", zone=self.zone)]
        self.assertEqual(self.get_today().status_code, 200)
        with self.assertNumQueries(8):
            self.assert_today(*expected)

        for number in range(2, 9):
            box = self.planned_box(number, 1)
            self.change_weekday(box, 3)
            expected.append(self.row(box, "due_today", zone=self.zone))
        with self.assertNumQueries(8):
            self.assert_today(*expected)

    def test_include_thermal_monitoring_batches_in_constant_queries_and_scopes_org(
        self,
    ):
        from decimal import Decimal

        from apps.measurements.models import (
            Probe,
            ProbeLocationAssignment,
            TemperatureMeasurement,
        )

        UserPreference.objects.create(user=self.viewer)
        self.zone.target_temperature_c = Decimal("20.0")
        self.zone.save(update_fields=["target_temperature_c"])
        probe1 = Probe.objects.create(
            organization=self.org, thermal_zone=self.zone, code="today-p1"
        )
        ProbeLocationAssignment.objects.create(
            probe=probe1,
            thermal_zone=self.zone,
            valid_from=self.now - timedelta(days=1),
        )
        TemperatureMeasurement.objects.create(
            probe=probe1,
            temperature_c=Decimal("20.4"),
            measured_at=self.now - timedelta(minutes=10),
        )
        self.configure(self.box, weekday=3)

        def fetch_with_monitoring():
            with (
                patch.object(timezone, "now", return_value=self.now),
                patch(
                    "apps.measurements.thermal_monitoring.timezone.now",
                    return_value=self.now,
                ),
            ):
                return self.client.get(
                    reverse("api_overview_active_boxes"),
                    {"today_only": "1", "include_thermal_monitoring": "1"},
                    HTTP_X_ORGANIZATION_ID=str(self.org.pk),
                )

        # Initialize session activity outside the route query budget.
        self.assertEqual(fetch_with_monitoring().status_code, 200)
        with self.assertNumQueries(11):
            first = fetch_with_monitoring()
        self.assertEqual(first.status_code, 200)
        self.assertEqual(first["Cache-Control"], "no-store")
        monitoring = first.json()["thermal_monitoring"]
        zone_data = monitoring["zones"][str(self.zone.pk)]
        self.assertEqual(zone_data["mean_temperature_c"], 20.4)
        self.assertEqual(zone_data["target_temperature_c"], "20.0")
        self.assertEqual(zone_data["rounded_deviation_c"], "0.4")
        self.assertEqual(zone_data["deviation_level"], "normal")
        self.assertEqual(len(zone_data["series"]), 1)

        # Add more zones and boxes: query count must remain constant (11).
        for idx in range(2, 6):
            extra_zone = ThermalZone.objects.create(
                organization=self.org,
                name=f"Zone {idx}",
                target_temperature_c=Decimal("0.0"),
            )
            extra_probe = Probe.objects.create(
                organization=self.org,
                thermal_zone=extra_zone,
                code=f"today-p{idx}",
            )
            ProbeLocationAssignment.objects.create(
                probe=extra_probe,
                thermal_zone=extra_zone,
                valid_from=self.now - timedelta(days=1),
            )
            TemperatureMeasurement.objects.create(
                probe=extra_probe,
                temperature_c=Decimal("0.0"),
                measured_at=self.now - timedelta(minutes=5),
            )
            extra_box = self.planned_box(idx, 3)
            Box.objects.filter(pk=extra_box.pk).update(thermal_zone=extra_zone)

        with self.assertNumQueries(11):
            second = fetch_with_monitoring()
        self.assertEqual(second.status_code, 200)
        self.assertEqual(len(second.json()["thermal_monitoring"]["zones"]), 5)
