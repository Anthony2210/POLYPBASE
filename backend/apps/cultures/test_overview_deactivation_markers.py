"""Overview deactivation markers: box page events, fixed queries, typed identity.

Runs on SQLite and in the PostgreSQL CI job, where a JSON box id compares
with a typed number rather than text.
"""

from datetime import date, datetime, timezone
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.test import TestCase, override_settings
from django.urls import reverse

from apps.accounts.models import OrganizationMembership
from apps.audit.models import AuditLog
from apps.organizations.models import Organization
from apps.taxonomy.models import Species, Strain

from .box_history import box_chart_lifecycle_events, box_history
from .models import Box, BoxLocation, ThermalZone
from .services import deactivate_box, reactivate_box

# The deactivation lookup is one read; with a candidate, each source is read
# once more for all boxes: zones, members, locations, movements, audits,
# measurements and historical moves.
LOOKUP_QUERIES = 1
LOADED_QUERIES = LOOKUP_QUERIES + 7
# The whole Overview request, with no records in the chart window.
OVERVIEW_QUERIES = 18


@override_settings(SECURE_SSL_REDIRECT=False)
class OverviewDeactivationMarkerTests(TestCase):
    @classmethod
    def setUpTestData(cls):
        cls.organization = Organization.objects.create(name="Marker laboratory")
        cls.foreign_organization = Organization.objects.create(
            name="Other marker laboratory"
        )
        cls.user = get_user_model().objects.create_user(
            username="overview_marker_viewer",
            email="overview_marker_viewer@example.org",
        )
        OrganizationMembership.objects.create(
            user=cls.user,
            organization=cls.organization,
            role=OrganizationMembership.Role.VIEWER,
            is_active=True,
        )
        species = Species.objects.create(
            scientific_name="Aurelia markers", genus_species_code="AMK"
        )
        cls.strain = Strain.objects.create(
            species=species, organization=cls.organization, code="AMK-1"
        )
        cls.zone = ThermalZone.objects.create(
            organization=cls.organization,
            name="Marker zone",
            zone_type=ThermalZone.ZoneType.CABINET,
        )
        cls.resumed_zone = ThermalZone.objects.create(
            organization=cls.organization,
            name="Marker resumed zone",
            zone_type=ThermalZone.ZoneType.CABINET,
        )
        cls.boxes = [cls.make_box(number) for number in range(1, 5)]

    @classmethod
    def make_box(cls, number):
        box = Box.objects.create(
            organization=cls.organization,
            strain=cls.strain,
            global_code=f"AMK-TST-1.{number:03d}",
            box_number=f"{number:03d}",
            thermal_zone=cls.zone,
        )
        BoxLocation.objects.create(
            box=box,
            thermal_zone=cls.zone,
            starts_at=datetime(2026, 5, 1, tzinfo=timezone.utc),
        )
        return box

    def setUp(self):
        self.client.force_login(self.user)
        # Pin the institution rule: ids differ between SQLite and PostgreSQL.
        rule = patch(
            "apps.cultures.historical_location_transitions.RULE_ORGANIZATION_ID",
            self.organization.pk,
        )
        rule.start()
        self.addCleanup(rule.stop)

    def stop_and_resume(self, box, day):
        with patch("django.utils.timezone.now") as now:
            now.return_value = datetime(2026, 8, day, 9, tzinfo=timezone.utc)
            deactivate_box(box=box, user=self.user, reason="Synthetic stop")
            now.return_value = datetime(2026, 9, day, 9, tzinfo=timezone.utc)
            box.refresh_from_db()
            reactivate_box(box=box, thermal_zone=self.resumed_zone, user=self.user)
        box.refresh_from_db()

    def get_overview(self):
        with patch(
            "apps.cultures.api_views.timezone.localdate",
            return_value=date(2026, 10, 3),
        ):
            response = self.client.get(
                reverse("api_overview_active_boxes"),
                HTTP_X_ORGANIZATION_ID=str(self.organization.pk),
            )
        self.assertEqual(response.status_code, 200)
        return {row["id"]: row for row in response.json()["results"]}

    def box_page_deactivations(self, box):
        return [
            event
            for event in box_history(box=box, user=self.user)["events"]
            if event["kind"] == "deactivation"
            and event["provenance"] == "lifecycle_audit"
        ]

    def audit(self, box_id, *, organization=None):
        return AuditLog.objects.create(
            organization=organization or self.organization,
            user=self.user,
            action=AuditLog.Action.UPDATE,
            object_type="box",
            metadata={"box_id": box_id, "transition": "active->inactive"},
        )

    def test_overview_query_count_is_the_same_for_one_or_several_stopped_boxes(self):
        first, *others = self.boxes
        self.get_overview()  # Initialize preferences outside the budget.
        with self.assertNumQueries(OVERVIEW_QUERIES):
            self.get_overview()
        self.stop_and_resume(first, 3)
        with self.assertNumQueries(OVERVIEW_QUERIES + LOADED_QUERIES - LOOKUP_QUERIES):
            one = self.get_overview()
        for offset, box in enumerate(others, start=4):
            self.stop_and_resume(box, offset)
        with self.assertNumQueries(OVERVIEW_QUERIES + LOADED_QUERIES - LOOKUP_QUERIES):
            several = self.get_overview()
        self.assertEqual(
            one[first.pk]["lifecycle_events"], self.box_page_deactivations(first)
        )
        for box in self.boxes:
            expected = self.box_page_deactivations(box)
            self.assertEqual(len(expected), 1)
            # Identical to the box page, interval pairing evidence included.
            self.assertEqual(several[box.pk]["lifecycle_events"], expected)
            self.assertTrue(expected[0]["evidence"]["inactive_pairing_reliable"])

    def test_batch_returns_the_box_page_events_for_each_box(self):
        for offset, box in enumerate(self.boxes, start=3):
            self.stop_and_resume(box, offset)
        with self.assertNumQueries(LOADED_QUERIES):
            events = box_chart_lifecycle_events(boxes=self.boxes)
        self.assertEqual(
            events, {box.pk: self.box_page_deactivations(box) for box in self.boxes}
        )

    def test_overview_batch_matches_box_history_for_dangling_reactivation(self):
        box = self.boxes[0]
        stopped_at = datetime(2026, 8, 12, 9, tzinfo=timezone.utc)
        resumed_at = datetime(2026, 8, 12, 11, tzinfo=timezone.utc)
        with patch("django.utils.timezone.now", return_value=stopped_at):
            deactivate_box(box=box, user=self.user, reason="Synthetic stop")
        BoxLocation.objects.create(
            box=box, thermal_zone=self.zone, starts_at=resumed_at
        )
        Box.objects.filter(pk=box.pk).update(
            status=Box.Status.ACTIVE, thermal_zone=self.zone
        )
        box.refresh_from_db()
        for organization in (self.organization, self.foreign_organization):
            audit = self.audit(box.pk, organization=organization)
            AuditLog.objects.filter(pk=audit.pk).update(
                created_at=resumed_at,
                metadata={
                    **audit.metadata,
                    "transition": "inactive->active",
                    "movement_id": 90001,
                },
            )

        expected = [
            event
            for event in box_history(box=box, user=self.user)["events"]
            if event["provenance"] == "lifecycle_audit"
        ]
        with patch(
            "apps.cultures.api_views.timezone.localdate",
            return_value=date(2026, 10, 3),
        ):
            batch = self.client.get(
                reverse("api_overview_active_boxes"),
                {
                    "chart_batch": "1",
                    "box_ids": str(box.pk),
                    "projection": "charts",
                    "reference_date": "2026-10-03",
                    "temperature_format": "shared",
                },
                HTTP_X_ORGANIZATION_ID=str(self.organization.pk),
            )
        self.assertEqual(batch.status_code, 200)
        self.assertEqual(batch.json()["results"][0]["lifecycle_events"], expected)
        self.assertEqual(self.get_overview()[box.pk]["lifecycle_events"], expected)
        self.assertEqual(len(expected), 2)
        self.assertEqual(expected[0]["occurred_at"], resumed_at.isoformat())
        self.assertFalse(expected[0]["evidence"]["lifecycle_pairing_reliable"])

    def test_overview_keeps_one_movement_marker_when_lifecycle_pairing_fails(self):
        box = self.boxes[0]
        self.stop_and_resume(box, 12)
        audit = AuditLog.objects.get(metadata__transition="inactive->active")
        AuditLog.objects.filter(pk=audit.pk).update(action=AuditLog.Action.CREATION)

        with patch(
            "apps.cultures.api_views.timezone.localdate",
            return_value=date(2026, 10, 3),
        ):
            response = self.client.get(
                reverse("api_overview_active_boxes"),
                {
                    "chart_batch": "1",
                    "box_ids": str(box.pk),
                    "projection": "charts",
                    "reference_date": "2026-10-03",
                    "temperature_format": "shared",
                },
                HTTP_X_ORGANIZATION_ID=str(self.organization.pk),
            )
        self.assertEqual(response.status_code, 200)
        row = response.json()["results"][0]
        self.assertEqual(
            [event["kind"] for event in row["lifecycle_events"]], ["deactivation"]
        )
        self.assertEqual(
            [movement["kind"] for movement in row["movements"]].count("reactivation"),
            1,
        )

    def test_only_an_integer_box_id_of_the_same_institution_is_a_candidate(self):
        box = self.boxes[0]
        self.audit(str(box.pk))  # Legacy text id.
        self.audit(float(box.pk))  # Another JSON type.
        self.audit(True)
        self.audit(box.pk, organization=self.foreign_organization)
        with self.assertNumQueries(LOOKUP_QUERIES):
            self.assertEqual(box_chart_lifecycle_events(boxes=self.boxes), {})
        self.assertEqual(self.get_overview()[box.pk]["lifecycle_events"], [])

        self.audit(box.pk)
        with self.assertNumQueries(LOADED_QUERIES):
            events = box_chart_lifecycle_events(boxes=self.boxes)
        self.assertEqual(list(events), [box.pk])
        self.assertEqual(len(events[box.pk]), 1)
        self.assertEqual(events[box.pk], self.box_page_deactivations(box))
        self.assertEqual(
            self.get_overview()[box.pk]["lifecycle_events"], events[box.pk]
        )
