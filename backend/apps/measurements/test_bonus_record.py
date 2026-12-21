"""Bonus records: the Box-creation initial count never occupies the weekly slot."""

import json
from datetime import date, timedelta
from unittest.mock import patch

from django.contrib.auth import get_user_model
from django.core.exceptions import PermissionDenied
from django.db import IntegrityError, transaction
from django.test import TestCase, override_settings
from django.urls import reverse
from django.utils import timezone

from apps.accounts.models import OrganizationMembership
from apps.audit.models import AuditLog
from apps.cultures.biological_timeline import biological_timeline
from apps.cultures.models import Box, SubcultureEvent, ThermalZone
from apps.cultures.polyp_state import resolve_current_polyp_state
from apps.cultures.services import create_subculture
from apps.cultures.weekly_planning import weekly_record_annotations
from apps.organizations.models import Organization
from apps.taxonomy.models import Species, Strain

from .models import BiologicalMeasurement
from .services import (
    MeasurementWeekConflict,
    MeasurementWriteForbidden,
    correct_biological_measurement,
    create_biological_measurement,
    create_box_creation_measurement,
)


@override_settings(SECURE_SSL_REDIRECT=False, TIME_ZONE="Europe/Paris")
class BonusRecordTests(TestCase):
    def setUp(self):
        self.org = Organization.objects.create(name="Bonus laboratory")
        users = get_user_model()
        self.admin = users.objects.create_user(
            username="bonus-admin", email="bonus-admin@example.org"
        )
        self.technician = users.objects.create_user(
            username="bonus-tech", email="bonus-tech@example.org"
        )
        for user, role in ((self.admin, "admin"), (self.technician, "lab_technician")):
            OrganizationMembership.objects.create(
                user=user, organization=self.org, role=role
            )
        species = Species.objects.create(
            scientific_name="Aurelia bonus", genus_species_code="BON"
        )
        self.strain = Strain.objects.create(
            organization=self.org, species=species, code="BON-QA-1"
        )
        self.zone = ThermalZone.objects.create(organization=self.org, name="Bonus zone")
        # Monday of the previous ISO week so every day of the week is in the
        # past and within a technician's catch-up window.
        self.monday = BiologicalMeasurement.week_start_for(
            timezone.localdate()
        ) - timedelta(weeks=1)
        self.box = Box.objects.create(
            organization=self.org,
            strain=self.strain,
            thermal_zone=self.zone,
            global_code="BON-QA-1.001",
            box_number="001",
            entered_on=self.monday - timedelta(days=14),
        )

    def create_bonus(self, *, measured_on=None, polyp_count=12):
        return create_box_creation_measurement(
            box=self.box,
            user=self.technician,
            measured_on=measured_on or self.monday,
            polyp_count=polyp_count,
        )

    def create_regular(self, measured_on, *, polyp_count=3, box=None):
        return create_biological_measurement(
            box_id=(box or self.box).pk,
            organization_ids=[self.org.pk],
            user=self.technician,
            data={
                "measured_on": measured_on.isoformat(),
                "polyp_count": polyp_count,
                "ephyrae_count": 0,
            },
        )

    def test_bonus_plus_regular_coexist_in_one_week_and_two_regulars_do_not(self):
        bonus = self.create_bonus()
        regular = self.create_regular(self.monday + timedelta(days=2))
        self.assertEqual(
            set(BiologicalMeasurement.objects.values_list("pk", "origin")),
            {(bonus.pk, "box_creation"), (regular.pk, "direct_entry")},
        )
        with self.assertRaises(MeasurementWeekConflict) as caught:
            self.create_regular(self.monday + timedelta(days=4), polyp_count=9)
        self.assertEqual(caught.exception.measurement_id, regular.pk)
        # The database constraint independently allows bonus + regular and
        # still rejects two regular canonical rows in one week.
        with self.assertRaises(IntegrityError), transaction.atomic():
            BiologicalMeasurement.objects.create(
                box=self.box,
                measured_on=self.monday + timedelta(days=5),
                polyp_count=1,
                origin="direct_entry",
                observer_status="known",
                original_observer=self.technician,
                user=self.technician,
            )
        self.assertEqual(BiologicalMeasurement.objects.count(), 2)

    def test_regular_record_is_allowed_the_same_day_and_the_next_day_of_the_bonus_week(
        self,
    ):
        self.create_bonus()
        same_day = self.create_regular(self.monday)
        self.assertEqual(same_day.week_start, self.monday)
        next_week = self.create_regular(self.monday + timedelta(days=7))
        self.assertEqual(next_week.week_start, self.monday + timedelta(days=7))
        self.assertEqual(BiologicalMeasurement.objects.count(), 3)

    def test_zero_initial_count_is_a_real_bonus_record_and_frees_the_week(self):
        bonus = self.create_bonus(polyp_count=0)
        self.assertEqual(bonus.polyp_count, 0)
        regular = self.create_regular(self.monday, polyp_count=0)
        self.assertEqual(regular.polyp_count, 0)
        self.assertEqual(
            sorted(BiologicalMeasurement.objects.values_list("origin", "polyp_count")),
            [("box_creation", 0), ("direct_entry", 0)],
        )

    def test_correction_into_a_bonus_only_week_is_allowed(self):
        bonus = self.create_bonus()
        regular = self.create_regular(self.monday + timedelta(days=7))
        moved = correct_biological_measurement(
            box_id=self.box.pk,
            measurement_id=regular.pk,
            organization_ids=[self.org.pk],
            user=self.admin,
            data={"measured_on": (self.monday + timedelta(days=1)).isoformat()},
        )
        self.assertEqual(moved.week_start, self.monday)
        self.assertEqual(
            BiologicalMeasurement.objects.filter(
                box=self.box, week_start=self.monday
            ).count(),
            2,
        )
        self.assertNotEqual(bonus.pk, moved.pk)

    def test_bonus_never_validates_the_week_but_a_regular_record_does(self):
        self.create_bonus()
        box = (
            Box.objects.filter(pk=self.box.pk)
            .annotate(**weekly_record_annotations(self.monday + timedelta(days=2)))
            .get()
        )
        self.assertFalse(box.recorded_current_week)
        self.create_regular(self.monday + timedelta(days=1))
        box = (
            Box.objects.filter(pk=self.box.pk)
            .annotate(**weekly_record_annotations(self.monday + timedelta(days=2)))
            .get()
        )
        self.assertTrue(box.recorded_current_week)

    def test_bonus_record_keeps_its_audit_and_history(self):
        bonus = self.create_bonus()
        audit = AuditLog.objects.get(metadata__measurement_id=bonus.pk)
        self.assertEqual(audit.action, AuditLog.Action.ENTRY)
        self.assertEqual(audit.metadata["origin"], "box_creation")
        self.assertEqual(audit.metadata["valeurs"]["polypes"], 12)
        # The bonus row stays in the canonical history readers and the polyp state.
        self.assertIn(
            bonus.pk,
            list(self.box.biological_measurements.values_list("pk", flat=True)),
        )
        self.assertEqual(resolve_current_polyp_state(self.box)["polyp_count"], 12)

    def test_transplant_creates_a_bonus_record_for_the_allocated_polyps(self):
        parent = Box.objects.create(
            organization=self.org,
            strain=self.strain,
            thermal_zone=self.zone,
            global_code="BON-QA-1.002",
            box_number="002",
        )
        self.create_bonus()
        # The parent needs a known state for a transplant.
        with patch.object(
            timezone,
            "now",
            return_value=timezone.make_aware(
                timezone.datetime.combine(self.monday, timezone.datetime.min.time())
            ),
        ):
            parent.refresh_from_db()
            self.box.refresh_from_db()
            _event, (child,) = create_subculture(
                parent_box=self.box,
                user=self.technician,
                organization=self.org,
                expected_current_state_revision=resolve_current_polyp_state(self.box)[
                    "revision"
                ],
                children=[{"thermal_zone": self.zone, "allocated_polyps": 2}],
            )
        # The allocated polyps become the child's bonus record, created in the
        # same transaction as the transplant, with audit.
        bonus = BiologicalMeasurement.objects.get(box=child)
        self.assertEqual(bonus.origin, BiologicalMeasurement.Origin.BOX_CREATION)
        self.assertEqual(bonus.polyp_count, 2)
        self.assertEqual(bonus.ephyrae_count, 0)
        self.assertEqual(bonus.measured_on, self.monday)
        audit = AuditLog.objects.get(metadata__measurement_id=bonus.pk)
        self.assertEqual(audit.action, AuditLog.Action.ENTRY)
        self.assertEqual(audit.metadata["origin"], "box_creation")
        self.assertEqual(audit.metadata["valeurs"]["polypes"], 2)
        # The bonus is the child's first point and carries the allocated count.
        self.assertEqual(resolve_current_polyp_state(child)["polyp_count"], 2)
        # The transplant bonus never validates the week, exactly like the
        # creation bonus.
        child_annotated = (
            Box.objects.filter(pk=child.pk)
            .annotate(**weekly_record_annotations(self.monday + timedelta(days=2)))
            .get()
        )
        self.assertFalse(child_annotated.recorded_current_week)
        # The bonus never takes the weekly slot: a regular record can be
        # entered the same day, and the timeline shows no double count.
        regular = self.create_regular(self.monday, box=child)
        self.assertEqual(regular.box_id, child.pk)
        self.assertEqual(BiologicalMeasurement.objects.filter(box=child).count(), 2)
        timeline = biological_timeline(child, context={})
        kinds = [entry["kind"] for entry in timeline]
        self.assertEqual(kinds.count("measurement"), 2)
        self.assertNotIn("subculture_initialization", kinds)
        # The same-day record supersedes the bonus as the child's state.
        self.assertEqual(resolve_current_polyp_state(child)["polyp_count"], 3)
        child_annotated = (
            Box.objects.filter(pk=child.pk)
            .annotate(**weekly_record_annotations(self.monday + timedelta(days=2)))
            .get()
        )
        self.assertTrue(child_annotated.recorded_current_week)

    def _transplant_as(self, user, allocated_polyps=2):
        self.create_bonus()
        with patch.object(
            timezone,
            "now",
            return_value=timezone.make_aware(
                timezone.datetime.combine(self.monday, timezone.datetime.min.time())
            ),
        ):
            self.box.refresh_from_db()
            return create_subculture(
                parent_box=self.box,
                user=user,
                organization=self.org,
                expected_current_state_revision=resolve_current_polyp_state(self.box)[
                    "revision"
                ],
                children=[
                    {"thermal_zone": self.zone, "allocated_polyps": allocated_polyps}
                ],
            )

    def test_superuser_without_membership_can_transplant_and_the_child_gets_its_bonus(
        self,
    ):
        # The transplant's own permission (user_can_write_lab_data) admits
        # superusers; the child's bonus must follow it, not the stricter
        # measurement role check.
        superuser = get_user_model().objects.create_superuser(
            username="bonus-super", email="bonus-super@example.org", password="secret"
        )
        _event, (child,) = self._transplant_as(superuser)
        bonus = BiologicalMeasurement.objects.get(box=child)
        self.assertEqual(bonus.origin, BiologicalMeasurement.Origin.BOX_CREATION)
        self.assertEqual(bonus.polyp_count, 2)
        self.assertEqual(bonus.measured_on, self.monday)
        # Institution scoping is kept: no attribution to an account outside the
        # institution, but the actor is the record's user and audit actor.
        self.assertEqual(bonus.user_id, superuser.pk)
        self.assertIsNone(bonus.original_observer_id)
        audit = AuditLog.objects.get(metadata__measurement_id=bonus.pk)
        self.assertEqual(audit.action, AuditLog.Action.ENTRY)
        self.assertEqual(audit.metadata["origin"], "box_creation")
        self.assertEqual(audit.user_id, superuser.pk)

    def test_superuser_without_membership_transplant_api_returns_201_not_500(self):
        superuser = get_user_model().objects.create_superuser(
            username="bonus-super-api",
            email="bonus-super-api@example.org",
            password="secret",
        )
        self.create_bonus()
        self.client.force_login(superuser)
        with patch.object(
            timezone,
            "now",
            return_value=timezone.make_aware(
                timezone.datetime.combine(self.monday, timezone.datetime.min.time())
            ),
        ):
            self.box.refresh_from_db()
            revision = resolve_current_polyp_state(self.box)["revision"]
        response = self.client.post(
            reverse("api_box_subcultures", args=[self.box.pk]),
            data=json.dumps(
                {
                    "expected_current_state_revision": revision,
                    "children": [
                        {"thermal_zone_id": self.zone.pk, "allocated_polyps": 2}
                    ],
                }
            ),
            content_type="application/json",
            HTTP_X_ORGANIZATION_ID=str(self.org.pk),
        )
        self.assertEqual(response.status_code, 201, response.content)
        child = Box.objects.get(pk=response.json()["children"][0]["id"])
        bonus = BiologicalMeasurement.objects.get(box=child)
        self.assertEqual(bonus.origin, BiologicalMeasurement.Origin.BOX_CREATION)
        self.assertEqual(bonus.polyp_count, 2)

    def test_user_without_write_rights_is_still_refused(self):
        viewer = get_user_model().objects.create_user(
            username="bonus-viewer", email="bonus-viewer@example.org"
        )
        OrganizationMembership.objects.create(
            user=viewer, organization=self.org, role=OrganizationMembership.Role.VIEWER
        )
        self.create_bonus()
        with patch.object(
            timezone,
            "now",
            return_value=timezone.make_aware(
                timezone.datetime.combine(self.monday, timezone.datetime.min.time())
            ),
        ):
            self.box.refresh_from_db()
            with self.assertRaises(PermissionDenied):
                create_subculture(
                    parent_box=self.box,
                    user=viewer,
                    organization=self.org,
                    expected_current_state_revision=resolve_current_polyp_state(
                        self.box
                    )["revision"],
                    children=[{"thermal_zone": self.zone, "allocated_polyps": 2}],
                )
        self.assertFalse(SubcultureEvent.objects.exists())
        # Only the parent's creation bonus exists: no child, no child bonus.
        self.assertEqual(BiologicalMeasurement.objects.count(), 1)

    def test_ordinary_record_by_superuser_without_membership_is_still_forbidden(self):
        superuser = get_user_model().objects.create_superuser(
            username="bonus-super-entry",
            email="bonus-super-entry@example.org",
            password="secret",
        )
        with self.assertRaises(MeasurementWriteForbidden):
            create_biological_measurement(
                box_id=self.box.pk,
                organization_ids=[self.org.pk],
                user=superuser,
                data={
                    "measured_on": self.monday.isoformat(),
                    "polyp_count": 3,
                    "ephyrae_count": 0,
                },
            )
        self.assertFalse(BiologicalMeasurement.objects.exists())

    def test_overview_and_export_readers_expose_both_rows_without_double_counting(self):
        self.client.force_login(self.admin)
        bonus = self.create_bonus()
        regular = self.create_regular(self.monday + timedelta(days=1))
        headers = {"HTTP_X_ORGANIZATION_ID": str(self.org.pk)}
        trend = self.client.get(
            reverse("api_export_box_trend", args=[self.box.pk]),
            {
                "date_from": (self.monday - timedelta(days=7)).isoformat(),
                "date_to": (self.monday + timedelta(days=7)).isoformat(),
            },
            **headers,
        )
        self.assertEqual(trend.status_code, 200, trend.content)
        rows = trend.json()["biological_measurements"]
        self.assertEqual(
            [(row["origin"], row["polyp_count"]) for row in rows],
            [("box_creation", 12), ("direct_entry", 3)],
        )
        self.assertEqual({bonus.pk, regular.pk}, {row["id"] for row in rows})
        with patch.object(
            timezone,
            "now",
            return_value=timezone.make_aware(
                timezone.datetime.combine(
                    self.monday + timedelta(days=2), timezone.datetime.min.time()
                )
            ),
        ):
            response = self.client.get(
                reverse("api_overview_active_boxes"), {"history": "full"}, **headers
            )
        self.assertEqual(response.status_code, 200, response.content)
        points = response.json()["results"][0]["measurements"]
        # Both rows are chart points exactly once: the bonus is the first point,
        # the regular record does not double count the week.
        self.assertEqual(
            [(point["date"], point["polyp_count"]) for point in points],
            [
                (self.monday.isoformat(), 12),
                ((self.monday + timedelta(days=1)).isoformat(), 3),
            ],
        )
