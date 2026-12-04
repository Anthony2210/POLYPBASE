from datetime import datetime, timedelta, timezone

from django.contrib.auth import get_user_model
from django.test import TestCase
from django.urls import reverse

from apps.accounts.models import OrganizationMembership
from apps.audit.models import AuditLog
from apps.audit.zone_projection import project_audit_zone_visibility
from apps.organizations.models import Organization
from apps.taxonomy.models import Species, Strain

from .models import Box, BoxLocation, BoxMovement, ThermalZone
from .services import deactivate_box, move_box_to_thermal_zone


class ZoneVisibilityAuditTests(TestCase):
    @classmethod
    def setUpTestData(cls):
        cls.organization = Organization.objects.create(name="Audit laboratory")
        foreign_org = Organization.objects.create(name="Other audit laboratory")
        cls.actor = get_user_model().objects.create_user(
            username="audit-zone-admin",
            email="audit-zone-admin@example.org",
        )
        OrganizationMembership.objects.create(
            organization=cls.organization,
            user=cls.actor,
            role=OrganizationMembership.Role.ADMIN,
        )
        # Membership in both institutions does not expand the active scope.
        OrganizationMembership.objects.create(
            organization=foreign_org,
            user=cls.actor,
            role=OrganizationMembership.Role.ADMIN,
        )
        cls.local = ThermalZone.objects.create(
            organization=cls.organization, name="Visible audit zone"
        )
        cls.foreign = ThermalZone.objects.create(
            organization=foreign_org, name="Withheld audit zone"
        )
        species = Species.objects.create(
            scientific_name="Aurelia synthetic", genus_species_code="ZAV"
        )
        strain = Strain.objects.create(
            species=species,
            organization=cls.organization,
            code="ZAV-LAB-1",
            number=1,
            origin_code="LAB",
        )
        cls.box = Box.objects.create(
            organization=cls.organization,
            global_code="ZAV-LAB-1.001",
            box_number="001",
            strain=strain,
            thermal_zone=cls.foreign,
        )
        cls.instant = datetime(2026, 8, 11, 22, 30, tzinfo=timezone.utc)
        cls.period = BoxLocation.objects.create(
            box=cls.box, thermal_zone=cls.foreign, starts_at=cls.instant
        )

    def setUp(self):
        self.client.force_login(self.actor)
        self.headers = {"HTTP_X_ORGANIZATION_ID": str(self.organization.pk)}

    def audit(self, metadata, description="Box movement corrected"):
        return AuditLog.objects.create(
            organization=self.organization,
            user=self.actor,
            action=AuditLog.Action.UPDATE,
            object_type="box",
            object_id=self.box.global_code,
            description=description,
            metadata=metadata,
        )

    def movement_to_foreign_zone(self):
        return BoxMovement.objects.create(
            box=self.box,
            from_thermal_zone=self.local,
            to_thermal_zone=self.foreign,
            moved_at=self.instant,
            kind=BoxMovement.Kind.ORDINARY,
            destination_location=self.period,
        )

    def patch_movement(self, movement, **changes):
        return self.client.patch(
            reverse("api_box_movement_detail", args=[self.box.pk, movement.pk]),
            {"expected_revision": 0, **changes},
            content_type="application/json",
            **self.headers,
        )

    def test_patch_masks_foreign_destination_without_clearing_any_zone_pointer(self):
        movement = self.movement_to_foreign_zone()
        response = self.patch_movement(movement, notes="Corrected note")
        self.assertEqual(response.status_code, 200, response.content)
        row = next(
            item for item in response.json()["movements"] if item["id"] == movement.pk
        )
        audit = AuditLog.objects.get(metadata__event="box_movement_correction").metadata
        movement.refresh_from_db()
        self.period.refresh_from_db()
        self.box.refresh_from_db()
        self.assertEqual(movement.to_thermal_zone_id, self.foreign.pk)
        self.assertEqual(self.period.thermal_zone_id, self.foreign.pk)
        self.assertEqual(self.box.thermal_zone_id, self.foreign.pk)
        self.assertEqual(movement.moved_at, self.instant)
        self.assertEqual(row["kind"], movement.kind)
        self.assertEqual(datetime.fromisoformat(row["moved_at"]), self.instant)
        self.assertEqual(row["iso_week_start"], "2026-08-10")
        self.assertIsNone(row["to_thermal_zone"])
        self.assertEqual(row["from_thermal_zone"]["id"], self.local.pk)
        for snapshot in (audit["movement_before"], audit["movement_after"]):
            self.assertIsNone(snapshot["to_thermal_zone"])
            self.assertEqual(snapshot["from_thermal_zone"]["id"], self.local.pk)
            self.assertEqual(datetime.fromisoformat(snapshot["moved_at"]), self.instant)
        for side in ("before", "after"):
            self.assertIsNone(audit["period_changes"][0][side]["thermal_zone_id"])
        self.assertNotContains(response, self.foreign.name)
        self.assertNotIn(self.foreign.name, str(audit))

    def test_patch_cannot_submit_foreign_or_null_destination(self):
        movement = self.movement_to_foreign_zone()
        foreign = self.patch_movement(movement, to_thermal_zone_id=self.foreign.pk)
        missing = self.patch_movement(movement, to_thermal_zone_id=999999)
        null = self.patch_movement(movement, to_thermal_zone_id=None)
        self.assertEqual(
            (foreign.status_code, missing.status_code, null.status_code),
            (400, 400, 400),
        )
        self.assertEqual(foreign.json(), missing.json())
        movement.refresh_from_db()
        self.assertEqual(movement.to_thermal_zone_id, self.foreign.pk)
        self.assertEqual(movement.revision, 0)
        self.assertFalse(
            AuditLog.objects.filter(metadata__event="box_movement_correction").exists()
        )

    def test_replacing_foreign_destination_masks_old_zone_in_every_snapshot(self):
        movement = self.movement_to_foreign_zone()
        destination = ThermalZone.objects.create(
            organization=self.organization, name="Corrected audit destination"
        )
        response = self.patch_movement(movement, to_thermal_zone_id=destination.pk)
        self.assertEqual(response.status_code, 200, response.content)
        metadata = AuditLog.objects.get(
            metadata__event="box_movement_correction"
        ).metadata
        self.assertEqual(
            metadata["current_thermal_zone_change"],
            {
                "before": None,
                "after": {"id": destination.pk, "name": destination.name},
            },
        )
        self.assertEqual(
            metadata["modifications"]["emplacement"],
            {"avant": None, "apres": destination.name},
        )
        self.assertEqual(
            metadata["movement_after"]["to_thermal_zone"]["id"], destination.pk
        )
        self.assertIsNone(metadata["movement_before"]["to_thermal_zone"])
        self.assertIsNone(metadata["period_changes"][0]["before"]["thermal_zone_id"])
        self.assertEqual(
            metadata["period_changes"][0]["after"]["thermal_zone_id"], destination.pk
        )

    def test_move_from_foreign_zone_keeps_history_but_does_not_audit_origin(self):
        moved_at = self.instant + timedelta(days=1)
        movement = move_box_to_thermal_zone(
            box=self.box,
            thermal_zone=self.local,
            moved_at=moved_at,
            user=self.actor,
            notes="",
        )
        audit = AuditLog.objects.get(metadata__movement_id=movement.pk).metadata
        self.assertEqual(movement.from_thermal_zone_id, self.foreign.pk)
        self.assertEqual(movement.origin_location_id, self.period.pk)
        self.assertEqual(audit["movement_kind"], BoxMovement.Kind.ORDINARY)
        self.assertEqual(datetime.fromisoformat(audit["moved_at"]), moved_at)
        self.assertIsNone(audit["from_thermal_zone_id"])
        self.assertIsNone(audit["from_thermal_zone_name"])
        self.assertIsNone(audit["valeurs"]["ancienne_zone"])
        self.assertEqual(audit["to_thermal_zone_id"], self.local.pk)
        self.assertEqual(audit["valeurs"]["nouvelle_zone"], self.local.name)

    def test_legacy_audit_without_movement_masks_destination_on_both_journals(self):
        audit = self.audit(
            {
                "movement_id": 98765,
                "from_thermal_zone_id": self.local.pk,
                "from_thermal_zone_name": self.local.name,
                "to_thermal_zone_id": self.foreign.pk,
                "to_thermal_zone_name": self.foreign.name,
                "moved_at": self.instant.isoformat(),
                "valeurs": {
                    "ancienne_zone": self.local.name,
                    "nouvelle_zone": self.foreign.name,
                    "date_deplacement": self.instant.isoformat(),
                },
            },
            description=f"Box moved to {self.foreign.name}",
        )
        self.assertFalse(BoxMovement.objects.filter(pk=98765).exists())
        for route in ("api_account_audit_log", "api_profile_actions"):
            with self.subTest(route=route):
                response = self.client.get(reverse(route), **self.headers)
                self.assertEqual(response.status_code, 200, response.content)
                row = next(
                    item
                    for item in response.json()["results"]
                    if item["id"] == audit.pk
                )
                self.assertNotIn(self.foreign.name, str(row))
                self.assertEqual(row["business_details"]["type"], "box_movement")
                self.assertEqual(
                    row["business_details"]["moved_at"], self.instant.isoformat()
                )
                self.assertEqual(
                    row["context"]["movement"],
                    {"from_zone": self.local.name, "to_zone": None},
                )
                if "metadata" in row:
                    self.assertIsNone(row["metadata"]["to_thermal_zone_id"])
                    self.assertEqual(row["metadata"]["movement_id"], 98765)
                else:
                    self.assertEqual(
                        row["details"]["values"]["date_deplacement"],
                        self.instant.isoformat(),
                    )
        persisted = AuditLog.objects.get(pk=audit.pk)
        self.assertEqual(persisted.metadata, audit.metadata)
        self.assertEqual(persisted.description, audit.description)

    def test_zone_lookup_is_batched_and_does_not_modify_input_rows(self):
        logs = [
            self.audit({"from_thermal_zone_id": zone.pk})
            for zone in (self.local, self.foreign)
        ]
        with self.assertNumQueries(1):
            local, foreign = project_audit_zone_visibility(
                logs, organization_id=self.organization.pk
            )
        self.assertEqual(local.metadata["from_thermal_zone_id"], self.local.pk)
        self.assertIsNone(foreign.metadata["from_thermal_zone_id"])
        self.assertEqual(logs[1].metadata["from_thermal_zone_id"], self.foreign.pk)

    def test_legacy_correction_masks_each_historical_snapshot_independently(self):
        before = {"id": self.foreign.pk, "name": self.foreign.name}
        after = {"id": self.local.pk, "name": self.local.name}
        audit = self.audit(
            {
                "event": "box_movement_correction",
                "movement_id": 98765,
                "movement_before": {
                    "to_thermal_zone": before,
                    "moved_at": self.instant.isoformat(),
                },
                "movement_after": {
                    "to_thermal_zone": after,
                    "moved_at": self.instant.isoformat(),
                },
                "period_changes": [
                    {
                        "before": {"thermal_zone_id": self.foreign.pk},
                        "after": {"thermal_zone_id": self.local.pk},
                    }
                ],
                "current_thermal_zone_change": {"before": before, "after": after},
                "valeurs": {
                    "nouvelle_zone": self.local.name,
                    "emplacement": self.local.name,
                },
                "modifications": {
                    key: {"avant": self.foreign.name, "apres": self.local.name}
                    for key in ("nouvelle_zone", "emplacement")
                },
            }
        )
        for route in ("api_account_audit_log", "api_profile_actions"):
            with self.subTest(route=route):
                response = self.client.get(reverse(route), **self.headers)
                self.assertEqual(response.status_code, 200, response.content)
                row = next(
                    item
                    for item in response.json()["results"]
                    if item["id"] == audit.pk
                )
                self.assertNotIn(self.foreign.name, str(row))
                self.assertEqual(
                    row["business_details"]["changes"]["emplacement"],
                    {"before": None, "after": self.local.name},
                )
                if "metadata" in row:
                    metadata = row["metadata"]
                    self.assertIsNone(metadata["movement_before"]["to_thermal_zone"])
                    self.assertEqual(
                        metadata["movement_after"]["to_thermal_zone"], after
                    )
                    self.assertIsNone(
                        metadata["period_changes"][0]["before"]["thermal_zone_id"]
                    )
                    self.assertIsNone(metadata["current_thermal_zone_change"]["before"])
        audit.refresh_from_db()
        self.assertEqual(audit.metadata["movement_before"]["to_thermal_zone"], before)

    def test_name_only_legacy_audit_keeps_event_without_guessing_zone_ownership(self):
        ThermalZone.objects.create(
            organization=self.organization, name=self.foreign.name
        )
        audit = self.audit(
            {
                "valeurs": {
                    "nouvelle_zone": self.foreign.name,
                    "date_deplacement": self.instant.isoformat(),
                },
            },
            description=f"Box moved to {self.foreign.name}",
        )
        response = self.client.get(reverse("api_account_audit_log"), **self.headers)
        self.assertEqual(response.status_code, 200, response.content)
        row = next(
            item for item in response.json()["results"] if item["id"] == audit.pk
        )
        self.assertNotIn(self.foreign.name, str(row))
        self.assertEqual(
            row["business_details"],
            {"type": "box_movement", "moved_at": self.instant.isoformat()},
        )

    def test_lifecycle_snapshot_does_not_audit_foreign_zone(self):
        deactivate_box(box=self.box, user=self.actor, reason="Synthetic reason")
        audit = AuditLog.objects.get(metadata__transition="active->inactive")
        self.assertIsNone(audit.metadata["before"]["thermal_zone_id"])
        self.period.refresh_from_db()
        self.assertEqual(self.period.thermal_zone_id, self.foreign.pk)
