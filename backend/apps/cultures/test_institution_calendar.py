"""End-to-end tests for Organization.time_zone across records, entry dates, and planning."""

import uuid
from datetime import date, datetime, timezone as dt_timezone
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.test import TestCase, override_settings
from django.urls import reverse

from apps.accounts.models import OrganizationMembership
from apps.measurements.models import BiologicalMeasurement
from apps.organizations.models import Organization
from apps.taxonomy.models import Species, Strain

from .models import (
    Box,
    BoxLocation,
    BoxMovement,
    BoxPlannedWeekdayChange,
    ThermalZone,
)
from .polyp_state import resolve_current_polyp_state
from .services import create_subculture

Role = OrganizationMembership.Role


@override_settings(SECURE_SSL_REDIRECT=False)
class InstitutionCalendarTests(TestCase):
    def setUp(self):
        users = get_user_model().objects
        self.paris = Organization.objects.create(
            name="Paris Lab", time_zone="Europe/Paris"
        )
        self.tokyo = Organization.objects.create(
            name="Tokyo Lab", time_zone="Asia/Tokyo"
        )
        self.new_york = Organization.objects.create(
            name="New York Lab", time_zone="America/New_York"
        )
        self.admin = users.create_user(
            username="cal_admin", email="cal_admin@example.org"
        )
        self.tech = users.create_user(username="cal_tech", email="cal_tech@example.org")
        for org in (self.paris, self.tokyo, self.new_york):
            OrganizationMembership.objects.create(
                user=self.admin, organization=org, role=Role.ADMIN, is_active=True
            )
            OrganizationMembership.objects.create(
                user=self.tech,
                organization=org,
                role=Role.LAB_TECHNICIAN,
                is_active=True,
            )

        self.species = Species.objects.create(
            scientific_name="Aurelia calendar", genus_species_code="ACL"
        )
        self.zones = {}
        self.strains = {}
        self.boxes = {}
        for index, (key, org, aaa, bbb) in enumerate(
            (
                ("paris", self.paris, "AAA", "PAR"),
                ("tokyo", self.tokyo, "AAB", "TOK"),
                ("new_york", self.new_york, "AAC", "NYC"),
            ),
            start=1,
        ):
            zone = ThermalZone.objects.create(organization=org, name=f"Zone {key}")
            strain = Strain.objects.create(
                species=self.species,
                organization=org,
                code=f"{aaa}-{bbb}-{index}",
            )
            box = Box.objects.create(
                organization=org,
                strain=strain,
                thermal_zone=zone,
                global_code=f"{aaa}-{bbb}-{index}.001",
                box_number="001",
                entered_on=date(2026, 1, 5),
                planned_weekday=1,  # Monday
            )
            # Backdate created_on so planning obligations apply on historical test dates.
            Box.objects.filter(pk=box.pk).update(created_on=date(2026, 1, 5))
            box.refresh_from_db()
            self.zones[key] = zone
            self.strains[key] = strain
            self.boxes[key] = box

    def _headers(self, org):
        return {"HTTP_X_ORGANIZATION_ID": str(org.pk)}

    def test_two_institutions_same_instant_future_date_and_zero_measurement(self):
        # At 2026-06-15 15:30Z: Tokyo is 2026-06-16 00:30, Paris is 2026-06-15 17:30,
        # New York is 2026-06-15 11:30.
        instant = datetime(2026, 6, 15, 15, 30, 0, tzinfo=dt_timezone.utc)
        self.client.force_login(self.admin)

        with patch("django.utils.timezone.now", return_value=instant):
            # 2026-06-16 is today in Tokyo (accepted, including 0 as a real reading)...
            tokyo_resp = self.client.post(
                reverse("api_box_measurements", args=[self.boxes["tokyo"].pk]),
                {
                    "measured_on": "2026-06-16",
                    "polyp_count": 0,
                    "ephyrae_count": 0,
                    "strobila_count": 0,
                },
                content_type="application/json",
                **self._headers(self.tokyo),
            )
            self.assertEqual(tokyo_resp.status_code, 201, tokyo_resp.content)
            self.assertEqual(tokyo_resp.json()["polyp_count"], 0)

            # ...and future in Paris (refused).
            paris_resp = self.client.post(
                reverse("api_box_measurements", args=[self.boxes["paris"].pk]),
                {
                    "measured_on": "2026-06-16",
                    "polyp_count": 5,
                    "ephyrae_count": 0,
                    "strobila_count": 0,
                },
                content_type="application/json",
                **self._headers(self.paris),
            )
            self.assertEqual(paris_resp.status_code, 400)
            self.assertEqual(paris_resp.json()["code"], "measurement_date_in_future")

        # At 2026-06-15 02:30Z: Paris is 2026-06-15 04:30, New York is 2026-06-14 22:30.
        instant_west = datetime(2026, 6, 15, 2, 30, 0, tzinfo=dt_timezone.utc)
        with patch("django.utils.timezone.now", return_value=instant_west):
            # 2026-06-15 is today in Paris (accepted)...
            paris_ok = self.client.post(
                reverse("api_box_measurements", args=[self.boxes["paris"].pk]),
                {
                    "measured_on": "2026-06-15",
                    "polyp_count": 0,
                    "ephyrae_count": 0,
                    "strobila_count": 0,
                },
                content_type="application/json",
                **self._headers(self.paris),
            )
            self.assertEqual(paris_ok.status_code, 201, paris_ok.content)

            # ...and future in New York (refused).
            ny_refused = self.client.post(
                reverse("api_box_measurements", args=[self.boxes["new_york"].pk]),
                {
                    "measured_on": "2026-06-15",
                    "polyp_count": 10,
                    "ephyrae_count": 0,
                    "strobila_count": 0,
                },
                content_type="application/json",
                **self._headers(self.new_york),
            )
            self.assertEqual(ny_refused.status_code, 400)
            self.assertEqual(ny_refused.json()["code"], "measurement_date_in_future")

    def test_technician_catch_up_limit_follows_institution_iso_week(self):
        # 2026-06-14 is Sunday (2026-W24); 2026-06-15 is Monday (2026-W25).
        # At 2026-06-14 15:30Z: Tokyo is Monday W25 (min tech week = W24),
        # Paris is Sunday W24 (min tech week = W23).
        instant = datetime(2026, 6, 14, 15, 30, 0, tzinfo=dt_timezone.utc)
        self.client.force_login(self.tech)
        week_23_day = "2026-06-03"

        with patch("django.utils.timezone.now", return_value=instant):
            tokyo_too_old = self.client.post(
                reverse("api_box_measurements", args=[self.boxes["tokyo"].pk]),
                {
                    "measured_on": week_23_day,
                    "polyp_count": 3,
                    "ephyrae_count": 0,
                    "strobila_count": 0,
                },
                content_type="application/json",
                **self._headers(self.tokyo),
            )
            self.assertEqual(tokyo_too_old.status_code, 403)
            self.assertEqual(tokyo_too_old.json()["code"], "measurement_week_too_old")

            paris_allowed = self.client.post(
                reverse("api_box_measurements", args=[self.boxes["paris"].pk]),
                {
                    "measured_on": week_23_day,
                    "polyp_count": 3,
                    "ephyrae_count": 0,
                    "strobila_count": 0,
                },
                content_type="application/json",
                **self._headers(self.paris),
            )
            self.assertEqual(paris_allowed.status_code, 201, paris_allowed.content)

            # Missing-measurement-weeks agrees with the write service on technician limits.
            tokyo_missing = self.client.get(
                reverse(
                    "api_box_missing_measurement_weeks",
                    args=[self.boxes["tokyo"].pk],
                ),
                **self._headers(self.tokyo),
            ).json()
            paris_missing = self.client.get(
                reverse(
                    "api_box_missing_measurement_weeks",
                    args=[self.boxes["paris"].pk],
                ),
                **self._headers(self.paris),
            ).json()
            tokyo_w23 = next(
                w for w in tokyo_missing["missing_weeks"] if w["iso_week"] == "2026-W23"
            )
            self.assertFalse(tokyo_w23["can_fill"])
            self.assertEqual(tokyo_w23["cannot_fill_reason"], "too_old_for_technician")
            self.assertEqual(tokyo_missing["reference_date"], "2026-06-15")
            self.assertEqual(paris_missing["reference_date"], "2026-06-14")

        # At 2026-06-14 22:30Z: Paris is Monday W25 (W23 refused), New York is Sunday W24 (W23 allowed).
        instant_west = datetime(2026, 6, 14, 22, 30, 0, tzinfo=dt_timezone.utc)
        with patch("django.utils.timezone.now", return_value=instant_west):
            ny_allowed = self.client.post(
                reverse("api_box_measurements", args=[self.boxes["new_york"].pk]),
                {
                    "measured_on": week_23_day,
                    "polyp_count": 4,
                    "ephyrae_count": 0,
                    "strobila_count": 0,
                },
                content_type="application/json",
                **self._headers(self.new_york),
            )
            self.assertEqual(ny_allowed.status_code, 201, ny_allowed.content)

    def test_automatic_box_creation_and_box_details_use_institution_today(self):
        # At 2026-06-15 15:30Z: Tokyo is 2026-06-16, Paris is 2026-06-15, New York is 2026-06-15.
        instant = datetime(2026, 6, 15, 15, 30, 0, tzinfo=dt_timezone.utc)
        self.client.force_login(self.admin)

        with patch("django.utils.timezone.now", return_value=instant):
            tokyo_create = self.client.post(
                reverse("api_box_automatic"),
                {
                    "request_id": str(uuid.uuid4()),
                    "strain": self.strains["tokyo"].pk,
                    "thermal_zone": self.zones["tokyo"].pk,
                    "entered_on": "2026-06-16",
                    "initial_polyp_count": 0,
                },
                content_type="application/json",
                **self._headers(self.tokyo),
            )
            self.assertEqual(tokyo_create.status_code, 201, tokyo_create.content)

            paris_create = self.client.post(
                reverse("api_box_automatic"),
                {
                    "request_id": str(uuid.uuid4()),
                    "strain": self.strains["paris"].pk,
                    "thermal_zone": self.zones["paris"].pk,
                    "entered_on": "2026-06-16",
                    "initial_polyp_count": 10,
                },
                content_type="application/json",
                **self._headers(self.paris),
            )
            self.assertEqual(paris_create.status_code, 400)
            self.assertEqual(paris_create.json()["code"], "box_entered_on_in_future")

            # Box details edit: 2026-06-16 is accepted in Tokyo and refused in Paris.
            tokyo_details = self.client.patch(
                reverse("api_box_details", args=[self.boxes["tokyo"].pk]),
                {
                    "entered_on": "2026-06-16",
                    "expected": {"entered_on": "2026-01-05"},
                },
                content_type="application/json",
                **self._headers(self.tokyo),
            )
            self.assertEqual(tokyo_details.status_code, 200, tokyo_details.content)
            self.assertEqual(tokyo_details.json()["entered_on"], "2026-06-16")

            paris_details = self.client.patch(
                reverse("api_box_details", args=[self.boxes["paris"].pk]),
                {
                    "entered_on": "2026-06-16",
                    "expected": {"entered_on": "2026-01-05"},
                },
                content_type="application/json",
                **self._headers(self.paris),
            )
            self.assertEqual(paris_details.status_code, 400)
            self.assertEqual(paris_details.json()["code"], "box_entered_on_in_future")

    def test_subculture_west_of_paris_sets_institution_event_and_entry_date(self):
        # At 2026-06-15 02:30Z: Paris is 2026-06-15, New York is 2026-06-14.
        # Creating a subculture in New York must use 2026-06-14 so the child's
        # initial bonus measurement is not rejected as a future date.
        parent = self.boxes["new_york"]
        BiologicalMeasurement.objects.create(
            box=parent,
            measured_on=date(2026, 6, 10),
            polyp_count=50,
            ephyrae_count=0,
        )
        parent.refresh_from_db()
        state = resolve_current_polyp_state(parent)
        instant = datetime(2026, 6, 15, 2, 30, 0, tzinfo=dt_timezone.utc)
        with patch("django.utils.timezone.now", return_value=instant):
            event, children = create_subculture(
                parent_box=parent,
                user=self.admin,
                organization=self.new_york,
                expected_current_state_revision=state["revision"],
                children=[
                    {
                        "thermal_zone": self.zones["new_york"],
                        "allocated_polyps": 15,
                    }
                ],
            )
        self.assertEqual(event.event_date, date(2026, 6, 14))
        self.assertEqual(children[0].entered_on, date(2026, 6, 14))
        child_bonus = BiologicalMeasurement.objects.get(box=children[0])
        self.assertEqual(child_bonus.measured_on, date(2026, 6, 14))

    def test_overview_today_planning_overdue_and_iso_week_53(self):
        # 2027-01-03 is Sunday (2026-W53); 2027-01-04 is Monday (2027-W01).
        # At 2027-01-03 15:30Z: Tokyo is Monday 2027-01-04 (2027-W01, previous 2026-W53),
        # Paris is Sunday 2027-01-03 (2026-W53, previous 2026-W52).
        # Each box is planned on Monday (1) with no measurements.
        instant = datetime(2027, 1, 3, 15, 30, 0, tzinfo=dt_timezone.utc)
        self.client.force_login(self.admin)

        with patch("django.utils.timezone.now", return_value=instant):
            tokyo_plan = self.client.get(
                reverse("api_overview_active_boxes") + "?planning_only=1",
                **self._headers(self.tokyo),
            ).json()
            paris_plan = self.client.get(
                reverse("api_overview_active_boxes") + "?planning_only=1",
                **self._headers(self.paris),
            ).json()

            self.assertEqual(tokyo_plan["planning"]["reference_date"], "2027-01-04")
            self.assertEqual(tokyo_plan["planning"]["current_week"], "2027-W01")
            self.assertEqual(tokyo_plan["planning"]["previous_week"], "2026-W53")
            self.assertEqual(tokyo_plan["results"][0]["weekly_status"], "due_today")
            self.assertEqual(tokyo_plan["results"][0]["missed_weeks"], ["2026-W53"])

            self.assertEqual(paris_plan["planning"]["reference_date"], "2027-01-03")
            self.assertEqual(paris_plan["planning"]["current_week"], "2026-W53")
            self.assertEqual(paris_plan["planning"]["previous_week"], "2026-W52")
            self.assertEqual(paris_plan["results"][0]["weekly_status"], "missed")
            self.assertEqual(
                paris_plan["results"][0]["missed_weeks"], ["2026-W53", "2026-W52"]
            )

            # Home today_only=1 sees the box due today in Tokyo (Monday), not in Paris (Sunday).
            tokyo_today = self.client.get(
                reverse("api_overview_active_boxes") + "?today_only=1",
                **self._headers(self.tokyo),
            ).json()
            paris_today = self.client.get(
                reverse("api_overview_active_boxes") + "?today_only=1",
                **self._headers(self.paris),
            ).json()
            self.assertEqual(tokyo_today["reference_date"], "2027-01-04")
            self.assertEqual(len(tokyo_today["results"]), 1)
            self.assertEqual(paris_today["reference_date"], "2027-01-03")
            self.assertEqual(len(paris_today["results"]), 0)

            # Chart batch reference_date accepts Tokyo's today (2027-01-04) in Tokyo,
            # but refuses it in Paris where today is still 2027-01-03.
            tokyo_batch = self.client.get(
                reverse("api_overview_active_boxes")
                + "?chart_batch=1&projection=charts&temperature_format=shared"
                + f"&box_ids={self.boxes['tokyo'].pk}&reference_date=2027-01-04",
                **self._headers(self.tokyo),
            )
            self.assertEqual(tokyo_batch.status_code, 200, tokyo_batch.content)

            paris_batch_refused = self.client.get(
                reverse("api_overview_active_boxes")
                + "?chart_batch=1&projection=charts&temperature_format=shared"
                + f"&box_ids={self.boxes['paris'].pk}&reference_date=2027-01-04",
                **self._headers(self.paris),
            )
            self.assertEqual(paris_batch_refused.status_code, 400)
            self.assertIn("reference_date", paris_batch_refused.json())

            # Planned weekday PATCH?return=planning uses the box's institution calendar.
            patch_resp = self.client.patch(
                reverse("api_box_planned_weekday", args=[self.boxes["tokyo"].pk])
                + "?return=planning",
                {"planned_weekday": 2},
                content_type="application/json",
                **self._headers(self.tokyo),
            )
            self.assertEqual(patch_resp.status_code, 200, patch_resp.content)
            self.assertEqual(
                patch_resp.json()["planning"]["reference_date"], "2027-01-04"
            )
            self.assertEqual(patch_resp.json()["planning"]["current_week"], "2027-W01")

    def test_planned_weekday_history_boundary_uses_institution_midnight(self):
        # DM-026: changing Monday -> Wednesday before Tokyo midnight on Monday 2026-06-15
        # means Monday 2026-06-15 was NOT an obligation; changing after Tokyo midnight
        # means Monday WAS an obligation and stays missed on Tuesday.
        tokyo_box = self.boxes["tokyo"]
        tokyo_box.planned_weekday = 3  # Changed from Monday (1) to Wednesday (3)
        tokyo_box.save(update_fields=["planned_weekday"])
        # 2026-06-15 14:59Z is 2026-06-15 23:59 in Tokyo (still Monday).
        BoxPlannedWeekdayChange.objects.create(
            box=tokyo_box,
            previous_weekday=1,
            planned_weekday=3,
            effective_at=datetime(2026, 6, 15, 14, 59, 0, tzinfo=dt_timezone.utc),
        )
        # Check on Tuesday 2026-06-16 in Tokyo (2026-06-16 01:00Z = 10:00 JST).
        tuesday_tokyo = datetime(2026, 6, 16, 1, 0, 0, tzinfo=dt_timezone.utc)
        self.client.force_login(self.admin)
        with patch("django.utils.timezone.now", return_value=tuesday_tokyo):
            plan = self.client.get(
                reverse("api_overview_active_boxes") + "?planning_only=1",
                **self._headers(self.tokyo),
            ).json()
        self.assertEqual(plan["planning"]["reference_date"], "2026-06-16")
        self.assertEqual(plan["results"][0]["weekly_status"], "upcoming")
        self.assertNotIn("2026-W25", plan["results"][0]["missed_weeks"])

        # Move the change 2 minutes later (2026-06-15 15:01Z = 2026-06-16 00:01 JST, Tuesday):
        # Monday 2026-06-15 is now missed!
        BoxPlannedWeekdayChange.objects.filter(box=tokyo_box).update(
            effective_at=datetime(2026, 6, 15, 15, 1, 0, tzinfo=dt_timezone.utc)
        )
        with patch("django.utils.timezone.now", return_value=tuesday_tokyo):
            plan_after = self.client.get(
                reverse("api_overview_active_boxes") + "?planning_only=1",
                **self._headers(self.tokyo),
            ).json()
        self.assertEqual(plan_after["results"][0]["weekly_status"], "missed")
        self.assertIn("2026-W25", plan_after["results"][0]["missed_weeks"])

    def test_dst_change_in_new_york_overview_and_measurement_bounds(self):
        # America/New_York spring forward is Sunday 2026-03-08 (EST -> EDT).
        # At 2026-03-09 04:05Z: New York is Monday 2026-03-09 00:05 EDT (2026-W11).
        # At 2026-03-09 03:55Z: New York is Sunday 2026-03-08 23:55 EDT (2026-W10).
        before_midnight = datetime(2026, 3, 9, 3, 55, 0, tzinfo=dt_timezone.utc)
        after_midnight = datetime(2026, 3, 9, 4, 5, 0, tzinfo=dt_timezone.utc)
        self.client.force_login(self.admin)

        with patch("django.utils.timezone.now", return_value=before_midnight):
            plan_before = self.client.get(
                reverse("api_overview_active_boxes") + "?planning_only=1",
                **self._headers(self.new_york),
            ).json()
            self.assertEqual(plan_before["planning"]["reference_date"], "2026-03-08")
            self.assertEqual(plan_before["planning"]["current_week"], "2026-W10")

            refused = self.client.post(
                reverse("api_box_measurements", args=[self.boxes["new_york"].pk]),
                {
                    "measured_on": "2026-03-09",
                    "polyp_count": 1,
                    "ephyrae_count": 0,
                    "strobila_count": 0,
                },
                content_type="application/json",
                **self._headers(self.new_york),
            )
            self.assertEqual(refused.status_code, 400)
            self.assertEqual(refused.json()["code"], "measurement_date_in_future")

        with patch("django.utils.timezone.now", return_value=after_midnight):
            plan_after = self.client.get(
                reverse("api_overview_active_boxes") + "?planning_only=1",
                **self._headers(self.new_york),
            ).json()
            self.assertEqual(plan_after["planning"]["reference_date"], "2026-03-09")
            self.assertEqual(plan_after["planning"]["current_week"], "2026-W11")
            self.assertEqual(plan_after["results"][0]["weekly_status"], "due_today")

            accepted = self.client.post(
                reverse("api_box_measurements", args=[self.boxes["new_york"].pk]),
                {
                    "measured_on": "2026-03-09",
                    "polyp_count": 1,
                    "ephyrae_count": 0,
                    "strobila_count": 0,
                },
                content_type="application/json",
                **self._headers(self.new_york),
            )
            self.assertEqual(accepted.status_code, 201, accepted.content)

    def test_overview_movement_window_and_day_stay_on_paris_for_tokyo_and_new_york(
        self,
    ):
        self.client.force_login(self.admin)

        # Tokyo: at 2026-06-15 16:00Z, Tokyo is 2026-06-16 01:00 (months=3 -> start 2026-03-16).
        # A movement at 2026-03-15 15:30Z is 2026-03-16 00:30 in Tokyo, but 2026-03-15 16:30 in Paris.
        # Because movements stay on Europe/Paris, it is outside [2026-03-16, 2026-06-16] Paris.
        tokyo_dest = ThermalZone.objects.create(
            organization=self.tokyo, name="Zone tokyo 2"
        )
        tokyo_move = BoxMovement.objects.create(
            box=self.boxes["tokyo"],
            from_thermal_zone=self.zones["tokyo"],
            to_thermal_zone=tokyo_dest,
            moved_at=datetime(2026, 3, 15, 15, 30, 0, tzinfo=dt_timezone.utc),
            kind=BoxMovement.Kind.ORDINARY,
        )
        tokyo_instant = datetime(2026, 6, 15, 16, 0, 0, tzinfo=dt_timezone.utc)
        with patch("django.utils.timezone.now", return_value=tokyo_instant):
            windowed = self.client.get(
                reverse("api_overview_active_boxes") + "?months=3",
                **self._headers(self.tokyo),
            ).json()
        self.assertEqual(windowed["history_start_date"], "2026-03-16")
        self.assertEqual(windowed["history_end_date"], "2026-06-16")
        self.assertEqual(windowed["results"][0]["movements"], [])

        # In history=full, TruncDate("moved_at", tzinfo=Paris) gives 2026-03-15 (not Tokyo 2026-03-16):
        # a measurement on 2026-03-16 does not qualify the Paris-March-15 movement, while 2026-03-15 does.
        m_after = BiologicalMeasurement.objects.create(
            box=self.boxes["tokyo"],
            measured_on=date(2026, 3, 16),
            polyp_count=5,
            ephyrae_count=0,
        )
        with patch("django.utils.timezone.now", return_value=tokyo_instant):
            full_after = self.client.get(
                reverse("api_overview_active_boxes") + "?months=3&history=full",
                **self._headers(self.tokyo),
            ).json()
        self.assertEqual(full_after["results"][0]["movements"], [])

        m_after.delete()
        BiologicalMeasurement.objects.create(
            box=self.boxes["tokyo"],
            measured_on=date(2026, 3, 15),
            polyp_count=5,
            ephyrae_count=0,
        )
        with patch("django.utils.timezone.now", return_value=tokyo_instant):
            full_on_day = self.client.get(
                reverse("api_overview_active_boxes") + "?months=3&history=full",
                **self._headers(self.tokyo),
            ).json()
        self.assertEqual(
            [m["id"] for m in full_on_day["results"][0]["movements"]],
            [tokyo_move.pk],
        )

        # New York: at 2026-06-15 02:30Z, New York is 2026-06-14 22:30 (reference_date=2026-06-14).
        # movement_end in Europe/Paris is 2026-06-15 00:00 CEST = 2026-06-14 22:00Z.
        ny_dest = ThermalZone.objects.create(
            organization=self.new_york, name="Zone ny 2"
        )
        ny_inside = BoxMovement.objects.create(
            box=self.boxes["new_york"],
            from_thermal_zone=self.zones["new_york"],
            to_thermal_zone=ny_dest,
            moved_at=datetime(2026, 6, 14, 21, 30, 0, tzinfo=dt_timezone.utc),
            kind=BoxMovement.Kind.ORDINARY,
        )
        BoxMovement.objects.create(
            box=self.boxes["new_york"],
            from_thermal_zone=ny_dest,
            to_thermal_zone=self.zones["new_york"],
            moved_at=datetime(2026, 6, 14, 22, 30, 0, tzinfo=dt_timezone.utc),
            kind=BoxMovement.Kind.INITIAL_LOCATION,
        )
        ny_instant = datetime(2026, 6, 15, 2, 30, 0, tzinfo=dt_timezone.utc)
        with patch("django.utils.timezone.now", return_value=ny_instant):
            ny_overview = self.client.get(
                reverse("api_overview_active_boxes") + "?months=3",
                **self._headers(self.new_york),
            ).json()
        self.assertEqual(ny_overview["history_end_date"], "2026-06-14")
        self.assertEqual(
            [m["id"] for m in ny_overview["results"][0]["movements"]],
            [ny_inside.pk],
        )

    def test_missing_weeks_fallback_location_and_movement_stay_on_paris(self):
        self.client.force_login(self.admin)

        # Tokyo box without entered_on: location starts at 2026-06-07 15:30Z,
        # which is Sunday 2026-06-07 (2026-W23) in Paris vs Monday 2026-06-08 (2026-W24) in Tokyo.
        tokyo_legacy = Box.objects.create(
            organization=self.tokyo,
            strain=self.strains["tokyo"],
            thermal_zone=self.zones["tokyo"],
            global_code="AAB-TOK-2.099",
            box_number="099",
            entered_on=None,
            planned_weekday=7,  # Sunday
        )
        BoxLocation.objects.create(
            box=tokyo_legacy,
            thermal_zone=self.zones["tokyo"],
            starts_at=datetime(2026, 6, 7, 15, 30, 0, tzinfo=dt_timezone.utc),
        )
        # At 2026-06-15 16:00Z, Tokyo is Tuesday 2026-06-16 (2026-W25).
        tokyo_instant = datetime(2026, 6, 15, 16, 0, 0, tzinfo=dt_timezone.utc)
        with patch("django.utils.timezone.now", return_value=tokyo_instant):
            tokyo_missing = self.client.get(
                reverse("api_box_missing_measurement_weeks", args=[tokyo_legacy.pk]),
                **self._headers(self.tokyo),
            ).json()
        self.assertEqual(tokyo_missing["reference_date"], "2026-06-16")
        self.assertEqual(tokyo_missing["range_start_week"], "2026-06-01")
        self.assertEqual(
            [w["iso_week"] for w in tokyo_missing["missing_weeks"]],
            ["2026-W24", "2026-W23"],
        )

        # New York box without entered_on: movement at 2026-06-07 22:30Z,
        # which is Monday 2026-06-08 (2026-W24) in Paris vs Sunday 2026-06-07 (2026-W23) in New York.
        ny_dest = ThermalZone.objects.create(
            organization=self.new_york, name="Zone ny fallback"
        )
        ny_legacy = Box.objects.create(
            organization=self.new_york,
            strain=self.strains["new_york"],
            thermal_zone=ny_dest,
            global_code="AAC-NYC-3.099",
            box_number="099",
            entered_on=None,
            planned_weekday=1,  # Monday
        )
        BoxMovement.objects.create(
            box=ny_legacy,
            from_thermal_zone=self.zones["new_york"],
            to_thermal_zone=ny_dest,
            moved_at=datetime(2026, 6, 7, 22, 30, 0, tzinfo=dt_timezone.utc),
            kind=BoxMovement.Kind.ORDINARY,
        )
        # At 2026-06-15 15:00Z, New York is Monday 2026-06-15 (2026-W25).
        ny_instant = datetime(2026, 6, 15, 15, 0, 0, tzinfo=dt_timezone.utc)
        with patch("django.utils.timezone.now", return_value=ny_instant):
            ny_missing = self.client.get(
                reverse("api_box_missing_measurement_weeks", args=[ny_legacy.pk]),
                **self._headers(self.new_york),
            ).json()
        self.assertEqual(ny_missing["reference_date"], "2026-06-15")
        self.assertEqual(ny_missing["range_start_week"], "2026-06-08")
        self.assertEqual(
            [w["iso_week"] for w in ny_missing["missing_weeks"]],
            ["2026-W24"],
        )

    def test_first_eligible_day_uses_later_of_created_on_and_entered_on(self):
        self.client.force_login(self.admin)

        # Box created at 01:00 JST on Tuesday 2026-06-16 (2026-06-15 16:00Z):
        # server created_on is Monday 2026-06-15 (Paris), entered_on is Tuesday 2026-06-16 (Tokyo).
        # Planned on Monday (1): no record is expected for Monday 2026-06-15.
        tokyo_box = self.boxes["tokyo"]
        Box.objects.filter(pk=tokyo_box.pk).update(
            created_on=date(2026, 6, 15),
            entered_on=date(2026, 6, 16),
            planned_weekday=1,
        )
        tuesday_tokyo_01 = datetime(2026, 6, 15, 16, 0, 0, tzinfo=dt_timezone.utc)
        with patch("django.utils.timezone.now", return_value=tuesday_tokyo_01):
            plan = self.client.get(
                reverse("api_overview_active_boxes") + "?planning_only=1",
                **self._headers(self.tokyo),
            ).json()
        self.assertEqual(plan["planning"]["reference_date"], "2026-06-16")
        self.assertEqual(plan["results"][0]["weekly_status"], "upcoming")
        self.assertEqual(plan["results"][0]["missed_weeks"], [])

        # Next week (Tuesday 2026-06-23 01:00 JST): 2026-W25 is still not missed in
        # Overview or missing-measurement-weeks; 2026-W26 (Monday 2026-06-22) is missed.
        next_tuesday_tokyo = datetime(2026, 6, 22, 16, 0, 0, tzinfo=dt_timezone.utc)
        with patch("django.utils.timezone.now", return_value=next_tuesday_tokyo):
            plan_next = self.client.get(
                reverse("api_overview_active_boxes") + "?planning_only=1",
                **self._headers(self.tokyo),
            ).json()
            missing_next = self.client.get(
                reverse("api_box_missing_measurement_weeks", args=[tokyo_box.pk]),
                **self._headers(self.tokyo),
            ).json()
        self.assertEqual(plan_next["results"][0]["weekly_status"], "missed")
        self.assertEqual(plan_next["results"][0]["missed_weeks"], ["2026-W26"])
        self.assertEqual(missing_next["missing_weeks"], [])

        # Paris box whose entered_on was corrected to a later day:
        # created_on=2026-06-01 (W23), entered_on=2026-06-09 (Tue W24), planned Monday (1).
        # On Wednesday 2026-06-17 (W25), W24's Monday (2026-06-08 < entered_on) is not missed.
        paris_box = self.boxes["paris"]
        Box.objects.filter(pk=paris_box.pk).update(
            created_on=date(2026, 6, 1),
            entered_on=date(2026, 6, 9),
            planned_weekday=1,
        )
        wednesday_paris = datetime(2026, 6, 17, 10, 0, 0, tzinfo=dt_timezone.utc)
        with patch("django.utils.timezone.now", return_value=wednesday_paris):
            paris_plan = self.client.get(
                reverse("api_overview_active_boxes") + "?planning_only=1",
                **self._headers(self.paris),
            ).json()
            paris_missing = self.client.get(
                reverse("api_box_missing_measurement_weeks", args=[paris_box.pk]),
                **self._headers(self.paris),
            ).json()
        self.assertEqual(paris_plan["results"][0]["weekly_status"], "missed")
        self.assertEqual(paris_plan["results"][0]["missed_weeks"], ["2026-W25"])
        self.assertEqual(paris_missing["missing_weeks"], [])

        # New York box around midnight: created_on=2026-06-15 (Paris), entered_on=2026-06-14 (NY Sun),
        # planned Sunday (7). On Monday 2026-06-15 in New York, first eligible day is max(15, 14)=15.
        ny_box = self.boxes["new_york"]
        Box.objects.filter(pk=ny_box.pk).update(
            created_on=date(2026, 6, 15),
            entered_on=date(2026, 6, 14),
            planned_weekday=7,
        )
        monday_ny = datetime(2026, 6, 15, 14, 0, 0, tzinfo=dt_timezone.utc)
        with patch("django.utils.timezone.now", return_value=monday_ny):
            ny_plan = self.client.get(
                reverse("api_overview_active_boxes") + "?planning_only=1",
                **self._headers(self.new_york),
            ).json()
        self.assertEqual(ny_plan["planning"]["reference_date"], "2026-06-15")
        self.assertEqual(ny_plan["results"][0]["weekly_status"], "upcoming")
        self.assertEqual(ny_plan["results"][0]["missed_weeks"], [])

        # Empty entered_on falls back to created_on alone.
        Box.objects.filter(pk=paris_box.pk).update(
            created_on=date(2026, 6, 8),
            entered_on=None,
            planned_weekday=1,
        )
        tuesday_paris = datetime(2026, 6, 9, 10, 0, 0, tzinfo=dt_timezone.utc)
        with patch("django.utils.timezone.now", return_value=tuesday_paris):
            paris_empty_plan = self.client.get(
                reverse("api_overview_active_boxes") + "?planning_only=1",
                **self._headers(self.paris),
            ).json()
        self.assertEqual(paris_empty_plan["results"][0]["weekly_status"], "missed")
        self.assertEqual(paris_empty_plan["results"][0]["missed_weeks"], ["2026-W24"])
