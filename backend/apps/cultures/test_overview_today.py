from datetime import date, datetime, timezone as utc_timezone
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
        self.assertEqual(set(payload), {"reference_date", "results"})
        self.assertEqual(payload["reference_date"], self.today.isoformat())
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

    def test_only_active_unmerged_scheduled_boxes_are_eligible(self):
        self.configure(self.box, weekday=3)
        self.planned_box(2, 3, status=Box.Status.INACTIVE)
        self.planned_box(3, 3, status=Box.Status.PENDING_REVIEW)
        merged = self.planned_box(4, 3, status=Box.Status.INACTIVE)
        Box.objects.filter(pk=merged.pk).update(merged_into=self.box, thermal_zone=None)
        self.planned_box(5, None)

        self.assert_today(self.row(self.box, "due_today", zone=self.zone))

    def test_current_miss_outranks_due_today_but_cleared_schedule_is_excluded(self):
        moved_later = self.planned_box(2, 1)
        cleared = self.planned_box(3, 1)
        self.change_weekday(self.box, 3)
        self.change_weekday(moved_later, 5)
        self.change_weekday(cleared, None)

        self.assert_today(
            self.row(self.box, "missed", zone=self.zone),
            self.row(moved_later, "missed", zone=self.zone),
        )

    def test_previous_week_miss_does_not_promote_or_include_a_box(self):
        self.configure(self.box, weekday=3)
        self.planned_box(2, 5)

        self.assert_today(self.row(self.box, "due_today", zone=self.zone))

    def test_zero_completes_current_week_but_only_todays_schedule_is_included(self):
        self.change_weekday(self.box, 3)
        other_day = self.planned_box(2, 1)
        for box in (self.box, other_day):
            BiologicalMeasurement.objects.create(
                box=box, measured_on=self.tuesday.date(), polyp_count=0
            )

        self.assert_today(self.row(self.box, "recorded", zone=self.zone))

    def test_query_budget_is_constant_with_weekday_history_and_miss_candidates(self):
        UserPreference.objects.create(user=self.viewer)
        self.change_weekday(self.box, 3)
        expected = [self.row(self.box, "missed", zone=self.zone)]
        with self.assertNumQueries(10):
            self.assert_today(*expected)

        for number in range(2, 9):
            box = self.planned_box(number, 1)
            self.change_weekday(box, 3)
            expected.append(self.row(box, "missed", zone=self.zone))
        with self.assertNumQueries(10):
            self.assert_today(*expected)
