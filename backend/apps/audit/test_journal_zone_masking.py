"""Foreign zone references never leave the audit journal (#116 follow-up)."""

import json
from datetime import datetime, timezone

from django.contrib.auth import get_user_model
from django.db import connection
from django.test import TestCase
from django.test.utils import CaptureQueriesContext
from django.urls import reverse

from apps.accounts.models import OrganizationMembership
from apps.cultures.models import Box, ThermalZone
from apps.organizations.models import Organization
from apps.taxonomy.models import Species, Strain

from .models import AuditJournalProjection, AuditLog

INSTANT = datetime(2026, 11, 3, 9, 30, tzinfo=timezone.utc)
ROUTES = ("api_account_audit_journal", "api_profile_journal")


class JournalForeignZoneMaskingTests(TestCase):
    @classmethod
    def setUpTestData(cls):
        cls.organization = Organization.objects.create(name="Masking laboratory")
        cls.other_organization = Organization.objects.create(
            name="Other masking laboratory"
        )
        cls.admin = get_user_model().objects.create_user(
            username="masking-admin",
            email="masking-admin@example.invalid",
            first_name="Ari",
            last_name="Admin",
        )
        # Membership in both institutions does not widen the active scope.
        for organization in (cls.organization, cls.other_organization):
            OrganizationMembership.objects.create(
                organization=organization,
                user=cls.admin,
                role=OrganizationMembership.Role.ADMIN,
            )
        cls.local = ThermalZone.objects.create(
            organization=cls.organization, name="Visible cabinet"
        )
        cls.other_local = ThermalZone.objects.create(
            organization=cls.organization, name="Second visible shelf"
        )
        cls.foreign = ThermalZone.objects.create(
            organization=cls.other_organization, name="Withheld cabinet"
        )
        species = Species.objects.create(scientific_name="Aurelia masking")
        strain = Strain.objects.create(
            organization=cls.organization, species=species, code="MSK-LAB-1"
        )
        cls.box = Box.objects.create(
            organization=cls.organization,
            strain=strain,
            global_code="MSK-LAB-1.001",
            box_number="001",
            thermal_zone=cls.local,
        )

    def setUp(self):
        self.client.force_login(self.admin)

    def _log(self, metadata, *, description, action=AuditLog.Action.UPDATE):
        return AuditLog.objects.create(
            organization=self.organization,
            user=self.admin,
            action=action,
            object_type="box",
            object_id=self.box.global_code,
            description=description,
            metadata=metadata,
        )

    def _rows(self, route, query="?period=all"):
        response = self.client.get(
            f"{reverse(route)}{query}",
            HTTP_X_ORGANIZATION_ID=str(self.organization.pk),
        )
        self.assertEqual(response.status_code, 200, response.content)
        return response.json()["results"]

    def _row(self, route, action_code):
        return next(
            row for row in self._rows(route) if row["action_code"] == action_code
        )

    @staticmethod
    def _ref(zone):
        return {"id": zone.pk, "name": zone.name}

    def _correction(self, before_zone, after_zone):
        """Store a correction exactly as the writer did before write-time masking."""
        return self._log(
            {
                "event": "box_movement_correction",
                "box_id": self.box.pk,
                "movement_id": 70001,
                "movement_kind": "ordinary",
                "changed_fields": ["to_thermal_zone"],
                "movement_before": {
                    "moved_at": INSTANT.isoformat(),
                    "from_thermal_zone": self._ref(self.other_local),
                    "to_thermal_zone": self._ref(before_zone),
                    "notes": "",
                },
                "movement_after": {
                    "moved_at": INSTANT.isoformat(),
                    "from_thermal_zone": self._ref(self.other_local),
                    "to_thermal_zone": self._ref(after_zone),
                    "notes": "",
                },
                "period_changes": [
                    {
                        "location_id": 70002,
                        "role": "destination",
                        "before": {"thermal_zone_id": before_zone.pk},
                        "after": {"thermal_zone_id": after_zone.pk},
                    }
                ],
                "current_thermal_zone_change": {
                    "before": self._ref(before_zone),
                    "after": self._ref(after_zone),
                },
                "valeurs": {
                    "ancienne_zone": self.other_local.name,
                    "nouvelle_zone": after_zone.name,
                    "emplacement": after_zone.name,
                    "date_deplacement": INSTANT.isoformat(),
                    "note": "",
                },
                "modifications": {
                    key: {"avant": before_zone.name, "apres": after_zone.name}
                    for key in ("nouvelle_zone", "emplacement")
                },
            },
            description=f"Box movement corrected: {self.box.global_code}",
        )

    def _move(self, to_zone):
        return self._log(
            {
                "movement_id": 70003,
                "movement_kind": "ordinary",
                "from_thermal_zone_id": self.local.pk,
                "from_thermal_zone_name": self.local.name,
                "to_thermal_zone_id": to_zone.pk,
                "to_thermal_zone_name": to_zone.name,
                "valeurs": {
                    "ancienne_zone": self.local.name,
                    "nouvelle_zone": to_zone.name,
                    "emplacement": to_zone.name,
                    "date_deplacement": INSTANT.isoformat(),
                },
            },
            description=f"Box moved to {to_zone.name}",
        )

    def _assert_foreign_absent(self, row):
        payload = json.dumps(row)
        self.assertNotIn(self.foreign.name, payload)
        self.assertNotIn(f'"id": {self.foreign.pk}', payload)

    def test_correction_comparison_masks_each_foreign_side_in_both_journals(self):
        self._correction(self.foreign, self.local)
        for route in ROUTES:
            with self.subTest(route=route):
                row = self._row(route, "box_movement_corrected")
                self._assert_foreign_absent(row)
                self.assertIsNone(row["location"])
                # null marks the withheld zone; it is never an empty string.
                self.assertEqual(
                    row["comparison"],
                    {
                        "available": True,
                        "before": {"nouvelle_zone": None},
                        "after": {"nouvelle_zone": self.local.name},
                    },
                )

    def test_correction_to_a_foreign_zone_masks_the_after_side(self):
        self._correction(self.local, self.foreign)
        for route in ROUTES:
            with self.subTest(route=route):
                row = self._row(route, "box_movement_corrected")
                self._assert_foreign_absent(row)
                self.assertEqual(
                    row["comparison"]["before"], {"nouvelle_zone": self.local.name}
                )
                self.assertEqual(row["comparison"]["after"], {"nouvelle_zone": None})

    def test_stored_rows_stay_unchanged_and_are_masked_without_a_rebuild(self):
        log = self._correction(self.local, self.foreign)
        stored_metadata = json.loads(json.dumps(log.metadata))
        self._rows(ROUTES[0])
        projection = AuditJournalProjection.objects.get(audit=log)
        # The stored projection keeps what was recorded; only the read masks it.
        self.assertEqual(
            projection.comparison["after"], {"nouvelle_zone": self.foreign.name}
        )
        for route in ROUTES:
            row = self._row(route, "box_movement_corrected")
            self.assertEqual(row["comparison"]["after"], {"nouvelle_zone": None})
        log.refresh_from_db()
        projection.refresh_from_db()
        self.assertEqual(log.metadata, stored_metadata)
        self.assertEqual(
            projection.comparison["after"], {"nouvelle_zone": self.foreign.name}
        )

    def test_same_institution_correction_matches_its_stored_projection(self):
        log = self._correction(self.other_local, self.local)
        for route in ROUTES:
            with self.subTest(route=route):
                row = self._row(route, "box_movement_corrected")
                projection = AuditJournalProjection.objects.get(audit=log)
                self.assertEqual(
                    row["comparison"],
                    {
                        "available": True,
                        "before": {"nouvelle_zone": self.other_local.name},
                        "after": {"nouvelle_zone": self.local.name},
                    },
                )
                self.assertEqual(
                    row["comparison"]["after"], projection.comparison["after"]
                )

    def test_ordinary_move_and_insertion_to_a_foreign_zone_hide_the_location(self):
        self._move(self.foreign)
        self._log(
            {
                "event": "box_movement_inserted",
                "box_id": self.box.pk,
                "movement_id": 70004,
                "movement_kind": "ordinary",
                "from_thermal_zone_id": self.local.pk,
                "from_thermal_zone_name": self.local.name,
                "to_thermal_zone_id": self.foreign.pk,
                "to_thermal_zone_name": self.foreign.name,
                "moved_at": INSTANT.isoformat(),
                "note": "",
                "current_thermal_zone_change": {
                    "before": self._ref(self.local),
                    "after": self._ref(self.foreign),
                },
            },
            description=f"Past box movement recorded: {self.box.global_code}",
        )
        for route in ROUTES:
            for code in ("box_location_recorded", "box_movement_inserted"):
                with self.subTest(route=route, code=code):
                    row = self._row(route, code)
                    self._assert_foreign_absent(row)
                    self.assertIsNone(row["location"])
                    self.assertIsNone(row["recorded_text"])

    def test_same_institution_move_keeps_its_location(self):
        self._move(self.other_local)
        for route in ROUTES:
            with self.subTest(route=route):
                row = self._row(route, "box_location_recorded")
                self.assertEqual(row["location"], self.other_local.name)

    def test_lifecycle_and_removal_rows_expose_no_foreign_zone(self):
        self._log(
            {
                "transition": "active->inactive",
                "before": {"status": "active", "thermal_zone_id": self.foreign.pk},
                "after": {"status": "inactive", "thermal_zone_id": None},
            },
            description=f"Box deactivated: {self.box.global_code}",
        )
        # The removal writer refuses foreign zones, so its names are local.
        self._log(
            {
                "event": "box_movement_removed",
                "box_id": self.box.pk,
                "movement_id": 70005,
                "movement_kind": "ordinary",
                "movement_snapshot": {
                    "from_thermal_zone": self._ref(self.local),
                    "to_thermal_zone": self._ref(self.other_local),
                },
                "reason": "Synthetic reason",
                "valeurs": {
                    "ancienne_zone": self.local.name,
                    "nouvelle_zone": self.other_local.name,
                    "date_deplacement": "2026-11-03",
                    "note": "Synthetic reason",
                },
            },
            description=f"Box movement removed: {self.box.global_code}",
            action=AuditLog.Action.DELETION,
        )
        for route in ROUTES:
            with self.subTest(route=route):
                lifecycle = self._row(route, "box_deactivated")
                self._assert_foreign_absent(lifecycle)
                self.assertIsNone(lifecycle["location"])
                removal = self._row(route, "box_movement_removed")
                self.assertEqual(
                    removal["movement_removed"],
                    {
                        "origin": self.local.name,
                        "destination": self.other_local.name,
                        "moved_date": "2026-11-03",
                        "reason": "Synthetic reason",
                    },
                )

    def test_search_never_matches_a_foreign_zone_name(self):
        self._correction(self.local, self.foreign)
        self._move(self.foreign)
        self._move(self.other_local)
        for route in ROUTES:
            with self.subTest(route=route):
                self.assertEqual(self._rows(route, "?period=all&search=Withheld"), [])
                matches = self._rows(route, "?period=all&search=Second")
                self.assertEqual(
                    [row["location"] for row in matches], [self.other_local.name]
                )

    def test_masking_adds_one_zone_query_whatever_the_page_size(self):
        zone_table = ThermalZone._meta.db_table

        def measure(route):
            self._rows(route)  # Project lazily outside the measured request.
            with CaptureQueriesContext(connection) as context:
                self._rows(route)
            sql = [query["sql"] for query in context.captured_queries]
            return len(sql), sum(f'FROM "{zone_table}"' in line for line in sql)

        self._correction(self.foreign, self.local)
        small = {route: measure(route) for route in ROUTES}
        for _ in range(3):
            self._correction(self.foreign, self.local)
            self._move(self.foreign)
        for route in ROUTES:
            with self.subTest(route=route):
                total, zone_queries = measure(route)
                self.assertEqual(zone_queries, 1)
                self.assertEqual((total, zone_queries), small[route])
