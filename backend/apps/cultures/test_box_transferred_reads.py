"""Read paths of a transferred Box: out of stock, out of planning, frozen history."""

from datetime import date, datetime, time, timedelta
from decimal import Decimal
from types import SimpleNamespace
from uuid import uuid4

from django.contrib.auth import get_user_model
from django.db import transaction
from django.test import TestCase, override_settings
from django.urls import reverse
from django.utils import timezone

from apps.accounts.models import OrganizationMembership
from apps.measurements.models import BiologicalMeasurement
from apps.organizations.models import Organization
from apps.taxonomy.models import Species, Strain

from .box_ownership import enroll_origin_box
from .data_health import (
    check_box_location_pointer_inconsistency,
    check_closed_episode_box_not_transferred,
)
from .effective_history import OccupancyState, _current_conflict
from .missing_measurement_weeks import box_missing_measurement_weeks
from .models import (
    Box,
    BoxGlobalIdentity,
    BoxLocation,
    BoxOwnershipEpisode,
    ThermalZone,
    new_box_global_identity,
)
from .scientific_projection import project_verified_source_box_snapshot
from .temperature_setpoints import box_setpoint_weeks
from .transferred_boxes import sender_history_end
from .weekly_planning import TRANSITIONS, _was_active


class TransferredReadFixture(TestCase):
    def setUp(self):
        self.org = Organization.objects.create(name="Transferred reads QA")
        self.admin = get_user_model().objects.create_user(
            username="transferred-reads", email="transferred-reads@example.org"
        )
        OrganizationMembership.objects.create(
            organization=self.org,
            user=self.admin,
            role=OrganizationMembership.Role.ADMIN,
        )
        species = Species.objects.create(scientific_name="Aurelia transferred reads")
        self.strain = Strain.objects.create(
            organization=self.org, species=species, code="ATRR-QA-1"
        )
        self.zone = ThermalZone.objects.create(
            organization=self.org,
            name="Reads zone",
            target_temperature_c=Decimal("0.0"),
        )
        self.boxes = {
            status: self.box(index, status)
            for index, status in enumerate(
                (
                    Box.Status.TRANSFERRED,
                    Box.Status.INACTIVE,
                    Box.Status.ACTIVE,
                    Box.Status.PENDING_REVIEW,
                ),
                start=1,
            )
        }
        self.transferred = self.boxes[Box.Status.TRANSFERRED]

    def box(self, index, status):
        located = status in (Box.Status.ACTIVE, Box.Status.PENDING_REVIEW)
        return Box.objects.create(
            organization=self.org,
            strain=self.strain,
            global_code=f"ATRR-QA-1.{index:03}",
            box_number=f"{index:03}",
            status=status,
            thermal_zone=self.zone if located else None,
            planned_weekday=1,
            entered_on=timezone.localdate() - timedelta(weeks=10),
            global_identity=new_box_global_identity(
                BoxGlobalIdentity.AllocationReason.AUTOMATIC_CREATION
            ),
        )


@override_settings(SECURE_SSL_REDIRECT=False)
class TransferredListTests(TransferredReadFixture):
    def setUp(self):
        super().setUp()
        self.client.force_login(self.admin)
        self.headers = {"HTTP_X_ORGANIZATION_ID": str(self.org.pk)}

    def get(self, name, **params):
        response = self.client.get(reverse(name), params, **self.headers)
        self.assertEqual(response.status_code, 200, response.content)
        data = response.json()
        return data["results"] if name == "api_box_list" and "results" in data else data

    def test_inventory_lists_transferred_last_and_filters_it(self):
        data = self.get("api_admin_box_inventory", limit=10, offset=0)
        self.assertEqual(
            [row["status"] for row in data["results"]],
            ["pending_review", "active", "inactive", "transferred"],
        )
        only = self.get("api_admin_box_inventory", status="transferred", limit=10)
        self.assertEqual([row["id"] for row in only["results"]], [self.transferred.pk])
        self.assertEqual(only["count"], 1)

    def test_search_shows_transferred_only_under_all(self):
        everything = self.get("api_box_list", q="ATRR")
        self.assertIn(self.transferred.pk, [row["id"] for row in everything])
        for status in ("active", "inactive", "pending_review"):
            with self.subTest(status=status):
                rows = self.get("api_box_list", q="ATRR", status=status)
                self.assertNotIn(self.transferred.pk, [row["id"] for row in rows])

    def test_labels_to_print_exclude_transferred(self):
        rows = self.get("api_box_list", view="labels")
        ids = [row["id"] for row in rows]
        self.assertNotIn(self.transferred.pk, ids)
        self.assertIn(self.boxes[Box.Status.INACTIVE].pk, ids)

    def test_dashboard_stock_excludes_transferred(self):
        data = self.get("api_dashboard")
        self.assertEqual(data["stats"]["active_boxes"], 1)


class TransferredPlanningTests(TransferredReadFixture):
    def test_missing_weeks_are_empty_and_no_week_can_be_filled(self):
        result = box_missing_measurement_weeks(box=self.transferred, user=self.admin)
        self.assertEqual(result["missing_weeks"], [])
        self.assertIs(result["current_week"]["can_fill"], False)
        self.assertEqual(
            result["current_week"]["cannot_fill_reason"], "box_transferred"
        )
        # The same history while active does report missed weeks.
        active = box_missing_measurement_weeks(
            box=self.boxes[Box.Status.ACTIVE], user=self.admin
        )
        self.assertTrue(active["missing_weeks"])

    def test_weekly_planning_reads_donation_transitions_like_inactivity(self):
        box = SimpleNamespace(created_on=date(2026, 1, 1))
        handover = date(2026, 3, 10)
        transferred = [(handover, TRANSITIONS["active->transferred"])]
        self.assertTrue(
            _was_active(
                box,
                date(2026, 3, 2),
                transferred,
                current_status=Box.Status.TRANSFERRED,
            )
        )
        self.assertFalse(
            _was_active(
                box,
                date(2026, 3, 16),
                transferred,
                current_status=Box.Status.TRANSFERRED,
            )
        )
        returned = [(handover, TRANSITIONS["transferred->active"])]
        self.assertFalse(
            _was_active(
                box, date(2026, 3, 2), returned, current_status=Box.Status.ACTIVE
            )
        )


class TransferredHistoryTests(TransferredReadFixture):
    def test_setpoint_fill_stops_with_an_open_last_stay(self):
        start = timezone.make_aware(
            datetime.combine(timezone.localdate() - timedelta(weeks=3), time(12))
        )
        BoxLocation.objects.create(
            box=self.transferred, thermal_zone=self.zone, starts_at=start
        )
        self.assertEqual(box_setpoint_weeks(self.transferred), [])

    def test_effective_history_accepts_transferred_as_a_qualified_status(self):
        current = SimpleNamespace(thermal_zone_id=None, status="transferred")
        walk = SimpleNamespace(
            state=OccupancyState.UNASSIGNED,
            zone_id=None,
            setter=None,
            has_unplaced=False,
        )
        self.assertIsNone(_current_conflict(current, walk))
        walk = SimpleNamespace(
            state=OccupancyState.LOCATED,
            zone_id=self.zone.pk,
            setter=None,
            has_unplaced=False,
        )
        conflict = _current_conflict(current, walk)
        self.assertNotIn("status_not_qualified", conflict.uncertainty_reasons)

    def test_share_projection_stops_at_the_end_of_the_sender_history(self):
        box = self.boxes[Box.Status.ACTIVE]
        received = Box.objects.create(
            organization=Organization.objects.create(name="Receiver", slug="reads-b"),
            strain=self.strain,
            global_code="ATRR-QB-1.001",
            box_number="001",
            global_identity_id=box.global_identity_id,
        )
        first = enroll_origin_box(organization=self.org, box=box)
        handover = timezone.now() - timedelta(days=7)
        with transaction.atomic():
            first.ended_at = handover
            first.save(update_fields=["ended_at"])
            BoxOwnershipEpisode.objects.create(
                identity=first.identity,
                sequence=2,
                organization=received.organization,
                local_box=received,
                started_at=handover,
                arrival_transfer_id=uuid4(),
                arrival_item_id=uuid4(),
            )
        before = timezone.localdate(handover) - timedelta(days=7)
        after = timezone.localdate()
        for day in (before, after):
            BiologicalMeasurement.objects.create(
                box=box,
                user=self.admin,
                measured_on=day,
                polyp_count=0,
                ephyrae_count=0,
            )
        Box.objects.filter(pk=box.pk).update(
            status=Box.Status.TRANSFERRED, thermal_zone=None
        )
        box.refresh_from_db()
        self.assertEqual(sender_history_end(box), handover)
        result = project_verified_source_box_snapshot(
            source=self.org,
            box_id=box.pk,
            selectors=["observation.time", "observation.polyp_count"],
        )
        self.assertTrue(result.ok, result.diagnostics)
        days = [row["time"]["measured_on"] for row in result.snapshot["observations"]]
        self.assertEqual(days, [before.isoformat()])


class TransferredDataHealthTests(TransferredReadFixture):
    def test_open_period_on_a_transferred_box_is_reported(self):
        BoxLocation.objects.create(
            box=self.transferred, thermal_zone=self.zone, starts_at=timezone.now()
        )
        result = check_box_location_pointer_inconsistency(
            organization_id=self.org.pk, example_limit=10
        ).to_dict()
        example = next(
            row for row in result["examples"] if row["id"] == self.transferred.pk
        )
        self.assertIn("transferred_with_location", example["issues"])

    def test_closed_episode_on_a_live_status_is_reported(self):
        box = self.boxes[Box.Status.ACTIVE]
        self.assertEqual(
            check_closed_episode_box_not_transferred(
                organization_id=self.org.pk, example_limit=10
            ).to_dict()["count"],
            0,
        )
        received = Box.objects.create(
            organization=Organization.objects.create(name="Receiver", slug="health-b"),
            strain=self.strain,
            global_code="ATRR-QH-1.001",
            box_number="001",
            global_identity_id=box.global_identity_id,
        )
        first = enroll_origin_box(organization=self.org, box=box)
        at = timezone.now()
        with transaction.atomic():
            first.ended_at = at
            first.save(update_fields=["ended_at"])
            BoxOwnershipEpisode.objects.create(
                identity=first.identity,
                sequence=2,
                organization=received.organization,
                local_box=received,
                started_at=at,
                arrival_transfer_id=uuid4(),
                arrival_item_id=uuid4(),
            )
        result = check_closed_episode_box_not_transferred(
            organization_id=self.org.pk, example_limit=10
        ).to_dict()
        self.assertEqual((result["count"], list(result["examples"])), (1, [box.pk]))
        Box.objects.filter(pk=box.pk).update(
            status=Box.Status.TRANSFERRED, thermal_zone=None
        )
        self.assertEqual(
            check_closed_episode_box_not_transferred(
                organization_id=self.org.pk, example_limit=10
            ).to_dict()["count"],
            0,
        )
